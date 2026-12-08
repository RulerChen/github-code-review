import { createReadStream, lstatSync, readFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { lineRegExp, plainOf, SEARCH_LIMIT, wordPattern, wordRegExp } from "../shared/search.js";
import type { DiffRepo, DiffResult, FileDiff, RepoFile, RepoHit } from "../shared/types.js";
import { compareText } from "../shared/util.js";
import { ABSENT, classify, type Content, MAX_CONTENT_BYTES, mapLimit, readWorkTree, REPO_LIMIT } from "./diff.js";
import { git, gitLines, gitStream } from "./git.js";
import { type Anchors, anchorsOf, type Candidate, treeIndex, type TreeIndex } from "./tokens.js";
import { fromPosix, GENERIC, type Language, LANGUAGES, languageOf, mayBeField, reader, rolesOf, type Scoped, scopeOf } from "../shared/scope.js";

const MAX_HIT_CHARS = 400;
const GREP_LIMIT = availableParallelism();
const LEAD_CHARS = 100;
const NOT_GENERATED = [":(exclude,attr:linguist-generated=true)", ":(exclude,attr:linguist-generated)"];
const IDENTIFIER = /^[\p{L}_$][\p{L}\p{N}_$]{0,199}$/u;
const SPELLED = /^[\p{L}_$][\p{L}\p{N}_$-]{0,199}$/u;
const WORD = /^\w+$/;
const ASCII = /^[\x00-\x7f]*$/;
const PROBE = 8000;
const BATCH_BYTES = 64 * 1024 * 1024;
const NO_TREE: TreeIndex = { files: 0, bytes: 0, find: () => [], read: async () => {}, close: () => {} };
const MB = 1024 * 1024;
const READ_MS_PER_MB = 4;
const GREP_MS_PER_MB = 1.5;
const PATHSPEC_MS = 5e-6;
const SPAWN_MS = 5;
const PATHSPEC_CHARS = process.platform === "win32" ? 24_000 : 256_000;
const MAX_FIELD_LINE = 1000;

const DEFINITIONS_MS = 500;
const CHUNK_FILES = 64;

interface Indexed {
  anchors: Anchors;
  line: RegExp;
}

interface Sink {
  line: (repo: DiffRepo, filePath: string, no: number, text: string) => void;
  file?: (repo: DiffRepo, filePath: string, text: () => string | null) => void;
  full?: (repo: DiffRepo) => boolean;
}

interface Tally {
  refs: number;
  defs: number;
  pending: RepoHit[];
}

export function isRepoPath(p: string): boolean {
  return p !== "" && !/[\0\n\r]/.test(p) && p.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

function repoOf(diff: DiffResult, filePath: string): { repo: DiffRepo; root: string; rest: string } | null {
  const repo = diff.repos.find((r) => r.error === null && (r.dir === "" || filePath.startsWith(`${r.dir}/`)));
  if (!repo) return null;
  return { repo, root: path.join(diff.repoRoot, repo.dir), rest: repo.dir ? filePath.slice(repo.dir.length + 1) : filePath };
}

function sourceOf(diff: DiffResult, filePath: string): { root: string; rest: string; rev: string | null } | null {
  const where = isRepoPath(filePath) ? repoOf(diff, filePath) : null;
  if (!where) return null;
  const changed = diff.files.find((f) => f.path === filePath);
  if (changed?.status === "deleted") return null;
  const rev = where.repo.headCommit ?? (changed ? null : where.repo.oldCommit);
  return rev || changed ? { root: where.root, rest: where.rest, rev } : null;
}

export async function readRepoFile(diff: DiffResult, filePath: string): Promise<RepoFile | null> {
  const from = sourceOf(diff, filePath);
  if (!from) return null;
  const local = diff.files.find((f) => f.path === filePath)?.newContent ?? null;
  if (local !== null) return { path: filePath, text: local, binary: false, tooLarge: false, size: null };

  const c = from.rev ? await readBlobAt(from.root, from.rev, from.rest) : readWorkTree(from.root, from.rest);
  if (c.kind === "absent") return null;
  const size = c.kind === "tooLarge" ? c.size : null;
  return { path: filePath, text: c.kind === "text" ? c.text : null, binary: c.kind === "binary", tooLarge: c.kind === "tooLarge", size };
}

function oldSourceOf(diff: DiffResult, filePath: string): { root: string; rest: string; rev: string } | null {
  const changed = diff.files.find((f) => f.path === filePath);
  if (!changed || changed.status === "added") return null;
  const where = repoOf(diff, changed.oldPath ?? changed.path);
  return where?.repo.oldCommit ? { root: where.root, rest: where.rest, rev: where.repo.oldCommit } : null;
}

export async function openRepoFile(diff: DiffResult, filePath: string, old = false): Promise<{ size: number; stream: Readable } | null> {
  const from = old ? oldSourceOf(diff, filePath) : sourceOf(diff, filePath);
  if (!from) return null;
  if (from.rev) {
    const blob = await blobAt(from.root, from.rev, from.rest);
    return blob && { size: blob.size, stream: gitStream(from.root, ["cat-file", "blob", blob.oid]) };
  }
  const abs = path.join(from.root, from.rest);
  const st = await lstat(abs).catch(() => null);
  return st?.isFile() ? { size: st.size, stream: createReadStream(abs) } : null;
}

export async function listRepoFiles(diff: DiffResult): Promise<string[]> {
  const gone = new Set(diff.files.flatMap((f) => (f.status === "renamed" && f.oldPath !== null ? [f.oldPath] : [])));
  const parts = await mapLimit(searchable(diff), REPO_LIMIT, async (repo) => {
    const rev = repo.headCommit ?? repo.oldCommit;
    if (!rev) return [];
    const prefix = repo.dir ? `${repo.dir}/` : "";
    const listed = (await git(path.join(diff.repoRoot, repo.dir), ["ls-tree", "-r", "-z", "--full-tree", rev])).toString("utf8");
    return listed.split("\0").flatMap((entry) => {
      const tab = entry.indexOf("\t");
      return tab > 0 && entry.split(" ", 2)[1] === "blob" ? [prefix + entry.slice(tab + 1)] : [];
    });
  });
  return [...new Set([...parts.flat().filter((p) => !gone.has(p)), ...diff.files.map((f) => f.path)])];
}

async function blobAt(root: string, rev: string, rest: string): Promise<{ oid: string; size: number } | null> {
  const check = await git(root, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], [0], `${rev}:${rest}\n`);
  const [oid = "", type, size] = check.toString("utf8").trim().split(" ");
  return type === "blob" ? { oid, size: Number(size) } : null;
}

async function readBlobAt(root: string, rev: string, rest: string): Promise<Content> {
  const blob = await blobAt(root, rev, rest);
  if (!blob) return ABSENT;
  if (blob.size > MAX_CONTENT_BYTES) return { kind: "tooLarge", size: blob.size };
  return classify(await git(root, ["cat-file", "blob", blob.oid]));
}

export async function grepRepo(
  diff: DiffResult,
  query: string,
  whole: boolean,
  matchCase: boolean,
  signal: AbortSignal,
  withDefs = true,
  onlyFields = false,
  limit = Infinity,
): Promise<Searched> {
  const found = wordRegExp(query, whole, matchCase);
  const every = globalOf(found);
  const pattern = wordPattern(query, whole, matchCase);
  const same = matchCase ? pattern : pattern.toLowerCase();
  const defining = withDefs && isIdentifier(query) ? definer(query, matchCase) : null;
  const plain = plainOf(query, matchCase).filter((p) => p !== same);
  const fixed = matchCase && !/\s/.test(query) && (!whole || (/\w/.test(query[0] ?? "") && /\w/.test(query.at(-1) ?? "")));
  const lines =
    whole && WORD.test(query)
      ? ["-w", "-e", wordPattern(query, false, matchCase)]
      : fixed
        ? [...(whole ? ["-w"] : []), "-F", "-e", query]
        : [...plain.flatMap((p) => ["-e", p, "--and"]), "-e", pattern];
  const changed = new Set(diff.files.map((f) => f.path));
  const busy = searchable(diff).filter((r) => r.dir !== "" && diff.files.some((f) => f.path.startsWith(`${r.dir}/`)));
  const far = (p: string) => (changed.has(p) ? 0 : busy.length === 0 || busy.some((r) => p.startsWith(`${r.dir}/`)) ? 1 : 2);
  const defsFirst = byPlace((p) => (changed.has(p) ? 0 : 1));
  const hits: RepoHit[] = [];
  const defs: RepoHit[] = [];
  const fieldish: RepoHit[] = [];
  const match = ["-E", ...ignoreCase(matchCase), ...lines];
  const scan = { literal: matchCase && (WORD.test(query) || fixed), bytes: !matchCase && ASCII.test(query) };
  const anchors = anchorsOf(query, whole, matchCase);
  const indexed = anchors && { anchors, line: lineRegExp(query, whole, matchCase)! };
  const canDefine = defining !== null || SPELLED.test(query.trim());
  const tallies = new Map<DiffRepo, Tally>();
  const described = new Set<string>();
  const deadline = Date.now() + DEFINITIONS_MS;
  let late = false;
  let seen = 0;
  const full = (repo: DiffRepo) => {
    const t = tallies.get(repo);
    if (t === undefined || !(onlyFields || t.refs > limit)) return false;
    if (!canDefine || t.defs > limit) return true;
    if (limit === Infinity || seen === 0 || Date.now() < deadline) return false;
    late = true;
    return true;
  };
  const sink: Sink = {
    line: (repo, filePath, no, text) => {
      if (!changed.has(filePath) && full(repo)) return;
      let t = tallies.get(repo);
      if (!t) tallies.set(repo, (t = { refs: 0, defs: 0, pending: [] }));
      const may = mayDeclare(filePath, text, every);
      if (onlyFields && !may) return;
      const at = found?.exec(text)?.index ?? -1;
      const defined = defining?.test(filePath, text) ?? false;
      if (at >= 0 || !defined) {
        const hit = hitOf(filePath, no, text, at);
        hits.push(hit);
        if (may) {
          fieldish.push(hit);
          t.pending.push(hit);
        } else if (!defined) t.refs++;
      }
      if (defined) {
        defs.push(hitOf(filePath, no, text, defining!.at(text)));
        t.defs++;
        seen++;
      }
    },
    file: (repo, filePath, read) => {
      const t = tallies.get(repo);
      if (!t?.pending.length) return;
      const text = read();
      if (text === null) return;
      describeText(filePath, text, new Map([[filePath, t.pending]]), every);
      for (const h of t.pending) {
        if (h.role === "field") {
          t.defs++;
          seen++;
        } else t.refs++;
      }
      t.pending = [];
      described.add(filePath);
    },
    full,
  };
  const local = await grepLines(diff, searchable(diff), match, null, signal, scan, indexed, sink);
  hits.sort(byPlace(far));
  defs.sort(defsFirst);
  const rest = fieldish.filter((h) => !described.has(h.path)).sort(defsFirst);
  const settled = fieldish.filter((h) => described.has(h.path) && h.role === "field");
  const unread = signal.aborted ? new Set<string>() : await describe(diff, rest, every, local, limit, defsFirst, settled);
  if (limit === Infinity) return { hits, defs, more: { hits: false, defs: false } };

  const idOf = (h: RepoHit) => `${h.path}\0${h.no}`;
  const defIds = new Set(defs.map(idOf));
  const open = new Set(rest.filter((h) => unread.has(h.path)));
  const early: RepoHit[] = [];
  for (let i = 0, plain = 0; i < hits.length && plain <= limit; i++) {
    const h = hits[i]!;
    if (open.has(h)) early.push(h);
    else if (h.role !== "field" && !defIds.has(idOf(h))) plain++;
  }
  if (early.length && !signal.aborted) await describe(diff, early, every, local);
  for (const h of early) open.delete(h);
  const unknown = open;
  const definitions = [...defs, ...hits.filter((h) => h.role === "field" && !defIds.has(idOf(h)))].sort(defsFirst);
  const keptDefs = new Set(definitions.slice(0, limit).map(idOf));
  const refs = hits.filter((h) => h.role !== "field" && !defIds.has(idOf(h)) && !unknown.has(h));
  const keptRefs = new Set(refs.slice(0, limit));
  return {
    hits: hits.filter((h) => keptRefs.has(h) || ((h.role === "field" || defIds.has(idOf(h))) && keptDefs.has(idOf(h)))),
    defs: defs.filter((h) => keptDefs.has(idOf(h))),
    more: { hits: refs.length > limit || unknown.size > 0, defs: definitions.length > limit || unread.size > 0 || late },
  };
}

function definer(name: string, matchCase: boolean) {
  const spelled = wordPattern(name, false, matchCase);
  const word = wordRegExp(name, true, matchCase);
  const sources = (l: Language) => [...l.patterns(spelled), ...l.values(spelled)];
  const tests = new Map([...LANGUAGES, GENERIC].map((l) => [l, sources(l).map((s) => new RegExp(fromPosix(s), matchCase ? "" : "i"))]));
  return {
    test: (filePath: string, text: string) => tests.get(languageOf(filePath))!.some((r) => r.test(text)),
    at: (text: string) => word?.exec(text)?.index ?? -1,
  };
}

const globalOf = (found: RegExp | null) => found && new RegExp(found.source, `${found.flags.replace("g", "")}g`);

const namesIn = (line: string, every: RegExp | null) =>
  every ? [...line.matchAll(every)].filter((m) => SPELLED.test(m[0]) && !/[\w$]/.test((line[m.index - 1] ?? "") + (line[m.index + m[0].length] ?? ""))) : [];

const mayDeclare = (filePath: string, line: string, every: RegExp | null) =>
  line.length <= MAX_FIELD_LINE && namesIn(line, every).some((m) => mayBeField(line, m.index, m[0], filePath));

async function describe(
  diff: DiffResult,
  hits: RepoHit[],
  every: RegExp | null,
  local = new Map<DiffRepo, Set<string>>(),
  limit = Infinity,
  order?: (a: RepoHit, b: RepoHit) => number,
  settled: RepoHit[] = [],
): Promise<Set<string>> {
  const byPath = new Map<string, RepoHit[]>();
  for (const h of hits) {
    const list = byPath.get(h.path);
    if (list) list.push(h);
    else byPath.set(h.path, [h]);
  }
  const use = (filePath: string, text: string) => describeText(filePath, text, byPath, every);
  const unread = [...byPath.keys()];
  if (limit === Infinity || !order) {
    await eachText(diff, unread, local, use);
    return new Set();
  }
  let fields = 0;
  for (let i = 0; i < unread.length; i += CHUNK_FILES) {
    const chunk = unread.slice(i, i + CHUNK_FILES);
    await eachText(diff, chunk, local, use);
    const last = byPath.get(chunk[chunk.length - 1]!)!.at(-1)!;
    for (const p of chunk) fields += byPath.get(p)!.filter((h) => h.role === "field").length;
    const before = settled.filter((h) => order(h, last) <= 0).length;
    if (fields + before > limit) return new Set(unread.slice(i + CHUNK_FILES));
  }
  return new Set();
}

function describeText(filePath: string, text: string, byPath: Map<string, RepoHit[]>, every: RegExp | null): void {
  const read = reader(text);
  const roles = rolesOf(text, filePath, read);
  for (const h of byPath.get(filePath)!) {
    const line = read.lines[h.no - 1] ?? "";
    if (namesIn(line, every).some((m) => mayBeField(line, m.index, m[0], filePath) && roles(h.no, m.index, m[0]) === "field")) h.role = "field";
  }
}

async function eachText(diff: DiffResult, paths: string[], local: Map<DiffRepo, Set<string>>, use: (filePath: string, text: string) => void): Promise<void> {
  const changed = new Map(diff.files.map((f) => [f.path, f]));
  const wanted = new Map<DiffRepo, { root: string; rev: string; rests: string[] }>();
  for (const p of paths) {
    const file = changed.get(p);
    if (file?.newContent != null) {
      use(p, file.newContent);
      continue;
    }
    if (file && (file.binary || file.status === "deleted")) continue;
    const where = repoOf(diff, p);
    if (!where) continue;
    const rev = where.repo.headCommit;
    if (!rev || (!file && local.get(where.repo)?.has(where.rest) === false)) {
      const text = readText(path.join(where.root, where.rest));
      if (text !== null) use(p, text);
      continue;
    }
    const list = wanted.get(where.repo) ?? { root: where.root, rev, rests: [] };
    list.rests.push(where.rest);
    wanted.set(where.repo, list);
  }

  await mapLimit([...wanted], REPO_LIMIT, async ([repo, { root, rev, rests }]) => {
    const names = (list: string[]) => list.map((r) => `${rev}:${r}\n`).join("");
    const checked = (await git(root, ["cat-file", "--batch-check=%(objecttype) %(objectsize)"], [0], names(rests))).toString("utf8").split("\n");
    const blobs = rests.flatMap((rest, n) => {
      const [type, size] = (checked[n] ?? "").split(" ");
      return type === "blob" ? [{ rest, size: Number(size) }] : [];
    });
    for (let i = 0; i < blobs.length; ) {
      const batch: string[] = [];
      for (let bytes = 0; i < blobs.length && (batch.length === 0 || bytes + blobs[i]!.size <= BATCH_BYTES); i++) {
        bytes += blobs[i]!.size;
        batch.push(blobs[i]!.rest);
      }
      const buf = await git(root, ["cat-file", "--batch"], [0], names(batch));
      let at = 0;
      for (const rest of batch) {
        const eol = buf.indexOf(10, at);
        if (eol < 0) break;
        const size = Number(buf.toString("latin1", at, eol).split(" ")[2]);
        const text = textOf(buf.subarray(eol + 1, eol + 1 + size));
        at = eol + 1 + size + 1;
        if (text !== null) use(repo.dir ? `${repo.dir}/${rest}` : rest, text);
      }
    }
  });
}

type Found = { hits: RepoHit[]; more: boolean };
type Searched = { hits: RepoHit[]; defs: RepoHit[]; more: { hits: boolean; defs: boolean } };

const byPlace = (far: (filePath: string) => number) => (a: RepoHit, b: RepoHit) =>
  far(a.path) - far(b.path) || compareText(a.path, b.path) || a.no - b.no;

const searchable = (diff: DiffResult) => diff.repos.filter((r) => r.error === null);

async function nearestFirst(groups: DiffRepo[][], find: (repos: DiffRepo[]) => Promise<Found>): Promise<Found> {
  for (const repos of groups) {
    const found = repos.length ? await find(repos) : null;
    if (found?.hits.length) return found;
  }
  return { hits: [], more: false };
}

const ignoreCase = (matchCase: boolean) => (matchCase ? [] : ["-i"]);

export const isIdentifier = (name: string) => IDENTIFIER.test(name);

export interface Click {
  line: number;
  col: number;
}

type Defined = Found & { declared: boolean; member: boolean; byName: boolean };

export async function findDefinitions(diff: DiffResult, name: string, from: string, click: Click | null, signal: AbortSignal): Promise<Defined> {
  const text = click ? ((await readRepoFile(diff, from))?.text ?? null) : null;
  const scoped: Scoped = click && text !== null ? scopeOf(text, click.line, click.col, name, from) : { kind: "free" };
  const member = scoped.kind === "member" && !scoped.call;
  const capped = (found: Defined): Defined => ({ ...found, hits: found.hits.slice(0, SEARCH_LIMIT), more: found.more || found.hits.length > SEARCH_LIMIT });
  const only = (hits: RepoHit[]): Defined => capped({ hits, declared: false, member, byName: false, more: false });
  const itself: Defined = { hits: [], declared: true, member, byName: false, more: false };
  const lineOf = (no: number) => {
    const line = text!.split("\n")[no - 1]!;
    return hitOf(from, no, line, line.indexOf(name));
  };
  if (scoped.kind === "declared") return itself;
  if (scoped.kind === "bound" && scoped.module === null) return only([lineOf(scoped.line)]);

  const language = languageOf(from);
  const escaped = name.replaceAll("$", "\\$");
  const exts = language.exts.length ? language.exts : null;
  const own = repoOf(diff, from)?.repo;
  const all = searchable(diff);
  const anchors = WORD.test(name) ? anchorsOf(name, true, true) : null;
  const indexed = anchors && { anchors, line: lineRegExp(name, true, true)! };
  const lookUp = (patterns: string[]) => {
    const tests = patterns.map((p) => new RegExp(fromPosix(p)));
    const match = ["-E", ...(WORD.test(name) ? ["-w"] : []), "-e", escaped];
    return nearestFirst(own ? [[own], all.filter((r) => r !== own)] : [all], async (repos) => {
      const hits: RepoHit[] = [];
      await grepLines(diff, repos, match, exts, signal, { literal: WORD.test(name), bytes: false }, indexed, {
        line: (_, filePath, no, text) => {
          if (tests.some((t) => t.test(text))) hits.push(hitOf(filePath, no, text, text.indexOf(name)));
        },
      });
      return { hits: hits.sort(byPlace(() => 0)), more: false };
    });
  };
  const fields = async (): Promise<Found> => {
    const lines = await grepRepo(diff, name, true, true, signal, false, true, SEARCH_LIMIT);
    return { hits: lines.hits.filter((h) => h.role === "field"), more: lines.more.defs };
  };
  const methods = () => lookUp(language.patterns(escaped));
  const fieldsHere = async (): Promise<RepoHit[]> => {
    const word = wordRegExp(name, true, true)!;
    const every = globalOf(word);
    const hits = text!.split("\n").flatMap((line, i) => {
      const at = word.exec(line)?.index ?? -1;
      return at >= 0 && mayDeclare(from, line, every) ? [hitOf(from, i + 1, line, at)] : [];
    });
    await describe(diff, hits, every);
    return hits.filter((h) => h.role === "field");
  };
  let found: Found;
  let byName = false;
  if (scoped.kind !== "member") found = await lookUp([...language.patterns(escaped), ...language.values(escaped)]);
  else if (scoped.call) {
    found = await methods();
    if (!found.hits.length) {
      found = await fields();
      byName = found.hits.length > 0;
    }
  } else {
    const mine = scoped.own ? await fieldsHere() : [];
    if (mine.length === 1) found = { hits: mine, more: false };
    else {
      const [declared, defined] = await Promise.all([fields(), methods()]);
      byName = declared.hits.length > 0;
      found = byName ? declared : defined;
    }
  }
  const clicked = click && text !== null ? (text.split("\n")[click.line - 1] ?? "") : "";
  if (click && clicked.indexOf(name) === click.col && found.hits.some((h) => h.path === from && h.no === click.line)) return itself;

  if (scoped.kind === "bound") {
    const imported = inModule(found.hits, scoped.module!, from);
    return only(imported.length ? imported : found.hits.length === 1 ? found.hits : [lineOf(scoped.line)]);
  }
  const here = (scoped.kind === "free" || scoped.own) && !found.more ? found.hits.filter((h) => h.path === from) : [];
  return here.length === 1 ? only(here) : capped({ ...found, declared: false, member, byName });
}

function inModule(hits: RepoHit[], module: string, from: string): RepoHit[] {
  const bare = (p: string) => p.replace(/\.[^./]+$/, "").replace(/\/(?:index|__init__|mod)$/, "");
  if (module.startsWith(".") && module.includes("/")) {
    const target = bare(path.posix.join(path.posix.dirname(from), module));
    return hits.filter((h) => bare(h.path) === target);
  }
  const words = module.split(/[./:]+/).filter((w) => w && w !== "crate" && w !== "self" && w !== "super");
  for (let take = words.length; take > 0; take--) {
    for (let start = 0; start + take <= words.length; start++) {
      const tail = `/${words.slice(start, start + take).join("/")}`;
      const inFile = hits.filter((h) => `/${bare(h.path)}`.endsWith(tail));
      if (inFile.length) return inFile;
    }
  }
  return [];
}

async function grepLines(
  diff: DiffResult,
  repos: DiffRepo[],
  match: string[],
  exts: string[] | null,
  signal: AbortSignal,
  scan: { literal: boolean; bytes: boolean },
  indexed: Indexed | null,
  sink: Sink,
): Promise<Map<DiffRepo, Set<string>>> {
  const local = new Map<DiffRepo, Set<string>>();
  const pathspecs = exts ? exts.map((e) => `*.${e}`) : ["."];
  const wanted = (p: string) => !exts || exts.some((e) => p.endsWith(`.${e}`));
  const plans = new Map(repos.map((r) => [r, indexed ? planOf(diff, r, indexed.anchors, wanted) : null]));
  for (const [repo, grep] of chooseReads([...plans].flatMap(([r, p]) => (p ? [[r, p] as const] : [])))) {
    if (grep === "all" && repo.headCommit) plans.set(repo, null);
    else plans.get(repo)!.paths = grep;
  }
  const grepped = repos.filter((r) => {
    const plan = plans.get(r);
    return !plan || plan.paths !== null;
  }).length;
  const most = !scan.literal ? GREP_LIMIT / 2 : grepped <= 1 ? 1 : 2;
  const threads = Math.max(1, Math.floor(Math.min(most, GREP_LIMIT / Math.max(1, grepped))));
  await mapLimit(repos, GREP_LIMIT, async (repo) => {
    const prefix = repo.dir ? `${repo.dir}/` : "";
    const root = path.join(diff.repoRoot, repo.dir);
    const run = async (where: string[], specs: string[], strip: string, stops = false) => {
      let last = "";
      const ended = () => last && stops && !where.length && sink.file?.(repo, prefix + last, () => readText(path.join(root, last)));
      await gitLines(
        root,
        ["grep", "--no-color", `--threads=${threads}`, "-n", "-z", "-I", ...match, ...where, "--", ...specs, ...NOT_GENERATED],
        (line) => {
          const a = line.indexOf("\0");
          const b = line.indexOf("\0", a + 1);
          if (a < 0 || b < 0) return true;
          const raw = line.slice(0, a);
          const file = raw.startsWith(strip) ? raw.slice(strip.length) : raw;
          if (file !== last) {
            ended();
            last = file;
            if (stops && sink.full?.(repo)) return false;
          }
          sink.line(repo, prefix + file, Number(line.slice(a + 1, b)), line.slice(b + 1));
          return true;
        },
        [0, 1],
        signal,
        scan.bytes ? { LC_ALL: "C" } : {},
      );
      ended();
    };
    const rev = repo.headCommit;
    const plan = plans.get(repo);
    if (plan) {
      await scanOverlay(repo, plan.overlay, root, prefix, rev, indexed!.line, wanted, signal, sink);
      if (!plan.paths) return readIndexed(repo, plan, prefix, indexed!.line, signal, sink);
      const specs = plan.paths === "all" ? [...pathspecs, ...[...plan.replaced].map((p) => `:(exclude,literal)${p}`)] : plan.paths;
      return rev ? run([rev], specs, `${rev}:`, true) : run([], specs, "", true);
    }
    if (!rev) {
      const added = diff.files.some((f) => f.status === "added" && f.path.startsWith(prefix));
      return run(added ? ["--untracked"] : [], pathspecs, "");
    }
    const changed = await changedFrom(root, rev);
    if (!changed) return run([rev], pathspecs, `${rev}:`);
    local.set(repo, changed);
    const stale = [...changed].filter(wanted);
    await Promise.all([
      run([], [...pathspecs, ...[...changed].map((p) => `:(exclude,literal)${p}`)], ""),
      stale.length ? run([rev], stale.map((p) => `:(literal)${p}`), `${rev}:`) : null,
    ]);
  });
  return local;
}

export function prepareSearch(diff: DiffResult): void {
  for (const repo of searchable(diff)) indexOf(diff, repo);
}

function indexOf(diff: DiffResult, repo: DiffRepo): TreeIndex | null {
  const commit = repo.headCommit ?? repo.oldCommit;
  const prefix = repo.dir ? `${repo.dir}/` : "";
  const attributes = (f: { path: string }) => f.path.startsWith(prefix) && path.posix.basename(f.path) === ".gitattributes";
  if (!repo.headCommit && diff.files.some(attributes)) return null;
  return commit ? treeIndex(path.join(diff.repoRoot, repo.dir), commit) : NO_TREE;
}

interface Plan {
  ix: TreeIndex;
  files: Candidate[];
  bytes: number;
  overlay: FileDiff[];
  replaced: Set<string>;
  paths: string[] | "all" | null;
}

function planOf(diff: DiffResult, repo: DiffRepo, anchors: Anchors, wanted: (p: string) => boolean): Plan | null {
  const ix = indexOf(diff, repo);
  if (!ix) return null;
  const prefix = repo.dir ? `${repo.dir}/` : "";
  const overlay = diff.files.filter((f) => f.path.startsWith(prefix));
  const replaced = new Set(overlay.flatMap((f) => (f.oldPath === null ? [f.path] : [f.path, f.oldPath])).map((p) => p.slice(prefix.length)));
  const files = ix
    .find(anchors)
    .filter((f) => wanted(f.path) && !replaced.has(f.path))
    .sort((a, b) => compareText(a.path, b.path));
  const bytes = files.reduce((n, f) => n + f.size, 0);
  return { ix, files, bytes, overlay, replaced, paths: null };
}

function chooseReads(plans: (readonly [DiffRepo, Plan])[]): Map<DiffRepo, string[] | "all"> {
  const costed = plans.map(([repo, plan]) => {
    const read = (READ_MS_PER_MB * plan.bytes) / MB;
    const all = (GREP_MS_PER_MB * plan.ix.bytes) / MB + SPAWN_MS;
    const paths = plan.files.map((f) => `:(literal)${f.path}`);
    const fits = paths.reduce((n, p) => n + p.length + 1, 0) <= PATHSPEC_CHARS;
    const some = fits ? PATHSPEC_MS * paths.length * plan.ix.files + (GREP_MS_PER_MB * plan.bytes) / MB + SPAWN_MS : Infinity;
    return { repo, read, grep: Math.min(all, some), how: some < all ? paths : ("all" as const) };
  });
  costed.sort((a, b) => b.grep - a.grep);
  let best = 0;
  let bestCost = Infinity;
  let reading = 0;
  for (let k = 0; k <= costed.length; k++) {
    const cost = Math.max(reading, costed[k]?.grep ?? 0);
    if (cost < bestCost) {
      bestCost = cost;
      best = k;
    }
    if (k < costed.length) reading += costed[k]!.read;
  }
  return new Map(costed.slice(best).filter((c) => c.read >= SPAWN_MS).map((c) => [c.repo, c.how]));
}

async function readIndexed(repo: DiffRepo, { ix, files }: Plan, prefix: string, line: RegExp, signal: AbortSignal, sink: Sink): Promise<void> {
  await ix.read(files, (f, content) => scanText(repo, prefix + f.path, content.toString("utf8"), line, sink), signal, () => sink.full?.(repo) ?? false);
}

async function scanOverlay(
  repo: DiffRepo,
  overlay: FileDiff[],
  root: string,
  prefix: string,
  rev: string | null,
  line: RegExp,
  wanted: (p: string) => boolean,
  signal: AbortSignal,
  sink: Sink,
): Promise<void> {
  for (const f of overlay) {
    if (signal.aborted) return;
    if (f.status === "deleted" || f.binary || f.generated || !wanted(f.path)) continue;
    const rest = f.path.slice(prefix.length);
    const text = f.newContent ?? (rev ? textOf(await git(root, ["cat-file", "blob", `${rev}:${rest}`]).catch(() => Buffer.alloc(0))) : readText(path.join(root, rest)));
    if (text !== null) scanText(repo, f.path, text, line, sink);
  }
}

function scanText(repo: DiffRepo, filePath: string, text: string, line: RegExp, sink: Sink): void {
  scanLines(text, line, (no, lineText) => sink.line(repo, filePath, no, lineText));
  sink.file?.(repo, filePath, () => text);
}

function scanLines(text: string, re: RegExp, use: (no: number, line: string) => void): void {
  re.lastIndex = 0;
  let no = 1;
  let start = 0;
  let end = text.indexOf("\n");
  for (let m = re.exec(text); m; m = re.exec(text)) {
    while (end !== -1 && end < m.index) {
      no++;
      start = end + 1;
      end = text.indexOf("\n", start);
    }
    use(no, text.slice(start, end === -1 ? text.length : end));
    if (end === -1) return;
    re.lastIndex = end + 1;
  }
}

function readText(abs: string): string | null {
  try {
    return lstatSync(abs).isFile() ? textOf(readFileSync(abs)) : null;
  } catch {
    return null;
  }
}

const textOf = (buf: Buffer) => (buf.subarray(0, PROBE).includes(0) ? null : buf.toString("utf8"));

async function changedFrom(root: string, rev: string): Promise<Set<string> | null> {
  const [flags, names] = await Promise.all([git(root, ["ls-files", "-v", "-z"]), git(root, ["diff-index", "--name-only", "-z", "--no-renames", rev, "--"])]);
  if (/(?:^|\0)[a-zS] /.test(flags.toString("utf8"))) return null;
  return new Set(names.toString("utf8").split("\0").filter(Boolean));
}

function hitOf(filePath: string, no: number, text: string, at: number): RepoHit {
  if (text.length <= MAX_HIT_CHARS) return { path: filePath, no, text, at };
  const from = Math.max(0, at - LEAD_CHARS);
  return { path: filePath, no, text: text.slice(from, from + MAX_HIT_CHARS), at: at < 0 ? -1 : at - from };
}

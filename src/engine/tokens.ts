import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, utimesSync, writeSync } from "node:fs";
import { availableParallelism, homedir } from "node:os";
import path from "node:path";
import { threadId, Worker } from "node:worker_threads";
import { nameParts, PIECE } from "../shared/search.js";
import { git } from "./git.js";

const MAGIC = 0x44524931;
const FORMAT = 4;
const HEADER_WORDS = 12;
const FEW = 256;
const CHUNK = 64;
const BUCKETS = 1 << 16;
const PROBE = 8000;
const READ_BYTES = 16 * 1024 * 1024;
const KEEP = 2;
const MAX_OPEN = 64;
const UNUSED_MS = 3 * 24 * 3600_000;
const BUILDS = Math.max(1, Math.min(2, availableParallelism() >> 2));
const MAX_ALTERNATIVES = 64;
const MAX_PARTS = 7;
const DIR = path.join(process.env.CLAUDE_PLUGIN_DATA || path.join(homedir(), ".cache", "diff-review"), "search");
const EMPTY = new Uint32Array(0);

const KIND = new Uint8Array(256);
for (let c = 48; c <= 57; c++) KIND[c] = 1;
for (let c = 97; c <= 122; c++) KIND[c] = 1;
for (let c = 65; c <= 90; c++) KIND[c] = 2;
KIND[95] = 3;

export type Anchors = number[][];

export interface Candidate {
  path: string;
  size: number;
  oid: string;
}

export interface TreeIndex {
  files: number;
  bytes: number;
  find: (anchors: Anchors) => Candidate[];
  read: (files: readonly Candidate[], use: (file: Candidate, content: Buffer) => void, signal: AbortSignal, stop: () => boolean) => Promise<void>;
  close: () => void;
}

function keyOf(word: string): number | null {
  let h = 0x811c9dc5;
  let any = false;
  for (let i = 0; i < word.length; i++) {
    const c = word.charCodeAt(i);
    const kind = c < 256 ? KIND[c]! : 0;
    if (kind === 0) return null;
    if (kind === 3) continue;
    h = Math.imul(h ^ (kind === 2 ? c | 32 : c), 16777619);
    any = true;
  }
  return any ? h >>> 0 : null;
}

const pairOf = (a: number, b: number) => (Math.imul(a ^ 0x2d2d2d2d, 0x01000193) + Math.imul(b, 0x9e3779b1)) >>> 0;

export function anchorsOf(query: string, whole: boolean, matchCase: boolean): Anchors | null {
  const q = query.trim();
  if (!q) return null;
  const words = q.split(/\s+/);
  const isWord = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_]/.test(c);
  const wordStart = whole && isWord(q[0]);
  const wordEnd = whole && isWord(q[q.length - 1]);
  const last = words.length - 1;

  if (matchCase) {
    const keys = words.flatMap((w, i) => {
      const runs = [...w.matchAll(/[A-Za-z0-9_]+/g)].map((m) => ({
        key: keyOf(m[0]),
        start: m.index,
        end: m.index + m[0].length,
        bounded: (m.index > 0 || i > 0 || wordStart) && (m.index + m[0].length < w.length || i < last || wordEnd),
      }));
      const out = runs.flatMap((r) => (r.bounded && r.key !== null ? [r.key] : []));
      runs.forEach((r, k) => {
        const next = runs[k + 1];
        if (next && r.key !== null && next.key !== null && /^-+$/.test(w.slice(r.end, next.start))) out.push(pairOf(r.key, next.key));
      });
      return out;
    });
    return keys.length ? [[...new Set(keys)]] : null;
  }

  const groups: string[][] = [];
  words.forEach((w, i) => {
    let bounded = i > 0 || wordStart;
    let parts: string[] = [];
    const close = (right: boolean) => {
      if (bounded && right && parts.length && parts.length <= MAX_PARTS) groups.push(parts);
      parts = [];
    };
    for (const m of w.matchAll(PIECE)) {
      if (m[1] !== undefined) parts.push(...nameParts(m[1]).map((p) => p.toLowerCase()));
      else if (/[^_]/.test(m[0])) {
        close(true);
        bounded = true;
      }
    }
    close(i < last || wordEnd);
  });

  groups.sort((a, b) => a.length - b.length);
  let alternatives: number[][] = [[]];
  for (const parts of groups) {
    const splits = splitsOf(parts);
    if (alternatives.length * splits.length > MAX_ALTERNATIVES) break;
    alternatives = alternatives.flatMap((a) => splits.map((s) => [...new Set([...a, ...s])]));
  }
  return alternatives[0]!.length ? alternatives : null;
}

function splitsOf(parts: string[]): number[][] {
  const out: number[][] = [];
  for (let mask = 0; mask < 1 << (parts.length - 1); mask++) {
    const segments = [parts[0]!];
    for (let i = 1; i < parts.length; i++) {
      if (mask & (1 << (i - 1))) segments.push(parts[i]!);
      else segments[segments.length - 1] += parts[i]!;
    }
    const keys = segments.map((s) => keyOf(s)!);
    out.push(keys.length === 1 ? keys : keys.slice(1).map((k, i) => pairOf(keys[i]!, k)));
  }
  return out;
}

const opened = new Map<string, TreeIndex>();
const building = new Set<string>();
const failed = new Set<string>();
const queue: { root: string; commit: string; file: string }[] = [];
let running = 0;

const repoKey = (root: string) => createHash("sha256").update(root).digest("hex").slice(0, 16);
const fileFor = (root: string, commit: string) => path.join(DIR, `${repoKey(root)}-${commit}.idx`);

let swept = false;

export function treeIndex(root: string, commit: string): TreeIndex | null {
  if (!swept) {
    swept = true;
    sweep(DIR);
  }
  const file = fileFor(root, commit);
  const known = opened.get(file);
  if (known) {
    opened.delete(file);
    opened.set(file, known);
    return known;
  }
  const ix = openIndex(file, root);
  if (ix) {
    opened.set(file, ix);
    if (opened.size > MAX_OPEN) {
      const [oldest, handle] = opened.entries().next().value!;
      opened.delete(oldest);
      handle.close();
    }
    try {
      utimesSync(file, new Date(), new Date());
    } catch {}
    return ix;
  }
  if (!building.has(file) && !failed.has(file)) {
    building.add(file);
    queue.push({ root, commit, file });
    pump();
  }
  return null;
}

function pump(): void {
  while (running < BUILDS && queue.length) {
    const job = queue.shift()!;
    running++;
    new Promise<void>((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { searchIndex: job } });
      worker.unref();
      worker.once("error", reject);
      worker.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
    })
      .catch(() => failed.add(job.file))
      .finally(() => {
        building.delete(job.file);
        running--;
        pump();
      });
  }
}

function readWords(fd: number, at: number, count: number): Uint32Array {
  const out = new Uint32Array(count);
  if (count) readSync(fd, new Uint8Array(out.buffer), 0, count * 4, at);
  return out;
}

function readBytes(fd: number, at: number, count: number): Buffer {
  const out = Buffer.alloc(count);
  if (count) readSync(fd, out, 0, count, at);
  return out;
}

function openIndex(file: string, root: string): TreeIndex | null {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const [magic, format, files, keys, postings, oidBytes, , low, high] = readWords(fd, 0, HEADER_WORDS);
    if (magic !== MAGIC || format !== FORMAT) throw new Error("stale");
    const dir = readWords(fd, HEADER_WORDS * 4, BUCKETS + 1);
    const entriesAt = HEADER_WORDS * 4 + (BUCKETS + 1) * 4;
    const postingsAt = entriesAt + (keys! + 1) * 8;
    const recordsAt = postingsAt + postings!;
    const record = 12 + oidBytes!;
    const namesAt = recordsAt + files! * record;
    const lookup = (key: number): Uint32Array => {
      const lo = dir[key >>> 16]!;
      const hi = dir[(key >>> 16) + 1]!;
      if (lo === hi) return EMPTY;
      const e = readWords(fd, entriesAt + lo * 8, (hi - lo + 1) * 2);
      for (let i = 0; i < hi - lo; i++) {
        if (e[2 * i] === key) return decode(readBytes(fd, postingsAt + e[2 * i + 1]!, e[2 * i + 3]! - e[2 * i + 1]!));
      }
      return EMPTY;
    };
    const candidates = (ids: Uint32Array): Candidate[] => {
      if (!ids.length) return [];
      const first = ids[0]!;
      const span = ids.length > FEW ? readBytes(fd, recordsAt + first * record, (ids[ids.length - 1]! - first + 1) * record) : null;
      const recordOf = (id: number) => (span ? span.subarray((id - first) * record, (id - first + 1) * record) : readBytes(fd, recordsAt + id * record, record));
      const records = Array.from(ids, recordOf);
      const nameAt = (r: Buffer) => r.readUInt32LE(0);
      const names = span ? readBytes(fd, namesAt + nameAt(records[0]!), nameAt(records.at(-1)!) + records.at(-1)!.readUInt32LE(4) - nameAt(records[0]!)) : null;
      return records.map((r) => ({
        path: names
          ? names.toString("utf8", nameAt(r) - nameAt(records[0]!), nameAt(r) - nameAt(records[0]!) + r.readUInt32LE(4))
          : readBytes(fd, namesAt + nameAt(r), r.readUInt32LE(4)).toString("utf8"),
        size: r.readUInt32LE(8),
        oid: r.toString("hex", 12, 12 + oidBytes!),
      }));
    };
    return {
      files: files!,
      bytes: high! * 2 ** 32 + low!,
      find: (anchors) => candidates(findIn(files!, anchors, lookup)),
      read: async (wanted, use, signal, stop) => {
        for (let i = 0; i < wanted.length && !signal.aborted && !stop(); ) {
          const chunk: Candidate[] = [];
          for (let bytes = 0; i < wanted.length && (chunk.length === 0 || (chunk.length < CHUNK && bytes + wanted[i]!.size <= READ_BYTES)); i++) {
            bytes += wanted[i]!.size;
            chunk.push(wanted[i]!);
          }
          const contents = chunk.map((f) => verified(path.join(root, f.path), f.oid, f.size));
          const missing = [...new Set(chunk.filter((_, k) => !contents[k]).map((f) => f.oid))];
          const fetched = new Map<string, Buffer>();
          if (missing.length) {
            const buf = await git(root, ["cat-file", "--batch"], [0], `${missing.join("\n")}\n`);
            let pos = 0;
            for (const oid of missing) {
              const eol = buf.indexOf(10, pos);
              const size = Number(buf.toString("latin1", pos, eol).split(" ")[2]);
              fetched.set(oid, buf.subarray(eol + 1, eol + 1 + size));
              pos = eol + 1 + size + 1;
            }
          }
          chunk.forEach((f, k) => use(f, contents[k] ?? fetched.get(f.oid)!));
        }
      },
      close: () => closeSync(fd),
    };
  } catch {
    closeSync(fd);
    return null;
  }
}

function verified(abs: string, oid: string, size: number): Buffer | null {
  try {
    const content = readFileSync(abs);
    if (content.length !== size) return null;
    const digest = createHash(oid.length === 64 ? "sha256" : "sha1").update(`blob ${size}\0`).update(content).digest("hex");
    return digest === oid ? content : null;
  } catch {
    return null;
  }
}

function decode(bytes: Buffer): Uint32Array {
  let count = 0;
  for (const b of bytes) if (b < 128) count++;
  const out = new Uint32Array(count);
  let id = 0;
  for (let i = 0, n = 0; n < count; n++) {
    let delta = 0;
    for (let shift = 0; ; shift += 7) {
      const b = bytes[i++]!;
      delta += (b & 127) * 2 ** shift;
      if (b < 128) break;
    }
    id += delta;
    out[n] = id;
  }
  return out;
}

function findIn(files: number, anchors: Anchors, lookup: (key: number) => Uint32Array): Uint32Array {
  const seen = new Map<number, Uint32Array>();
  const get = (key: number) => {
    let list = seen.get(key);
    if (!list) seen.set(key, (list = lookup(key)));
    return list;
  };
  const all = anchors.map((keys) => keys.map(get).sort((a, b) => a.length - b.length).reduce(intersect));
  if (all.length === 1) return all[0]!;
  const mark = new Uint8Array(files);
  for (const ids of all) for (const id of ids) mark[id] = 1;
  const out: number[] = [];
  for (let id = 0; id < files; id++) if (mark[id]) out.push(id);
  return Uint32Array.from(out);
}

function intersect(a: Uint32Array, b: Uint32Array): Uint32Array {
  const out = new Uint32Array(Math.min(a.length, b.length));
  let n = 0;
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i]! < b[j]!) i++;
    else if (a[i]! > b[j]!) j++;
    else {
      out[n++] = a[i]!;
      i++;
      j++;
    }
  }
  return out.subarray(0, n);
}

export async function buildIndex({ root, commit, file }: { root: string; commit: string; file: string }): Promise<void> {
  const listed = (await git(root, ["ls-tree", "-r", "-z", "--full-tree", commit])).toString("utf8").split("\0");
  const byOid = new Map<string, string[]>();
  for (const entry of listed) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, oid] = entry.slice(0, tab).split(" ");
    if (type !== "blob" || mode === "120000") continue;
    const paths = byOid.get(oid!);
    if (paths) paths.push(entry.slice(tab + 1));
    else byOid.set(oid!, [entry.slice(tab + 1)]);
  }
  const { skip, text } = await attributesOf(root, commit, [...byOid.values()].flat());
  const oids = [...byOid.keys()].filter((oid) => byOid.get(oid)!.some((p) => !skip.has(p)));
  const checked = (await git(root, ["cat-file", "--batch-check=%(objectsize)"], [0], `${oids.join("\n")}\n`)).toString("latin1").split("\n");

  const pairs = new Pairs();
  const kept: { path: string; oid: string; size: number }[] = [];
  const add = (oid: string, content: Buffer) => {
    const binary = content.subarray(0, PROBE).includes(0);
    const paths = byOid.get(oid)!.filter((p) => !skip.has(p) && (!binary || text.has(p)));
    if (!paths.length) return;
    const keys = distinctKeys(content);
    for (const p of paths) {
      pairs.addAll(keys, kept.length);
      kept.push({ path: p, oid, size: content.length });
    }
  };
  const unread: number[] = [];
  oids.forEach((oid, n) => {
    const content = verified(path.join(root, byOid.get(oid)![0]!), oid, Number(checked[n]));
    if (content) add(oid, content);
    else unread.push(n);
  });
  for (let i = 0; i < unread.length; ) {
    const batch: string[] = [];
    for (let bytes = 0; i < unread.length && (batch.length === 0 || bytes + Number(checked[unread[i]!]) <= READ_BYTES); i++) {
      bytes += Number(checked[unread[i]!]);
      batch.push(oids[unread[i]!]!);
    }
    const buf = await git(root, ["cat-file", "--batch"], [0], `${batch.join("\n")}\n`);
    let pos = 0;
    for (const oid of batch) {
      const eol = buf.indexOf(10, pos);
      const size = Number(buf.toString("latin1", pos, eol).split(" ")[2]);
      add(oid, buf.subarray(eol + 1, eol + 1 + size));
      pos = eol + 1 + size + 1;
    }
  }
  writeIndex(file, kept, pairs);
  prune(root, file);
}

async function attributesOf(root: string, commit: string, paths: string[]): Promise<{ skip: Set<string>; text: Set<string> }> {
  const skip = new Set<string>();
  const text = new Set<string>();
  if (!paths.length) return { skip, text };
  const input = `${paths.join("\0")}\0`;
  const read = (source: string | null) =>
    git(root, ["check-attr", "-z", "--stdin", ...(source ? ["--source", source] : []), "diff", "linguist-generated"], [0], input);
  const out = (await read(commit).catch(() => read(null))).toString("utf8").split("\0");
  for (let i = 0; i + 2 < out.length; i += 3) {
    const [p, attr, value] = [out[i]!, out[i + 1], out[i + 2]];
    if (attr === "linguist-generated" && (value === "set" || value === "true")) skip.add(p);
    else if (attr === "diff" && value === "unset") skip.add(p);
    else if (attr === "diff" && value === "set") text.add(p);
  }
  return { skip, text };
}

let slots = new Uint32Array(1 << 12);
let stamps = new Uint32Array(1 << 12);
let found = new Uint32Array(1 << 12);
let count = 0;
let epoch = 0;

function distinctKeys(buf: Uint8Array): Uint32Array {
  if (++epoch === 0xffffffff) {
    stamps.fill(0);
    epoch = 1;
  }
  count = 0;
  let h = 0;
  let open = false;
  let any = false;
  let prev = 0;
  let hasPrev = false;
  let dashes = false;
  const n = buf.length;
  for (let i = 0; i <= n; i++) {
    const c = i < n ? buf[i]! : 32;
    const kind = KIND[c]!;
    if (kind !== 0) {
      if (!open) {
        open = true;
        any = false;
        h = 0x811c9dc5;
      }
      if (kind !== 3) {
        h = Math.imul(h ^ (kind === 2 ? c | 32 : c), 16777619);
        any = true;
      }
      continue;
    }
    if (open) {
      open = false;
      if (any) {
        const key = h >>> 0;
        addKey(key);
        if (hasPrev && dashes) addKey(pairOf(prev, key));
        prev = key;
        hasPrev = true;
        dashes = false;
      }
    }
    if (c === 45) dashes = true;
    else hasPrev = false;
  }
  return found.subarray(0, count);
}

function addKey(key: number): void {
  const mask = slots.length - 1;
  let s = Math.imul(key, 0x9e3779b1) & mask;
  while (stamps[s] === epoch && slots[s] !== key) s = (s + 1) & mask;
  if (stamps[s] === epoch) return;
  stamps[s] = epoch;
  slots[s] = key;
  if (count === found.length) found = grow(found, count * 2);
  found[count++] = key;
  if (count * 2 <= slots.length) return;
  slots = new Uint32Array(slots.length * 2);
  stamps = new Uint32Array(slots.length);
  epoch = 1;
  const m = slots.length - 1;
  for (let k = 0; k < count; k++) {
    let t = Math.imul(found[k]!, 0x9e3779b1) & m;
    while (stamps[t] === 1) t = (t + 1) & m;
    stamps[t] = 1;
    slots[t] = found[k]!;
  }
}

function grow(a: Uint32Array, size: number): Uint32Array<ArrayBuffer> {
  const out = new Uint32Array(size);
  out.set(a);
  return out;
}

class Pairs {
  keys = new Uint32Array(1 << 16);
  ids = new Uint32Array(1 << 16);
  count = 0;

  addAll(keys: Uint32Array, id: number): void {
    if (this.count + keys.length > this.keys.length) {
      const size = Math.max(this.keys.length * 2, this.count + keys.length);
      this.keys = grow(this.keys, size);
      this.ids = grow(this.ids, size);
    }
    this.keys.set(keys, this.count);
    this.ids.fill(id, this.count, this.count + keys.length);
    this.count += keys.length;
  }

  sorted(): { keys: Uint32Array; ids: Uint32Array } {
    let keys = this.keys.subarray(0, this.count);
    let ids = this.ids.subarray(0, this.count);
    let keys2 = new Uint32Array(this.count);
    let ids2 = new Uint32Array(this.count);
    for (const shift of [0, 16]) {
      const count = new Uint32Array(BUCKETS + 1);
      for (let i = 0; i < keys.length; i++) count[((keys[i]! >>> shift) & 0xffff) + 1]!++;
      for (let i = 0; i < BUCKETS; i++) count[i + 1]! += count[i]!;
      for (let i = 0; i < keys.length; i++) {
        const at = count[(keys[i]! >>> shift) & 0xffff]!++;
        keys2[at] = keys[i]!;
        ids2[at] = ids[i]!;
      }
      [keys, keys2] = [keys2, keys];
      [ids, ids2] = [ids2, ids];
    }
    return { keys, ids };
  }
}

function writeIndex(file: string, kept: { path: string; oid: string; size: number }[], pairs: Pairs): void {
  const { keys, ids } = pairs.sorted();
  let distinct = 0;
  for (let i = 0; i < keys.length; i++) if (i === 0 || keys[i] !== keys[i - 1]) distinct++;
  const entries = new Uint32Array((distinct + 1) * 2);
  const dir = new Uint32Array(BUCKETS + 1);
  let postings = new Uint8Array(Math.max(16, keys.length * 2));
  let bytes = 0;
  let e = 0;
  let prev = 0;
  for (let i = 0; i < keys.length; i++) {
    if (i === 0 || keys[i] !== keys[i - 1]) {
      entries[2 * e] = keys[i]!;
      entries[2 * e + 1] = bytes;
      e++;
      prev = 0;
    }
    if (bytes + 5 > postings.length) {
      const more = new Uint8Array(postings.length * 2);
      more.set(postings);
      postings = more;
    }
    let delta = ids[i]! - prev;
    prev = ids[i]!;
    while (delta >= 128) {
      postings[bytes++] = (delta & 127) | 128;
      delta >>>= 7;
    }
    postings[bytes++] = delta;
  }
  entries[2 * distinct] = 0xffffffff;
  entries[2 * distinct + 1] = bytes;
  for (let b = 0, k = 0; b <= BUCKETS; b++) {
    while (k < distinct && entries[2 * k]! >>> 16 < b) k++;
    dir[b] = k;
  }
  const oidBytes = kept.length ? kept[0]!.oid.length / 2 : 20;
  const record = 12 + oidBytes;
  const records = Buffer.alloc(kept.length * record);
  const names = Buffer.from(kept.map((k) => k.path).join(""), "utf8");
  let total = 0;
  let nameAt = 0;
  kept.forEach((k, i) => {
    const length = Buffer.byteLength(k.path, "utf8");
    records.writeUInt32LE(nameAt, i * record);
    records.writeUInt32LE(length, i * record + 4);
    records.writeUInt32LE(k.size, i * record + 8);
    records.write(k.oid, i * record + 12, "hex");
    nameAt += length;
    total += k.size;
  });
  const header = Uint32Array.from([MAGIC, FORMAT, kept.length, distinct, bytes, oidBytes, names.length, total % 2 ** 32, Math.floor(total / 2 ** 32), 0, 0, 0]);

  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}-${threadId}.tmp`;
  const fd = openSync(temp, "w");
  try {
    for (const part of [header, dir, entries, postings.subarray(0, bytes), records, names]) {
      const bytes = new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
      for (let off = 0; off < bytes.length; ) off += writeSync(fd, bytes, off, bytes.length - off);
    }
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
}

function sweep(dir: string): { name: string; at: number }[] {
  const now = Date.now();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    let at: number;
    try {
      at = statSync(path.join(dir, name)).mtimeMs;
    } catch {
      return [];
    }
    if ((name.endsWith(".tmp") && now - at > 3600_000) || (name.endsWith(".idx") && now - at > UNUSED_MS)) {
      unlinkSafe(path.join(dir, name));
      return [];
    }
    return [{ name, at }];
  });
}

function prune(root: string, keep: string): void {
  const dir = path.dirname(keep);
  const prefix = `${repoKey(root)}-`;
  const mine = sweep(dir).filter((f) => f.name.startsWith(prefix) && f.name.endsWith(".idx") && path.join(dir, f.name) !== keep).sort((a, b) => b.at - a.at);
  for (const f of mine.slice(KEEP - 1)) unlinkSafe(path.join(dir, f.name));
}

function unlinkSafe(file: string): void {
  try {
    unlinkSync(file);
  } catch {}
}

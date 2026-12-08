import { type ReactNode, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { contextOf } from "../shared/comments";
import { comparisonFromQuery, comparisonQuery, isFor, repoFailures, sameComparison } from "../shared/comparison";
import { changeIds, splitLines } from "../shared/hunks";
import { SEARCH_LIMIT } from "../shared/search";
import type { CommitInfo, Comparison, DiffResult, FileDiff, Grouping, Review, SearchHits, SessionStatus, Thread, ThreadAnchor, ViewData } from "../shared/types";
import { compareText, errorMessage, sameJson } from "../shared/util";
import { followActiveFile } from "./active";
import { scrollToTop, startAnchoring } from "./anchor";
import {
  ApiError,
  type ClickedAt,
  createThread,
  deleteComment,
  deleteReview,
  editComment,
  fetchDefinitions,
  fetchFile,
  fetchRefs,
  fetchRepoFile,
  fetchTree,
  fetchVersion,
  fetchView,
  groupTopics,
  rawFileUrl,
  replyToThread,
  searchRepo,
  type TopicRequest,
  viewUrl,
} from "./api";
import { CodePanel, type Peek } from "./CodePanel";
import { type DefinitionLookup, DefinitionMenu, type FindDefinition, FindDefinitionContext, isName, rankDefinitions } from "./definition";
import { type CommentActions, CommentActionsContext, type CommentsApi, CommentsContext, noteArrivals, onShownVersion } from "./comments";
import { CommitBar, CommitList, CompareControls, refLabel, RepoComparisons } from "./Compare";
import { ConversationsButton, ConversationsPanel, type Place, useConversations } from "./Conversations";
import { hasLine } from "./DiffTable";
import { FileCard, FileLoader, RawUrl, unreadAdded } from "./FileCard";
import { dirPaths, FileTree, type TreeEntry, withDirsOf } from "./FileTree";
import { FoldIcon, MatchCaseIcon, WholeWordIcon } from "./icons";
import { go, KeyboardButton, ShortcutHelp, useShortcuts } from "./keyboard";
import { locate } from "./locate";
import { comparePaths } from "./paths";
import { EDGES, ResizeHandle } from "./resize";
import { ReviewBar } from "./ReviewBar";
import { definitionsFound, type Hit, revealLine, searchChanges, SearchResults, searchSections } from "./Search";
import { claudeState, ClaudeStatus } from "./Status";
import { useStoredState, useViewed } from "./storage";
import { ChangeStats, RefreshButton, SidebarToggle, type Tab, ThemeToggle, ViewTabs } from "./TopBar";
import { buildTopics, keepSameTopics, TopicSection, topicShows, type TopicView } from "./Topics";

interface Props {
  viewId: string | null;
}

const POLL_MS = 2000;
const REPO_SEARCH_MS = 250;
const NO_THREADS: Thread[] = [];

const signature = (f: FileDiff) => (f.blocks.length ? f.blocks.map((b) => b.id).join(",") : `${f.status}:${f.binary}`);

const sameTarget = (a: Comparison | null, b: Comparison | null) => a === b || (a !== null && b !== null && sameComparison(a, b));

interface Opened {
  view: string;
  repo: string;
  compare: Comparison;
}

interface CommitRange {
  compare: Comparison | null;
  commits: CommitInfo[];
  count: number;
}

const savedRange = () => (history.state as { range?: CommitRange } | null)?.range ?? null;

type SavedPeek = Omit<Peek, "seq">;
let peeks = 0;
const savedCode = (): Peek[] => ((history.state as { code?: SavedPeek[] } | null)?.code ?? []).map((p) => ({ ...p, seq: ++peeks }));
const toSave = (stack: Peek[]): SavedPeek[] => stack.map(({ path, line, name, listed }) => ({ path, line, name, listed }));

const commitComparison = (c: CommitInfo): Comparison => ({ base: c.parents[0]!, head: c.sha, threeDot: false, overrides: [], excluded: [] });

interface RepoSearch {
  query: string;
  result: SearchHits | null;
  error: string | null;
}

export function App({ viewId }: Props) {
  const [data, setData] = useState<ViewData | null>(null);
  const [error, setError] = useState<{ message: string; status: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [status, setStatus] = useState<SessionStatus | null>(null);
  const [connected, setConnected] = useState(true);
  const [stale, setStale] = useState(false);

  const [tab, setTab] = useState<Tab>("topics");
  const [sidebarOpen, setSidebarOpen] = useStoredState("diff-review:sidebar", true);
  const [filter, setFilter] = useState("");
  const [foldedDirs, setFoldedDirs] = useState<ReadonlySet<string>>(new Set());
  const [repoTree, setRepoTree] = useState<{ version: string; paths: string[] | null; error: string | null } | null>(null);
  const [openDirs, setOpenDirs] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  const [hit, setHit] = useState<Hit | null>(null);
  const [wholeWord, setWholeWord] = useState(true);
  const [matchCase, setMatchCase] = useState(true);
  const [repoSearch, setRepoSearch] = useState<RepoSearch | null>(null);
  const [allFor, setAllFor] = useState<string | null>(null);
  const [code, setCode] = useState<Peek[]>(savedCode);
  const [codeFile, setCodeFile] = useState<Peek | null>(null);
  const codeNow = useRef(code);
  const [lookup, setLookup] = useState<DefinitionLookup | null>(null);
  const lookupSeq = useRef(0);

  const [threads, setThreads] = useState<Thread[]>([]);
  const [reviews, setReviews] = useState<Review[]>([]);
  const [pickedAt, setPickedAt] = useState(() => new URLSearchParams(location.search).get("review"));
  const [groupings, setGroupings] = useState<Grouping[]>([]);
  const [range, setRange] = useState(savedRange);

  const requested = useRef<Comparison | null>(comparisonFromQuery(new URLSearchParams(location.search)));
  const asked = useRef(requested.current);
  const seq = useRef(0);
  const version = useRef<string | null>(null);
  const shownData = useRef<ViewData | null>(null);
  const scrolls = useRef<Partial<Record<Tab, number>>>({});
  const resetScroll = useRef(false);

  const load = useCallback(async (target: Comparison | null, push = false, nextTab?: Tab, nextRange: CommitRange | null = null) => {
    if (!viewId) return;
    const n = ++seq.current;
    const other = !sameTarget(target, requested.current);
    asked.current = target;
    setLoading(true);
    if (other) setSwitching(true);

    try {
      const before = other ? null : shownData.current;
      let result = await fetchView(viewId, target, before?.version ?? null);
      if (n !== seq.current) return;
      let files = keepSameFiles(before?.diff.files ?? [], result.diff.files, result.kept ?? []);
      if (!files) {
        result = await fetchView(viewId, target);
        if (n !== seq.current) return;
        files = result.diff.files;
      }
      result = { ...result, diff: { ...result.diff, files } };

      const root = result.diff.repoRoot;
      const fresh = other || version.current === null;
      requested.current = target;
      version.current = result.version;
      if (push && other) {
        codeNow.current = codeNow.current.slice(-1);
        setCode(codeNow.current);
        history.pushState({ range: nextRange, code: toSave(codeNow.current) }, "", target ? `?${comparisonQuery(target)}` : location.pathname);
      }
      if (other) {
        scrolls.current = {};
        resetScroll.current = true;
        setRange(nextRange);
      }
      if (nextTab || fresh) {
        const mine = isFor(root, result.diff);
        const topical = result.reviews.some(mine) || result.groupings.some((g) => mine(g) && g.error === null);
        setTab((t) => {
          const want = nextTab ?? t;
          return want === "topics" && !topical ? "files" : want;
        });
      }

      setData(result);
      setReviews(result.reviews);
      setGroupings(result.groupings);
      setThreads((prev) => mergeThreads(prev, result.threads));
      setStatus(result.status);
      setError(null);
      setStale(false);
    } catch (e) {
      if (n !== seq.current) return;
      setError({ message: errorMessage(e), status: e instanceof ApiError ? e.status : 0 });
    } finally {
      if (n === seq.current) {
        setLoading(false);
        setSwitching(false);
      }
    }
  }, [viewId]);

  useEffect(() => {
    void load(requested.current);
    const onPop = () => {
      codeNow.current = savedCode();
      setCode(codeNow.current);
      const target = comparisonFromQuery(new URLSearchParams(location.search));
      if (!sameTarget(target, asked.current)) void load(target, false, undefined, savedRange());
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [load]);

  useEffect(() => {
    if (!viewId) return;
    let timer = 0;
    let stopped = false;
    const check = async () => {
      const target = requested.current;
      const loaded = version.current;
      const started = performance.now();
      try {
        if (loaded !== null && !document.hidden) {
          const v = await fetchVersion(viewId, target);
          if (!stopped && version.current === loaded && requested.current === target) setStale(v !== loaded);
        }
      } catch {}
      if (!stopped) timer = window.setTimeout(check, Math.max(POLL_MS, 10 * (performance.now() - started)));
    };
    timer = window.setTimeout(check, POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [viewId]);

  const loadFile = useCallback(
    async (path: string) => {
      const loaded = version.current;
      if (!viewId || loaded === null) return;
      const file = await fetchFile(viewId, requested.current, loaded, path);
      setData((d) => (d && version.current === loaded ? { ...d, diff: { ...d.diff, files: d.diff.files.map((f) => (f.path === path ? file : f)) } } : d));
    },
    [viewId],
  );

  const loadRefs = useCallback((repo?: string) => fetchRefs(viewId ?? "", repo), [viewId]);

  const loadCode = useCallback(
    (path: string) => {
      const loaded = version.current;
      if (!viewId || loaded === null) return Promise.reject(new Error("The diff is not loaded yet."));
      return fetchRepoFile(viewId, requested.current, loaded, path);
    },
    [viewId],
  );
  const codeUrl = useCallback(
    (path: string, old?: boolean) => rawFileUrl(viewId ?? "", requested.current, version.current ?? "", path, old),
    [viewId],
  );

  const showCode = useCallback((stack: Peek[], push: boolean) => {
    const state = { ...(history.state as object | null), code: toSave(stack) };
    if (push) history.pushState(state, "");
    else history.replaceState(state, "");
    codeNow.current = stack;
    setCode(stack);
  }, []);
  const openCode = useCallback(
    (path: string, line: number | null, from: ClickedAt | null = null, name?: string) => {
      const stack = codeNow.current;
      const top = stack.at(-1);
      const next: Peek = { path, line, seq: ++peeks, name, listed: from === null };
      if (from === null) return showCode(top?.listed ? [...stack.slice(0, -1), next] : [...stack, next], !top?.listed);
      if (!top || !from.panel || top.path !== from.path) return showCode([next], true);
      const here = [...stack.slice(0, -1), { ...top, line: from.line ?? top.line, listed: false }];
      showCode(here, false);
      showCode([...here, next], true);
    },
    [showCode],
  );
  const closeCode = useCallback(() => {
    if (codeNow.current.length) showCode([], true);
  }, [showCode]);
  const codeTop = code.at(-1) ?? null;
  const readFile = useCallback((path: string, line: number | null) => setCodeFile({ path, line, seq: ++peeks }), []);

  const closeLookup = useCallback(() => {
    lookupSeq.current++;
    setLookup(null);
  }, []);
  const searchFor = useCallback(
    (text: string) => {
      setWholeWord(true);
      setMatchCase(true);
      setQuery(text);
      setHit(null);
      setSidebarOpen(true);
    },
    [setSidebarOpen],
  );
  const findDefinition = useCallback<FindDefinition>(
    (text, from, x, y, at) => {
      if (!viewId) return;
      const seq = ++lookupSeq.current;
      const current = (update: (l: DefinitionLookup) => DefinitionLookup) =>
        setLookup((l) => (l && seq === lookupSeq.current ? update(l) : l));
      const fail = (e: unknown) => current((l) => ({ ...l, error: errorMessage(e) }));
      const findLines = () =>
        searchRepo(viewId, requested.current, version.current ?? "", text, true, true, false, new AbortController().signal).then(
          (r) =>
            current((l) => ({
              ...l,
              hits: rankDefinitions(r.hits, from.path).slice(0, SEARCH_LIMIT),
              lines: true,
              more: r.more.hits || r.more.defs || r.hits.length > SEARCH_LIMIT,
            })),
          fail,
        );

      setLookup({ name: text, from, byName: false, x, y, at, hits: null, lines: false, more: false, error: null });
      if (!isName(text)) return void findLines();
      fetchDefinitions(viewId, requested.current, version.current ?? "", text, from).then((r) => {
        if (seq !== lookupSeq.current) return;
        if (r.declared) {
          closeLookup();
          searchFor(text);
          return;
        }
        const hits = rankDefinitions(r.hits, from.path);
        if (hits.length === 0 && r.member) {
          closeLookup();
          searchFor(text);
          return;
        }
        if (hits.length === 0) return void findLines();
        if (hits.length === 1 && !r.byName) {
          closeLookup();
          openCode(hits[0]!.path, hits[0]!.no, from, text);
          return;
        }
        current((l) => ({ ...l, hits, byName: r.byName, more: r.more }));
      }, fail);
    },
    [viewId, openCode, closeLookup, searchFor],
  );

  const diff = data?.diff ?? null;
  shownData.current = data;
  const compareWith = (next: Comparison, nextTab?: Tab, nextRange: CommitRange | null = null) => {
    if (data) void load(sameComparison(next, data.opened) ? null : next, true, nextTab, nextRange);
  };

  const stepIndex = range && diff ? range.commits.findIndex((c) => c.parents.length > 0 && sameComparison(commitComparison(c), diff)) : -1;
  const stepping = stepIndex >= 0 ? range : null;

  const viewCommit = (c: CommitInfo) => {
    if (!diff) return;
    const outer = stepping ?? { compare: requested.current, commits: diff.commits, count: diff.commitCount };
    compareWith(commitComparison(c), "files", outer);
  };
  const showAllCommits = () => stepping && void load(stepping.compare, true);

  const showReview = (r: Opened, at: string | null = null) => {
    if (!diff) return;
    setPickedAt(at);
    if (r.repo === diff.repoRoot) compareWith(r.compare, "topics");
    else location.assign(`/v/${encodeURIComponent(r.view)}?${comparisonQuery(r.compare)}${at ? `&review=${encodeURIComponent(at)}` : ""}`);
  };

  const reviewCount = useRef<number | null>(null);
  useEffect(() => {
    if (!data) return;
    if (reviewCount.current !== null && reviews.length > reviewCount.current) setPickedAt(null);
    reviewCount.current = reviews.length;
  }, [data !== null, reviews]);

  const onOpened = useRef(showReview);
  onOpened.current = showReview;

  useEffect(() => {
    if (!viewId) return;
    const events = new EventSource(viewUrl(viewId, "events"));
    const on = <T,>(name: string, fn: (data: T) => void) =>
      events.addEventListener(name, (e) => fn(JSON.parse((e as MessageEvent<string>).data) as T));
    on<Thread>("thread", (thread) =>
      setThreads((prev) => {
        noteArrivals(prev.find((t) => t.id === thread.id), thread);
        return mergeThreads(prev, [thread]);
      }),
    );
    on<SessionStatus>("status", setStatus);
    events.addEventListener("open", () => setConnected(true));
    events.addEventListener("error", () => setConnected(false));
    on<Review[]>("reviews", setReviews);
    on<Grouping[]>("groupings", setGroupings);
    on<Opened>("view", (o) => onOpened.current(o));
    return () => events.close();
  }, [viewId]);

  const comparisonKey = diff && JSON.stringify([diff.base, diff.head, diff.threeDot, diff.overrides, diff.excluded]);
  const current = useMemo<Comparison | null>(
    () => diff && { base: diff.base, head: diff.head, threeDot: diff.threeDot, overrides: diff.overrides, excluded: diff.excluded },
    [comparisonKey],
  );
  const repoCommits = JSON.stringify(diff?.repos.map((r) => [r.dir, r.oldCommit, r.headCommit]) ?? []);

  const linesOf = useRef(new WeakMap<FileDiff, string[]>());
  const newLines = useMemo(() => {
    const files = new Map(diff?.files.map((f) => [f.path, f]));
    return (path: string) => {
      const file = files.get(path);
      if (!file || file.newContent === null) return null;
      let lines = linesOf.current.get(file);
      if (!lines) {
        lines = splitLines(file.newContent);
        linesOf.current.set(file, lines);
      }
      return lines;
    };
  }, [diff]);
  const latestLines = useRef(newLines);
  latestLines.current = newLines;

  const actions = useMemo<CommentActions>(() => {
    const repos = JSON.parse(repoCommits) as [string, string | null, string | null][];
    const versions = (path: string) => {
      const r = repos.find(([dir]) => dir === "" || path.startsWith(`${dir}/`));
      return { old: r?.[1] ?? null, new: r?.[2] ?? null };
    };
    const update = (thread: Thread) => setThreads((prev) => mergeThreads(prev, [thread]));

    return {
      versions,
      create: async (anchor, snippet, body) => {
        if (!viewId || !current) return;
        const full: ThreadAnchor = anchor.path === null ? { ...anchor, compare: current } : { ...anchor, commit: versions(anchor.path)[anchor.side ?? "new"] };
        const lines = full.side === "new" && full.commit === null ? latestLines.current(full.path) : null;
        const context = lines && full.side !== null ? contextOf(lines, full.start, full.end) : null;
        update(await createThread(viewId, full, snippet, context, body));
      },
      reply: async (threadId, body) => {
        if (viewId) update(await replyToThread(viewId, threadId, body));
      },
      edit: async (threadId, commentId, body) => {
        if (viewId) update(await editComment(viewId, threadId, commentId, body));
      },
      remove: async (threadId, commentId) => {
        if (viewId) update(await deleteComment(viewId, threadId, commentId));
      },
    };
  }, [viewId, repoCommits, current]);

  const placements = useRef(new WeakMap<Thread, { lines: string[] | null; placed: Thread }>());
  const placed = useCallback(
    (t: Thread) => {
      const { anchor } = t;
      const onWorkingTree = anchor.side === "new" && anchor.commit === null && actions.versions(anchor.path).new === null;
      const lines = onWorkingTree ? newLines(anchor.path) : null;
      const known = placements.current.get(t);
      if (known && known.lines === lines) return known.placed;
      const p = lines ? locate(t, lines) : t;
      placements.current.set(t, { lines, placed: p });
      return p;
    },
    [newLines, actions],
  );
  const lastLive = useRef<Thread[]>([]);
  const live = useMemo(() => {
    const next = threads.filter((t) => t.comments.length > 0).map(placed);
    const prev = lastLive.current;
    if (next.length === prev.length && next.every((t, i) => t === prev[i])) return prev;
    lastLive.current = next;
    return next;
  }, [threads, placed]);

  const pathThreads = useRef(new Map<string, Thread[]>());
  const active = ["waiting", "working"].includes(claudeState(status, connected));
  const comments = useMemo<Pick<CommentsApi, keyof CommentActions | "threadsFor" | "threadsForTopic" | "read" | "active">>(() => {
    const byPath = new Map<string, Thread[]>();
    const byTopic = new Map<string, Thread[]>();
    const add = (map: Map<string, Thread[]>, key: string, t: Thread) => {
      const list = map.get(key);
      if (list) list.push(t);
      else map.set(key, [t]);
    };
    for (const t of live) {
      const { anchor } = t;
      if (anchor.path !== null) add(byPath, anchor.path, t);
      else if (current && sameComparison(anchor.compare, current)) add(byTopic, anchor.topic, t);
    }

    for (const [path, list] of byPath) {
      const old = pathThreads.current.get(path);
      if (old && old.length === list.length && old.every((t, i) => t === list[i])) byPath.set(path, old);
    }
    pathThreads.current = byPath;

    return {
      ...actions,
      threadsFor: (path) => byPath.get(path) ?? NO_THREADS,
      threadsForTopic: (title) => byTopic.get(title) ?? NO_THREADS,
      read: status?.read ?? 0,
      active,
    };
  }, [live, actions, current, status?.read, active]);

  const review = useMemo(() => {
    if (!diff) return null;
    const mine = reviews.filter(isFor(diff.repoRoot, diff));
    return mine.find((r) => r.createdAt === pickedAt) ?? mine.at(-1) ?? null;
  }, [reviews, diff, pickedAt]);
  const grouping = diff ? (groupings.find(isFor(diff.repoRoot, diff)) ?? null) : null;
  const group = async (ask: TopicRequest) => {
    if (viewId && current) setGroupings(await groupTopics(viewId, current, ask));
  };
  const synced = useRef<string | null>(null);
  useEffect(() => {
    const before = review?.changes;
    if (!viewId || !current || !data || !review || !before || (grouping && grouping.error === null)) return;
    const key = `${review.createdAt} ${data.version}`;
    const now = data.diff.files.flatMap(changeIds);
    if (synced.current === key || (now.length === Object.keys(before).length && now.every((id) => id in before))) return;
    synced.current = key;
    groupTopics(viewId, current, { sync: review.createdAt }).then(setGroupings, () => {});
  }, [viewId, current, data, review, grouping]);
  const removeReview = async (r: Review) => {
    if (viewId) setReviews(await deleteReview(viewId, r));
  };

  const entries = useMemo(
    () =>
      [...(diff?.files ?? [])]
        .sort((a, b) => comparePaths(a.path, b.path))
        .map((file, i) => ({ file, anchor: `file-${i}` })),
    [diff],
  );
  const shown = useMemo(() => matching(entries, filter), [entries, filter]);
  const lastTopics = useRef<TopicView[]>([]);
  const topics = useMemo(() => {
    const next = review && diff ? buildTopics(review, entries.map((e) => e.file), diff.repos) : [];
    lastTopics.current = keepSameTopics(lastTopics.current, next);
    return lastTopics.current;
  }, [review, entries, diff]);
  const topicFiles = useMemo(
    () =>
      topics
        .flatMap((t) => t.parts.filter((p) => t.firstFor.has(p.file.path)))
        .sort((a, b) => comparePaths(a.file.path, b.file.path)),
    [topics],
  );

  const view: Tab = tab === "topics" || tab === "code" ? tab : tab === "commits" && diff?.commits.length ? "commits" : "files";

  const searched = useDeferredValue(query);
  const repoQuery = searched.trim();
  const repoKey = `${wholeWord}\0${matchCase}\0${repoQuery}`;
  const listAll = allFor === repoKey;
  const searchKey = `${repoKey}\0${listAll}`;
  const loadedVersion = data?.version ?? null;
  useEffect(() => {
    if (!repoQuery || !viewId || loadedVersion === null) return;
    const aborted = new AbortController();
    const timer = window.setTimeout(() => {
      searchRepo(viewId, requested.current, loadedVersion, repoQuery, wholeWord, matchCase, listAll, aborted.signal).then(
        (result) => setRepoSearch({ query: searchKey, result, error: null }),
        (e: unknown) => !aborted.signal.aborted && setRepoSearch({ query: searchKey, result: null, error: errorMessage(e) }),
      );
    }, REPO_SEARCH_MS);
    return () => {
      clearTimeout(timer);
      aborted.abort();
    };
  }, [searchKey, viewId, loadedVersion]);
  const repoResult = repoSearch?.query === searchKey && repoSearch.result?.version === loadedVersion ? repoSearch.result : null;
  const repoError = repoSearch?.query === searchKey ? repoSearch.error : null;
  const repoStale = repoSearch?.query === searchKey && repoSearch.result !== null && repoSearch.result.version !== loadedVersion;

  const searchedName = isName(searched.trim()) ? searched.trim() : "";

  const repoFiles = diff?.files;
  const definitions = useMemo(() => {
    const defs = searchedName ? (repoResult?.defs ?? []) : [];
    const fields = (repoResult?.hits ?? []).filter((f) => f.role === "field" && !defs.some((h) => h.path === f.path && h.no === f.no));
    const hits = [...defs, ...fields];
    return hits.length ? definitionsFound(hits, repoFiles ?? [], searched.trim(), matchCase) : null;
  }, [searched, searchedName, repoFiles, repoResult, matchCase]);
  const changesFound = useMemo(() => searchChanges(shown.map((e) => e.file), searched, wholeWord, matchCase), [shown, searched, wholeWord, matchCase]);
  const sections = useMemo(
    () => searchSections(changesFound, repoResult, repoFiles ?? [], repoQuery, wholeWord, matchCase, definitions),
    [changesFound, repoResult, repoFiles, repoQuery, wholeWord, matchCase, definitions],
  );
  const foldReferences = definitions !== null || (searchedName !== "" && !repoError && !repoResult);
  let searchNote: string | null = null;
  if (repoError) searchNote = `Could not search the repository: ${repoError}`;
  else if (repoStale) searchNote = "The files changed. Load the new changes to search the repository.";
  else if (!repoResult) searchNote = "Searching the repository…";
  else if (sections.length === 0) searchNote = definitions ? "No other line has it." : "No matches.";
  const openHit = (next: Hit) => {
    setHit(next);
    if (view === "code" && (codeFile === null || codeFile.path === next.path)) return readFile(next.path, next.no);
    if (!next.inDiff || view === "code") return openCode(next.path, next.no);
    if (view !== "files") setTab("files");
    revealLine(next);
  };
  const stepHit = (dir: 1 | -1) => {
    const hits = [...(definitions?.hits ?? []), ...sections.flatMap((s) => s.found.hits)];
    const i = hit ? hits.indexOf(hit) : -1;
    const next = hits[i < 0 ? (dir > 0 ? 0 : hits.length - 1) : (i + dir + hits.length) % hits.length];
    if (next) openHit(next);
  };
  const topicTab = view === "topics" && topics.length > 0;

  useEffect(() => (diff !== null ? startAnchoring() : undefined), [diff !== null]);
  useEffect(() => (diff !== null ? followActiveFile() : undefined), [diff !== null]);

  const visited = useRef(new Set<Tab>());
  visited.current.add(view);
  const shownView = useRef(view);
  useEffect(() => {
    const onScroll = () => {
      scrolls.current[shownView.current] = window.scrollY;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  const pendingSelect = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (shownView.current === view) return;
    shownView.current = view;
    window.scrollTo(0, scrolls.current[view] ?? 0);
    const target = pendingSelect.current && document.getElementById(pendingSelect.current);
    pendingSelect.current = null;
    if (target) go(target);
  }, [view]);

  const [opening, setOpening] = useState<{ anchor: string } | null>(null);
  useLayoutEffect(() => {
    const target = opening && document.getElementById(opening.anchor);
    if (target) go(target);
  }, [opening]);

  useLayoutEffect(() => {
    if (!resetScroll.current) return;
    resetScroll.current = false;
    scrollToTop();
  });

  const place = useCallback(
    (t: Thread): Place | null => {
      const { anchor } = t;
      if (anchor.path === null) {
        if (!current || !sameComparison(anchor.compare, current)) return null;
        const i = topics.findIndex((topic) => topic.title === anchor.topic);
        return i < 0 ? null : { tab: "topics", rank: topicTab ? i : i - topics.length };
      }
      const fileIndex = entries.findIndex((e) => e.file.path === anchor.path);
      const shownVersion = onShownVersion(t, comments.versions);
      const inCode = anchor.side !== "old" && shownVersion;
      if (fileIndex < 0) return inCode ? { tab: "code", rank: topics.length + entries.length } : null;
      const { file } = entries[fileIndex]!;
      const rank = topicTab ? topics.length + fileIndex : fileIndex;
      if (anchor.side !== null && !file.lazy && !unreadAdded(file) && !(shownVersion && hasLine(file.hunks, anchor.side, anchor.end))) {
        return inCode ? { tab: "code", rank } : null;
      }
      if (!topicTab) return { tab: "files", rank };
      const topicIndex = topics.findIndex((topic) => topicShows(topic, t, comments.versions));
      return topicIndex >= 0 ? { tab: "topics", rank: topicIndex } : { tab: "files", rank };
    },
    [entries, topics, topicTab, comments.versions, current],
  );

  const conv = useConversations({
    repoRoot: diff?.repoRoot ?? null,
    threads: live,
    place,
    show: (t, p) => {
      if (p.tab === "code") {
        if (t.anchor.path !== null) openCode(t.anchor.path, t.anchor.start);
        return;
      }
      if (topicTab || tab === "commits" || view === "code" || p.tab === "topics") setTab(p.tab);
      const { path } = t.anchor;
      if (p.tab === "files" && path !== null && !path.toLowerCase().includes(filter.trim().toLowerCase())) setFilter("");
    },
  });
  const commentsValue = useMemo(() => ({ ...comments, ...conv.api }), [comments, conv.api]);

  const claude = claudeState(status, connected);
  const [help, setHelp] = useState(false);
  useShortcuts({
    Escape: () => (lookup ? closeLookup() : help ? setHelp(false) : codeTop ? closeCode() : conv.setOpen(false)),
  });

  const [isViewed, toggleViewed] = useViewed(diff && `diff-review:viewed:${diff.repoRoot}`, (f: FileDiff) => f.path, signature);
  const [isTopicViewed, toggleTopicViewed] = useViewed(
    diff && `diff-review:viewed-topics:${diff.repoRoot}`,
    (t: TopicView) => t.key,
    (t) => t.signature,
  );
  const isTopicFileViewed = useCallback(
    (f: FileDiff) => topics.every((t) => isTopicViewed(t) || !t.parts.some((p) => p.file.path === f.path)),
    [topics, isTopicViewed],
  );

  const select = (anchor: string) => {
    if (!topicTab && view !== "files") {
      pendingSelect.current = anchor;
      setTab("files");
      return;
    }
    const el = document.getElementById(anchor);
    if (el) go(el);
    else if (topicTab) setOpening({ anchor });
  };
  const showDiff = (path: string) => {
    const entry = entries.find((e) => e.file.path === path);
    if (!entry) return;
    if (!matching([entry], filter).length) setFilter("");
    if (view !== "files") {
      pendingSelect.current = entry.anchor;
      setTab("files");
    } else setOpening({ anchor: entry.anchor });
  };
  const pick = (entry: TreeEntry) => {
    if (view === "code") readFile(entry.path, null);
    else if (entry.anchor !== null) select(entry.anchor);
  };
  const latestPick = useRef(pick);
  latestPick.current = pick;
  const onPick = useCallback((entry: TreeEntry) => latestPick.current(entry), []);
  const treeEntries = useMemo(() => (topicTab ? matching(topicFiles, filter) : shown), [topicTab, topicFiles, filter, shown]);

  const allFiles = view === "code";
  useEffect(() => {
    if (!allFiles || !viewId || loadedVersion === null || repoTree?.version === loadedVersion) return;
    let cancelled = false;
    fetchTree(viewId, requested.current, loadedVersion).then(
      (paths) => !cancelled && setRepoTree({ version: loadedVersion, paths, error: null }),
      (e: unknown) => !cancelled && setRepoTree({ version: loadedVersion, paths: null, error: errorMessage(e) }),
    );
    return () => {
      cancelled = true;
    };
  }, [allFiles, viewId, loadedVersion]);
  const allEntries = useMemo<TreeEntry[] | null>(() => {
    const paths = repoTree?.version === loadedVersion ? repoTree.paths : null;
    if (!paths || !diff) return null;
    const files = new Map(diff.files.map((f) => [f.path, f]));
    return paths.map((path) => ({ path, file: files.get(path) ?? null, anchor: null }));
  }, [repoTree, loadedVersion, diff]);
  const filterText = filter.trim().toLowerCase();
  const browsing = allFiles && !filterText;
  const treeList = useMemo<TreeEntry[] | null>(() => {
    if (!allFiles) return treeEntries.map(({ file, anchor }) => ({ path: file.path, file, anchor }));
    return allEntries && (filterText ? allEntries.filter((e) => e.path.toLowerCase().includes(filterText)) : allEntries);
  }, [allFiles, allEntries, filterText, treeEntries]);

  const codePath = codeFile?.path ?? null;
  useEffect(() => {
    if (codePath !== null) setOpenDirs((dirs) => withDirsOf(dirs, [codePath]));
  }, [codePath]);

  const toggleDir = useCallback((path: string) => setFoldedDirs(flip(path)), []);
  const toggleOpen = useCallback((path: string) => setOpenDirs(flip(path)), []);
  const isOpen = useCallback((path: string) => (browsing ? openDirs.has(path) : !foldedDirs.has(path)), [browsing, openDirs, foldedDirs]);
  const shownDirs = useMemo(() => (browsing || !treeList ? [] : dirPaths(treeList, foldedDirs)), [browsing, treeList, foldedDirs]);
  const anyDirOpen = browsing ? openDirs.size > 0 : shownDirs.some((d) => !foldedDirs.has(d));
  const canFold = browsing ? allEntries !== null && allEntries.length > 0 : shownDirs.length > 0;
  const foldAll = () => {
    if (!browsing) setFoldedDirs(anyDirOpen && treeList ? new Set(dirPaths(treeList)) : new Set());
    else setOpenDirs(anyDirOpen ? new Set() : withDirsOf(new Set(), [...(diff?.files.map((f) => f.path) ?? []), ...(codePath === null ? [] : [codePath])]));
  };
  const unfoldLabel = browsing ? "Open the folders with changes" : "Expand all folders";

  if (!viewId) {
    return <Notice title="This link is incomplete">Open the exact link Claude gave you.</Notice>;
  }
  if (error && !diff) {
    const hint =
      error.status === 404 ? "The server restarted since this link was made. Ask Claude to open the viewer again." : null;
    return (
      <Notice title="Could not load the diff">
        {error.message}
        {hint && <p>{hint}</p>}
        {!hint && requested.current && (
          <p>
            <a href={location.pathname}>Open the comparison Claude chose</a>
          </p>
        )}
      </Notice>
    );
  }
  if (!diff) return <Notice title="Loading diff…" />;

  const codePanel = (peek: Peek, full: boolean) => (
    <CodePanel
      full={full}
      peek={peek}
      file={diff.files.find((f) => f.path === peek.path)}
      revision={revisionOf(actions.versions(peek.path).new)}
      version={loadedVersion ?? ""}
      load={loadCode}
      raw={codeUrl}
      trail={full ? [peek] : code}
      onGo={(steps) => history.go(steps)}
      onClose={closeCode}
      onShowDiff={() => showDiff(peek.path)}
    />
  );

  return (
    <FileLoader.Provider value={loadFile}>
      <RawUrl.Provider value={codeUrl}>
        <FindDefinitionContext.Provider value={findDefinition}>
          <CommentActionsContext.Provider value={actions}>
            <CommentsContext.Provider value={commentsValue}>
              <div className="app">
                <header className="topbar">
                  <div className={`loading-bar${switching ? " is-active" : ""}`} aria-hidden="true" />
                  <SidebarToggle open={sidebarOpen} onToggle={() => setSidebarOpen((o) => !o)} />
                  <div className="topbar-title">
                    <CompareControls diff={diff} loadRefs={loadRefs} onCompare={compareWith} />
                    <RepoComparisons diff={diff} loadRefs={loadRefs} onCompare={compareWith} />
                  </div>
                  <ChangeStats files={diff.files} />
                  <RefreshButton stale={stale} loading={loading} onClick={() => void load(requested.current)} />
                  <span className="spacer" />
                  <ViewTabs view={view} commitCount={stepping?.count ?? diff.commitCount} onSelect={setTab} />
                  <ConversationsButton
                    conv={conv}
                    shown={conv.open && !codeTop}
                    onClick={() => {
                      closeCode();
                      conv.setOpen((o) => codeTop !== null || !o);
                    }}
                  />
                  <KeyboardButton onClick={() => setHelp(true)} />
                  <ThemeToggle />
                  <ClaudeStatus state={claude} />
                </header>

                {error && <div className="banner">{error.message}</div>}

                <div className={`layout${codeTop ? " with-code" : conv.open ? " with-conversations" : ""}${sidebarOpen ? "" : " no-sidebar"}`}>
                  <aside className="sidebar" hidden={!sidebarOpen}>
                    <div className="view">
                      <div className="filter-row">
                        <input
                          className="filter"
                          type="search"
                          placeholder="Filter files"
                          value={filter}
                          onChange={(e) => setFilter(e.target.value)}
                          aria-label="Filter files"
                        />
                        {canFold && !searched.trim() && (
                          <button
                            className="icon-button"
                            aria-label={anyDirOpen ? "Collapse all folders" : unfoldLabel}
                            title={anyDirOpen ? "Collapse all folders" : unfoldLabel}
                            onClick={foldAll}
                          >
                            <FoldIcon fold={anyDirOpen} />
                          </button>
                        )}
                      </div>
                      <div className="filter-row">
                        <div className="search-box">
                          <input
                            className="filter"
                            type="search"
                            placeholder="Search the code"
                            value={query}
                            onChange={(e) => {
                              setQuery(e.target.value);
                              setHit(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                              e.preventDefault();
                              stepHit(e.shiftKey ? -1 : 1);
                            }}
                            aria-label="Search the diff and the repository"
                            title="Searches every file of the compared version, so lines the diff removes are not found. Enter goes to the next match, Shift+Enter to the previous one."
                          />
                          <div className="search-options">
                            <button
                              className="search-option"
                              aria-pressed={matchCase}
                              aria-label="Match case"
                              title={
                                matchCase
                                  ? "Matching the name as it is written. Click to also find it in any case and every spelling: userId then finds user_id, USER_ID and user-id."
                                  : "Finding the name in any case and every spelling: userId also finds user_id, USER_ID and user-id. Click to match it as it is written."
                              }
                              onClick={() => {
                                setMatchCase((c) => !c);
                                setHit(null);
                              }}
                            >
                              <MatchCaseIcon />
                            </button>
                            <button
                              className="search-option"
                              aria-pressed={wholeWord}
                              aria-label="Match whole word"
                              title={wholeWord ? "Matching whole words only. Click to also match parts of words." : "Matching parts of words. Click to match whole words only."}
                              onClick={() => {
                                setWholeWord((w) => !w);
                                setHit(null);
                              }}
                            >
                              <WholeWordIcon />
                            </button>
                          </div>
                        </div>
                      </div>
                      {searched.trim() ? (
                        <SearchResults
                          key={repoKey}
                          definitions={definitions}
                          sections={sections}
                          note={searchNote}
                          current={hit}
                          foldReferences={foldReferences}
                          more={repoResult?.more ?? null}
                          onShowAll={() => setAllFor(repoKey)}
                          onOpen={openHit}
                        />
                      ) : treeList ? (
                        <FileTree
                          entries={treeList}
                          isViewed={topicTab ? isTopicFileViewed : isViewed}
                          onSelect={onPick}
                          isOpen={isOpen}
                          onToggle={browsing ? toggleOpen : toggleDir}
                          current={allFiles ? codePath : null}
                          marked={allFiles}
                        />
                      ) : (
                        <p className="tree-empty">
                          {repoTree?.version === loadedVersion && repoTree.error ? `Could not list the files: ${repoTree.error}` : "Listing the files…"}
                        </p>
                      )}
                    </div>
                  </aside>
                  {sidebarOpen && <ResizeHandle edge={EDGES.sidebar} label="Resize the sidebar" />}

                  <main className={`files${switching ? " is-switching" : ""}`}>
                    {view !== "code" &&
                      repoFailures(diff.repos).map((f) => (
                        <p key={f.error} className="file-note inline">
                          Not compared in {f.dirs.join(", ")}: {f.error}
                        </p>
                      ))}
                    {stepping && view !== "commits" && view !== "code" && (
                      <CommitBar commits={stepping.commits} count={stepping.count} index={stepIndex} onView={viewCommit} onAll={showAllCommits} />
                    )}
                    {(view === "topics" || view === "files") && diff.files.length === 0 && <Notice title="No changes">{noChanges(diff)}</Notice>}
                    {visited.current.has("topics") && (
                      <div className="view" hidden={view !== "topics"}>
                        <ReviewBar
                          reviews={reviews}
                          review={review}
                          grouping={grouping}
                          repoRoot={diff.repoRoot}
                          hasChanges={diff.files.length > 0}
                          onPick={(r) => showReview(r, r.createdAt)}
                          onGroup={group}
                          onRemove={removeReview}
                        />
                        {topics.map((t) => (
                          <TopicSection
                            key={t.key}
                            topic={t}
                            viewed={isTopicViewed(t)}
                            opening={opening}
                            onToggleViewed={() => toggleTopicViewed(t)}
                          />
                        ))}
                      </div>
                    )}
                    {visited.current.has("files") && diff.files.length > 0 && (
                      <div className="view" hidden={view !== "files"}>
                        {shown.map(({ file, anchor }) => (
                          <FileCard
                            key={file.path}
                            file={file}
                            anchor={anchor}
                            viewed={isViewed(file)}
                            onToggleViewed={toggleViewed}
                          />
                        ))}
                      </div>
                    )}
                    {visited.current.has("commits") && diff.commits.length > 0 && (
                      <div className="view" hidden={view !== "commits"}>
                        <CommitList
                          commits={stepping?.commits ?? diff.commits}
                          count={stepping?.count ?? diff.commitCount}
                          current={stepping ? diff.head : null}
                          onView={viewCommit}
                          onAll={showAllCommits}
                        />
                      </div>
                    )}
                    {view === "code" && (
                      <div className="view">{codeFile ? codePanel(codeFile, true) : <p className="code-empty">Pick a file in the tree to read it.</p>}</div>
                    )}
                  </main>
                </div>
                {codeTop ? codePanel(codeTop, false) : conv.open && <ConversationsPanel conv={conv} />}
              </div>
              {help && <ShortcutHelp onClose={() => setHelp(false)} />}
              {lookup && (
                <DefinitionMenu
                  lookup={lookup}
                  onPick={(h) => {
                    closeLookup();
                    openCode(h.path, h.no, lookup.from, lookup.name);
                  }}
                  onSearch={() => {
                    searchFor(lookup.name);
                    closeLookup();
                  }}
                  onClose={closeLookup}
                />
              )}
            </CommentsContext.Provider>
          </CommentActionsContext.Provider>
        </FindDefinitionContext.Provider>
      </RawUrl.Provider>
    </FileLoader.Provider>
  );
}

function revisionOf(commit: string | null): string {
  return commit ? `at ${commit.slice(0, 7)}` : "working tree";
}

const flip = (path: string) => (dirs: ReadonlySet<string>) => {
  const next = new Set(dirs);
  if (!next.delete(path)) next.add(path);
  return next;
};

function matching<T extends { file: FileDiff }>(list: T[], filter: string): T[] {
  const q = filter.trim().toLowerCase();
  return q ? list.filter((e) => e.file.path.toLowerCase().includes(q)) : list;
}

function keepSameFiles(before: FileDiff[], sent: FileDiff[], kept: string[]): FileDiff[] | null {
  const old = new Map(before.map((f) => [f.path, f]));
  const fresh = sent.map((f) => {
    const o = old.get(f.path);
    return o && sameJson(o, f) ? o : f;
  });
  if (!kept.length) return fresh;
  const reused = kept.map((p) => old.get(p));
  if (reused.some((f) => !f)) return null;
  return [...(reused as FileDiff[]), ...fresh].sort((a, b) => compareText(a.path, b.path));
}

function mergeThreads(base: Thread[], updates: Thread[]): Thread[] {
  const next = [...base];
  for (const t of updates) {
    const i = next.findIndex((x) => x.id === t.id);
    const current = next[i];
    if (!current) next.push(t);
    else if (t.rev >= current.rev) next[i] = t;
  }
  return next;
}

function noChanges(d: DiffResult): ReactNode {
  const from =
    d.threeDot && d.oldCommit && d.oldCommit !== d.baseCommit ? (
      <>
        the merge base of <code>{refLabel(d.base)}</code> and <code>{refLabel(d.head ?? "HEAD")}</code>
      </>
    ) : (
      <code>{refLabel(d.base)}</code>
    );
  return d.head === null ? <>The working tree matches {from}.</> : <><code>{refLabel(d.head)}</code> has the same files as {from}.</>;
}

function Notice({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="notice">
      <h1>{title}</h1>
      {children && <div>{children}</div>}
    </div>
  );
}

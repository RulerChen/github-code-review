import { memo, type MouseEvent, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { stripCr } from "../shared/hunks";
import type { DiffLine, DisplayHunk, Expansion, Thread } from "../shared/types";
import { keepInPlace } from "./anchor";
import { NewThread, onShownVersion, ThreadView, unmark, useCommentActions } from "./comments";
import { FindDefinitionContext, selectedAt, wordAt } from "./definition";
import { type Token, type TokenLines, tokensAt } from "./highlight";
import { type ExpandDir, ExpandIcon } from "./icons";
import { intraline, type Marks } from "./intraline";

type Side = "old" | "new";

interface Selection {
  side: Side;
  start: number;
  end: number;
  pivot: number;
}

interface Drag {
  side: Side;
  pivot: number;
  end: number;
  toggle: boolean;
}

const span = (side: Side, pivot: number, end: number): Selection => ({
  side,
  pivot,
  start: Math.min(pivot, end),
  end: Math.max(pivot, end),
});

export type OnExpand = (dir: keyof Expansion, blockId: string, lines: number) => void;

interface Props {
  path: string;
  hunks: DisplayHunk[];
  oldTokens: TokenLines | null;
  newTokens: TokenLines | null;
  threads: Thread[];
  onExpand: OnExpand;
  single?: boolean;
  panel?: boolean;
}

const MARK = { add: "+", del: "-", context: " " } as const;
const EXPAND_STEP = 20;

function tokensFor(line: DiffLine, oldTokens: TokenLines | null, newTokens: TokenLines | null): Token[] | undefined {
  if (line.kind !== "del" && line.newNo && newTokens) return tokensAt(newTokens, line.newNo - 1);
  return line.oldNo ? tokensAt(oldTokens, line.oldNo - 1) : undefined;
}

interface Piece extends Token {
  changed?: boolean;
}

function cut(parts: Token[], marks: Marks): Piece[] {
  const out: Piece[] = [];
  let pos = 0;
  let m = 0;
  for (const t of parts) {
    const end = pos + t.content.length;
    for (let at = pos; at < end; ) {
      while (m < marks.length && marks[m + 1]! <= at) m += 2;
      const from = marks[m] ?? Infinity;
      const changed = from <= at;
      const stop = Math.min(end, changed ? marks[m + 1]! : from);
      out.push({ content: t.content.slice(at - pos, stop - pos), style: t.style, changed });
      at = stop;
    }
    pos = end;
  }
  return out;
}

function Code({ line, tokens, marks }: { line: DiffLine; tokens: Token[] | undefined; marks: Marks | null }) {
  const text = stripCr(line.text);
  const usable = tokens && stripCr(tokens.map((t) => t.content).join("")) === text;
  const parts: Piece[] | null = usable ? tokens : marks ? [{ content: text }] : null;
  const pieces = parts && marks ? cut(parts, marks) : parts;
  const plain = usable ? "tok" : undefined;
  const marked = usable ? "tok x" : "x";
  return (
    <>
      {pieces ? pieces.map((t, i) => (
        <span key={i} className={t.changed ? marked : plain} style={t.style}>
          {t.content}
        </span>
      )) : text}
      {line.noEol && (
        <span className="noeol" title="No newline at end of file" aria-label="No newline at end of file">
          ⊘
        </span>
      )}
    </>
  );
}

export const DiffTable = memo(function DiffTable({ path, hunks, oldTokens, newTokens, threads, onExpand, single = false, panel = single }: Props) {
  const { create, versions } = useCommentActions();
  const findDefinition = useContext(FindDefinitionContext);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);

  const rows = useMemo(() => (single ? [] : hunks.map((h) => toSplitRows(h.lines))), [hunks, single]);
  const marks = useMemo(() => rows.map((list) => list.map(marksOf)), [rows]);
  const threadsAt = useMemo(() => {
    const at = new Map<string, Thread[]>();
    for (const t of threads) {
      if (t.anchor.side === null || !onShownVersion(t, versions)) continue;
      const key = `${t.anchor.side}:${t.anchor.end}`;
      at.set(key, [...(at.get(key) ?? []), t]);
    }
    return at;
  }, [threads, versions]);

  const last = hunks[hunks.length - 1];
  const shown = drag ? span(drag.side, drag.pivot, drag.end) : selection;

  const isSelected = (side: Side, no: number | null) =>
    shown !== null && no !== null && shown.side === side && no >= shown.start && no <= shown.end;

  const selected = useRef<string | null>(null);
  const press = (e: MouseEvent) => {
    selected.current = e.ctrlKey || e.metaKey ? selectedAt(e.clientX, e.clientY) : null;
    const hit = e.button === 0 ? lineAt(e.target, true) : null;
    if (!hit) return;
    e.preventDefault();
    const [side, no] = hit;
    if (e.shiftKey && selection?.side === side) {
      setSelection(span(side, selection.pivot, no));
    } else {
      setDrag({ side, pivot: no, end: no, toggle: selection?.side === side && selection.start === no && selection.end === no });
    }
  };

  const hover = (e: MouseEvent) => {
    const hit = drag ? lineAt(e.target, false) : null;
    if (drag && hit && hit[0] === drag.side && hit[1] !== drag.end) setDrag({ ...drag, end: hit[1] });
  };

  useEffect(() => {
    if (!drag) return;
    const release = () => {
      setSelection(drag.toggle && drag.end === drag.pivot ? null : span(drag.side, drag.pivot, drag.end));
      setDrag(null);
    };
    window.addEventListener("mouseup", release);
    return () => window.removeEventListener("mouseup", release);
  }, [drag]);

  const lookUp = (e: MouseEvent) => {
    if (!findDefinition || e.button !== 0 || !(e.ctrlKey || e.metaKey)) return;
    const word = selected.current === null ? wordAt(e.clientX, e.clientY) : null;
    const text = selected.current ?? word?.text;
    if (!text) return;
    e.preventDefault();
    const line = word ? lineAt(e.target, false) : null;
    const cell = e.target instanceof Element ? (e.target.closest("td") ?? e.target) : e.currentTarget;
    findDefinition(text, { path, line: line?.[0] === "new" ? line[1] : null, col: word?.col ?? 0, panel }, e.clientX, e.clientY, cell);
  };

  const submit = async (body: string) => {
    if (!selection) return;
    const { side, start, end } = selection;
    await create({ path, side, start, end }, snippetOf(hunks, side, start, end), body);
    setSelection(null);
  };

  const expand: Expand = (e, dir, blockId, lines) => {
    const tr = e.currentTarget.closest("tr");
    const below = tr?.nextElementSibling ?? tr;
    const keep = dir === "up" ? (single ? below : tr) : dir === "down" ? below : (tr?.previousElementSibling ?? tr);
    keepInPlace(keep, () => onExpand(dir === "up" || dir === "all" ? "above" : "below", blockId, lines));
  };

  const body: ReactNode[] = [];
  const sideContent = (side: Side, no: number | null): ReactNode[] => {
    const out: ReactNode[] = ((no !== null && threadsAt.get(`${side}:${no}`)) || []).map((t) => <ThreadView key={t.id} thread={t} />);
    if (no !== null && selection?.side === side && selection.end === no) {
      out.push(
        <NewThread
          key="form"
          placeholder="Leave a comment"
          lines={side === "new" ? unmark(snippetOf(hunks, side, selection.start, selection.end)) : undefined}
          onSubmit={submit}
          onCancel={() => setSelection(null)}
        />,
      );
    }
    return out;
  };

  hunks.forEach((h, hi) => {
    if (!single || h.hiddenAbove > 0) {
      body.push(
        <HunkRow
          key={`h${h.firstId}`}
          header={h.header}
          single={single}
          expanders={<HunkExpanders prev={hunks[hi - 1]} hunk={h} expand={expand} />}
        />,
      );
    }

    if (single) {
      for (const line of h.lines) {
        const no = line.newNo;
        if (no === null) continue;
        body.push(<SingleRow key={`n${no}`} line={line} tokens={tokensFor(line, null, newTokens)} selected={isSelected("new", no)} />);
        const content = sideContent("new", no);
        if (content.length) {
          body.push(
            <tr key={`t${no}`} className="thread-row">
              <td colSpan={2} className="thread-cell">
                {content}
              </td>
            </tr>,
          );
        }
      }
      return;
    }

    rows[hi]!.forEach((row, ri) => {
      const oldNo = row.left?.oldNo ?? null;
      const newNo = row.right?.newNo ?? null;
      const key = row.left ? `o${oldNo}` : `n${newNo}`;
      body.push(
        <Row
          key={key}
          row={row}
          marks={marks[hi]![ri]!}
          oldTokens={oldTokens}
          newTokens={newTokens}
          oldSelected={isSelected("old", oldNo)}
          newSelected={isSelected("new", newNo)}
        />,
      );

      const left = sideContent("old", oldNo);
      const right = sideContent("new", newNo);
      if (left.length || right.length) body.push(<ThreadRow key={`t${key}`} left={left} right={right} />);
    });
  });

  if (last && last.hiddenBelow > 0) {
    body.push(
      <HunkRow key="end" single={single} expanders={<ExpandButton dir="down" onClick={(e) => expand(e, "down", last.lastId, EXPAND_STEP)} />} />,
    );
  }

  return (
    <table className={single ? "diff single" : "diff"} onMouseDown={press} onMouseOver={hover} onClick={lookUp}>
      <colgroup>
        <col className="col-num" />
        <col className={single ? undefined : "col-old"} />
        {!single && (
          <>
            <col className="col-num" />
            <col />
          </>
        )}
      </colgroup>
      <tbody>{body}</tbody>
    </table>
  );
});

type Expand = (e: MouseEvent<HTMLButtonElement>, dir: ExpandDir, blockId: string, lines: number) => void;

function HunkRow({ header, expanders, single = false }: { header?: string; expanders: ReactNode; single?: boolean }) {
  return (
    <tr className="hunk">
      <td className="num expander">{expanders}</td>
      <td className="hunk-text">{header}</td>
      {!single && (
        <>
          <td className="num expander">{expanders}</td>
          <td className="hunk-text" />
        </>
      )}
    </tr>
  );
}

const opensAll = (hunk: DisplayHunk) => hunk.joinsPrevious && hunk.hiddenAbove > 0 && hunk.hiddenAbove <= EXPAND_STEP;

export function twoExpanders(prev: DisplayHunk | undefined, hunk: DisplayHunk): boolean {
  return !opensAll(hunk) && (prev?.hiddenBelow ?? 0) > 0 && hunk.hiddenAbove > 0;
}

function HunkExpanders({ prev, hunk, expand }: { prev: DisplayHunk | undefined; hunk: DisplayHunk; expand: Expand }) {
  const up = hunk.hiddenAbove;
  if (opensAll(hunk)) return <ExpandButton dir="all" onClick={(e) => expand(e, "all", hunk.firstId, up)} />;
  return (
    <>
      {prev && prev.hiddenBelow > 0 && <ExpandButton dir="down" onClick={(e) => expand(e, "down", prev.lastId, EXPAND_STEP)} />}
      {up > 0 && <ExpandButton dir="up" onClick={(e) => expand(e, "up", hunk.firstId, EXPAND_STEP)} />}
    </>
  );
}

const EXPAND_LABEL: Record<ExpandDir, string> = { up: "Expand up", down: "Expand down", all: "Expand all" };

function ExpandButton({ dir, onClick }: { dir: ExpandDir; onClick: (e: MouseEvent<HTMLButtonElement>) => void }) {
  const label = EXPAND_LABEL[dir];
  return (
    <button className="expand-button" aria-label={label} title={label} onClick={onClick}>
      <ExpandIcon dir={dir} />
    </button>
  );
}

function ThreadRow({ left, right }: { left: ReactNode[]; right: ReactNode[] }) {
  return (
    <tr className="thread-row">
      <td colSpan={2} className={left.length ? "thread-cell" : "thread-cell empty"}>
        {left}
      </td>
      <td colSpan={2} className={right.length ? "thread-cell" : "thread-cell empty"}>
        {right}
      </td>
    </tr>
  );
}

function lineAt(target: EventTarget, numberOnly: boolean): [Side, number] | null {
  const td = target instanceof Element ? target.closest("td") : null;
  const num = td?.classList.contains("num") ? td : numberOnly ? null : td?.previousElementSibling;
  if (!(num instanceof HTMLElement)) return null;
  const side = num.dataset.side;
  const no = Number(num.dataset.n);
  return (side === "old" || side === "new") && no > 0 ? [side, no] : null;
}

interface RowProps {
  row: SplitRow;
  marks: [Marks, Marks] | null;
  oldTokens: TokenLines | null;
  newTokens: TokenLines | null;
  oldSelected: boolean;
  newSelected: boolean;
}

const Row = memo(function Row({ row, marks, oldTokens, newTokens, oldSelected, newSelected }: RowProps) {
  const { left, right } = row;
  return (
    <tr>
      <SplitCell line={left} tokens={left ? tokensFor(left, oldTokens, newTokens) : undefined} marks={marks?.[0] ?? null} side="old" selected={oldSelected} />
      <SplitCell line={right} tokens={right ? tokensFor(right, oldTokens, newTokens) : undefined} marks={marks?.[1] ?? null} side="new" selected={newSelected} />
    </tr>
  );
});

const SingleRow = memo(function SingleRow({ line, tokens, selected }: { line: DiffLine; tokens: Token[] | undefined; selected: boolean }) {
  return (
    <tr>
      <SplitCell line={line} tokens={tokens} marks={null} side="new" selected={selected} />
    </tr>
  );
});

function marksOf({ left, right }: SplitRow): [Marks, Marks] | null {
  return left?.kind === "del" && right?.kind === "add" ? intraline(stripCr(left.text), stripCr(right.text)) : null;
}

interface CellProps {
  line: DiffLine | null;
  tokens: Token[] | undefined;
  marks: Marks | null;
  side: Side;
  selected: boolean;
}

function SplitCell({ line, tokens, marks, side, selected }: CellProps) {
  if (!line) {
    return (
      <>
        <td className="num empty" />
        <td className="code empty" />
      </>
    );
  }

  const n = side === "old" ? line.oldNo : line.newNo;
  const mods = `${line.outside ? " outside" : ""}${selected ? " is-selected" : ""}`;
  return (
    <>
      <td
        className={`num ${line.kind}${mods}`}
        data-side={side}
        data-n={n ?? ""}
        title={n ? "Comment on this line. Drag or shift-click to select a range." : undefined}
      />
      <td className={`code ${line.kind}${mods}`} data-mark={MARK[line.kind]} title={line.outside ? "This change is not in this topic." : undefined}>
        <Code line={line} tokens={tokens} marks={marks?.length ? marks : null} />
      </td>
    </>
  );
}

function snippetOf(hunks: DisplayHunk[], side: Side, start: number, end: number): string {
  return hunks
    .flatMap((h) => h.lines)
    .filter((l) => {
      const no = side === "old" ? l.oldNo : l.newNo;
      return no !== null && no >= start && no <= end;
    })
    .map((l) => `${MARK[l.kind]}${l.text}`)
    .join("\n");
}

export function hasLine(hunks: DisplayHunk[], side: Side, no: number): boolean {
  return hunks.some((h) => h.lines.some((l) => (side === "old" ? l.oldNo : l.newNo) === no));
}

interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

export function toSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind === "context") {
      rows.push({ left: line, right: line });
      i++;
      continue;
    }

    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i]!.kind === "del") dels.push(lines[i++]!);
    while (i < lines.length && lines[i]!.kind === "add") adds.push(lines[i++]!);
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
      rows.push({ left: dels[k] ?? null, right: adds[k] ?? null });
    }
  }
  return rows;
}

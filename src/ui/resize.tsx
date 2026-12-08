import type { PointerEvent } from "react";
import { readStorage, writeStorage } from "./storage";

const MAIN_MIN = 360;

type Live = [selector: string, property: string, value: (width: number) => string];

interface Edge {
  cssVar: string;
  key: string;
  from: "left" | "right";
  min: number;
  live: Live[];
}

const px = (width: number) => `${width}px`;
const panel = (width: number) => `min(${width}px, 100vw)`;

export const EDGES = {
  sidebar: {
    cssVar: "--sidebar-w",
    key: "diff-review:sidebar-w",
    from: "left",
    min: 180,
    live: [
      [".layout", "grid-template-columns", (w) => `${w}px minmax(0, 1fr)`],
      [".resize-handle.left", "left", (w) => `${w - 4}px`],
    ],
  },
  code: {
    cssVar: "--code-panel-w",
    key: "diff-review:code-panel-w",
    from: "right",
    min: 320,
    live: [
      [".code-panel", "width", panel],
      [".layout.with-code .files", "margin-right", px],
    ],
  },
  conversations: {
    cssVar: "--conversations-w",
    key: "diff-review:conversations-w",
    from: "right",
    min: 280,
    live: [
      [".conversations", "width", panel],
      [".layout.with-conversations .files", "margin-right", px],
    ],
  },
} satisfies Record<string, Edge>;

const SPLIT_KEY = "diff-review:split";
const NUM_W = 52;
const CODE_MIN = 240;

const root = document.documentElement;
for (const edge of Object.values(EDGES)) {
  const width = readStorage<number | null>(edge.key, null);
  if (typeof width === "number") root.style.setProperty(edge.cssVar, `${width}px`);
}
const savedSplit = readStorage<number | null>(SPLIT_KEY, null);
if (typeof savedSplit === "number") root.style.setProperty("--split", `${savedSplit}%`);

export function ResizeHandle({ edge, label }: { edge: Edge; label: string }) {
  const start = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const main = document.querySelector(".files")?.getBoundingClientRect();
    const max = !main ? Infinity : edge.from === "left" ? main.right - MAIN_MIN : root.clientWidth - main.left - MAIN_MIN;
    const targets = edge.live.flatMap(([selector, property, value]) => {
      const el = document.querySelector<HTMLElement>(selector);
      return el && getComputedStyle(el).getPropertyValue(property) !== "0px" ? [{ el, property, value }] : [];
    });
    let width: number | null = null;
    let frame = 0;
    const move = (ev: globalThis.PointerEvent) => {
      const at = edge.from === "left" ? ev.clientX : root.clientWidth - ev.clientX;
      width = Math.round(Math.max(edge.min, Math.min(at, max)));
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        for (const t of targets) t.el.style.setProperty(t.property, t.value(width!));
      });
    };
    const end = () => {
      cancelAnimationFrame(frame);
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      document.body.classList.remove("is-resizing");
      if (width !== null) {
        root.style.setProperty(edge.cssVar, `${width}px`);
        writeStorage(edge.key, width);
      }
      for (const t of targets) t.el.style.removeProperty(t.property);
    };
    handle.setPointerCapture(e.pointerId);
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
    document.body.classList.add("is-resizing");
  };

  const reset = () => {
    root.style.removeProperty(edge.cssVar);
    writeStorage(edge.key, null);
  };

  return (
    <div
      className={`resize-handle ${edge.from}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      title="Drag to resize. Double-click to reset."
      onPointerDown={start}
      onDoubleClick={reset}
    />
  );
}

export function SplitHandle() {
  const start = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const table = e.currentTarget.parentElement?.querySelector("table")?.getBoundingClientRect();
    const max = table ? table.width - 2 * NUM_W - CODE_MIN : 0;
    if (!table || max < CODE_MIN) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const cols = [...document.querySelectorAll<HTMLElement>(".col-old")];
    const handles = [...document.querySelectorAll<HTMLElement>(".resize-handle.split")];
    let split: number | null = null;
    let frame = 0;
    const move = (ev: globalThis.PointerEvent) => {
      const old = Math.max(CODE_MIN, Math.min(ev.clientX - table.left - NUM_W, max));
      split = Math.round((old / table.width) * 1000) / 10;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        for (const col of cols) col.style.width = `${split}%`;
        for (const h of handles) h.style.left = `calc(${split}% + ${NUM_W - 4}px)`;
      });
    };
    const end = () => {
      cancelAnimationFrame(frame);
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      document.body.classList.remove("is-resizing");
      if (split !== null) {
        root.style.setProperty("--split", `${split}%`);
        writeStorage(SPLIT_KEY, split);
      }
      for (const col of cols) col.style.removeProperty("width");
      for (const h of handles) h.style.removeProperty("left");
    };
    handle.setPointerCapture(e.pointerId);
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
    document.body.classList.add("is-resizing");
  };

  const reset = () => {
    root.style.removeProperty("--split");
    writeStorage(SPLIT_KEY, null);
  };

  return (
    <div
      className="resize-handle split"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the old and new sides"
      title="Drag to resize. Double-click to reset."
      onPointerDown={start}
      onDoubleClick={reset}
    />
  );
}

import { memo, useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { ansiReader, append, type Block } from "./ansi";
import * as api from "./api";
import { Inspect } from "./Inspect";
import { IconButton } from "./ui";

const MAX_CHARS = 400_000;

/** Keeps the last MAX_CHARS, cutting at a line start when there is one in range. */
export function clip(text: string) {
  if (text.length <= MAX_CHARS) return text;
  const lineStart = text.indexOf("\n", text.length - MAX_CHARS);
  // A single line longer than the limit has no newline to cut at; cut hard instead.
  return text.slice(lineStart === -1 ? text.length - MAX_CHARS : lineStart + 1);
}

/** Drawn again only when the block itself changes, which only the last one does. */
const LogBlock = memo(function LogBlock({ block }: { block: Block }) {
  return (
    <div>
      {block.runs.map((run, i) => (run.style ? <span key={i} style={run.style}>{run.text}</span> : run.text))}
    </div>
  );
});

/** The text a search is run on: lower case, unless that would move the places of its letters. */
function searchable(text: string) {
  const lower = text.toLowerCase();
  return lower.length === text.length ? lower : text;
}

/** How often `query` is in `text`, both as `searchable` gives them. */
function countIn(text: string, query: string) {
  let n = 0;
  for (let hit = text.indexOf(query); hit !== -1; hit = text.indexOf(query, hit + query.length)) n++;
  return n;
}

/**
 * Where `query` is in an element's text, as ranges to mark. A match may run
 * across runs of different colours, so the text is searched as a whole and
 * the places are then looked up among its text nodes.
 */
function rangesIn(el: Element, query: string): StaticRange[] {
  const text = searchable(el.textContent ?? "");
  const out: StaticRange[] = [];
  const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node = nodes.nextNode() as Text | null;
  let nodeAt = 0;
  for (let hit = text.indexOf(query); hit !== -1 && node; hit = text.indexOf(query, hit + query.length)) {
    while (node && nodeAt + node.length <= hit) {
      nodeAt += node.length;
      node = nodes.nextNode() as Text | null;
    }
    if (!node) break;
    const startContainer = node;
    const startOffset = hit - nodeAt;
    const end = hit + query.length;
    while (node && nodeAt + node.length < end) {
      nodeAt += node.length;
      node = nodes.nextNode() as Text | null;
    }
    if (!node) break;
    out.push(new StaticRange({ startContainer, startOffset, endContainer: node, endOffset: end - nodeAt }));
  }
  return out;
}

/** The marks are drawn by the browser over the text (styles.css), so searching changes no element. */
const MARK = "pier-find";
const MARK_CURRENT = "pier-find-current";
const canMark = typeof CSS !== "undefined" && "highlights" in CSS;

/** What a search knows of one block: how much text it had when it was looked at, and the matches in it. */
interface Searched {
  chars: number;
  count: number;
  /** Only while the block is on screen or next to it. */
  ranges?: StaticRange[];
}
export type LogsDock = "bottom" | "right";
/** Where the log pane sits and how big it is in each position (px). Remembered between runs. */
export interface LogsLayout {
  dock: LogsDock;
  bottom: number;
  right: number;
}
export const DEFAULT_LOGS_LAYOUT: LogsLayout = { dock: "bottom", bottom: 300, right: 460 };

export function Logs(props: {
  /** The distro the container lives in. */
  distro: string;
  id: string;
  title: string;
  layout: LogsLayout;
  onLayout: (layout: LogsLayout) => void;
  onClose: () => void;
  /** The search box, while there is one: Ctrl+F goes to it. */
  findBox: RefObject<HTMLInputElement | null>;
}) {
  const { distro, id, title, layout, onLayout, onClose, findBox } = props;
  const { dock } = layout;
  const root = useRef<HTMLDivElement>(null);

  // Dragging the edge resizes the pane; the CSS min/max keep the list usable.
  // While dragging, the size is written straight to the element: going through
  // React state on every mouse move re-rendered the whole container list and
  // made the drag stutter. The final size is committed (and saved) on release.
  const dragged = useRef<number | null>(null);
  const resize = (e: PointerEvent<HTMLDivElement>) => {
    const el = root.current;
    const area = el?.parentElement?.getBoundingClientRect();
    if (!el || !area || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const size = dock === "bottom" ? area.bottom - e.clientY : area.right - e.clientX;
    const max = dock === "bottom" ? area.height - 120 : area.width - 320;
    dragged.current = Math.round(Math.max(dock === "bottom" ? 120 : 280, Math.min(size, max)));
    el.style[dock === "bottom" ? "height" : "width"] = dragged.current + "px";
  };
  const commitResize = () => {
    if (dragged.current !== null) onLayout({ ...layout, [dock]: dragged.current });
    dragged.current = null;
  };
  // What the pane shows. The log stream is only held while its tab is.
  const [tab, setTab] = useState<"logs" | "inspect">("logs");
  // The log, in blocks of lines made of runs in one colour each (see ansi.ts).
  const [blocks, setBlocks] = useState<Block[]>([]);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  // The engine ends a log stream when the container stops, so follow again each time it starts.
  const [run, setRun] = useState(0);
  useEffect(
    () => api.onDockerEvent((e) => e.type === "container" && e.action === "start" && e.id === id && setRun((n) => n + 1)),
    [id],
  );

  // No stream is held while the window is minimised; it is followed again on return.
  const [visible, setVisible] = useState(document.visibilityState === "visible");
  useEffect(() => api.onVisibility(setVisible), []);

  useEffect(() => {
    if (!visible || tab !== "logs") return;
    let stop: (() => void) | undefined;
    let cancelled = false;
    // Chunks are collected and painted at most once per frame, so a chatty
    // container cannot make the pane re-render for every chunk.
    let incoming = "";
    let frame = 0;
    // Batches received but not yet confirmed. Each is confirmed when it has
    // been painted, which is what lets the backend send the next one.
    let confirm: (() => void)[] = [];
    const read = ansiReader();
    const paint = () => {
      frame = 0;
      const add = read(incoming);
      incoming = "";
      setBlocks((blocks) => append(blocks, add, MAX_CHARS));
      const painted = confirm;
      confirm = [];
      painted.forEach((done) => done());
    };
    setBlocks([]);
    setError(null);
    api
      .followLogs(distro, id, (chunk, done) => {
        if (cancelled) return;
        confirm.push(done);
        incoming = clip(incoming + chunk);
        frame ||= requestAnimationFrame(paint);
      })
      .then((s) => (cancelled ? s() : (stop = s)))
      .catch((e) => !cancelled && setError(api.errorText(e)));
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      stop?.();
    };
  }, [distro, id, run, visible, tab]);

  // Follow new output unless the user has scrolled up to read something.
  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [blocks]);

  // Searching the log. Matches are counted in all of it and marked where it
  // is on screen. One of them is the current one, which Enter moves towards
  // older output and Shift+Enter towards newer; while the view follows the
  // end of the log, it is always the newest.
  //
  // Marked only near the screen, because the browser looks at every mark
  // again whenever the text changes: with all 6,000 matches of a full log
  // marked, a frame took 72 ms while output arrived.
  //
  // This comes after the effect above on purpose: with new output, the view
  // is first moved to the end and only then asked what is in it.
  const [find, setFind] = useState("");
  const [found, setFound] = useState({ count: 0, at: -1 });
  const search = useRef({ query: "", blocks: new Map<number, Searched>() });
  /** The current match: the block it is in (by its place in the log) and which one in that block. */
  const current = useRef<{ block: number; i: number } | null>(null);
  const marks = useRef<Highlight | null>(null);
  const shown = useRef(blocks);
  shown.current = blocks;

  /** Marks the matches in the blocks that can be seen, and takes the marks off the others. */
  const mark = () => {
    const el = box.current;
    if (!canMark || !el) return;
    const { query, blocks: known } = search.current;
    const set = (marks.current ??= new Highlight());
    const view = el.getBoundingClientRect();
    let one: StaticRange | undefined;
    shown.current.forEach((block, i) => {
      const entry = known.get(block.at);
      const drawn = el.children[i];
      if (!entry || !drawn) return;
      const at = drawn.getBoundingClientRect();
      const near = entry.count > 0 && at.bottom > view.top - view.height && at.top < view.bottom + view.height;
      if (entry.ranges && (!near || entry.ranges[0]?.startContainer.isConnected === false)) {
        entry.ranges.forEach((range) => set.delete(range));
        entry.ranges = undefined;
      }
      if (near && !entry.ranges) {
        entry.ranges = rangesIn(drawn, query);
        entry.ranges.forEach((range) => set.add(range));
      }
      if (current.current?.block === block.at) one = entry.ranges?.[current.current.i];
    });
    if (set.size > 0) CSS.highlights.set(MARK, set);
    else CSS.highlights.delete(MARK);
    if (one) CSS.highlights.set(MARK_CURRENT, new Highlight(one));
    else CSS.highlights.delete(MARK_CURRENT);
  };

  /** Brings the current match into view, if it is not. */
  const reveal = () => {
    const el = box.current;
    const now = current.current;
    const drawn = el?.children[shown.current.findIndex((block) => block.at === now?.block)];
    const range = drawn && now && rangesIn(drawn, search.current.query)[now.i];
    if (!el || !range) return;
    const live = new Range();
    live.setStart(range.startContainer, range.startOffset);
    live.setEnd(range.endContainer, range.endOffset);
    const at = live.getBoundingClientRect();
    const view = el.getBoundingClientRect();
    if (at.top < view.top || at.bottom > view.bottom) el.scrollTop += at.top - view.top - el.clientHeight / 2;
  };

  /** Where the current match is among all of them, counted from the oldest. */
  const place = () => {
    let before = 0;
    for (const block of shown.current) {
      if (block.at === current.current?.block) return before + current.current.i;
      before += search.current.blocks.get(block.at)?.count ?? 0;
    }
    return -1;
  };

  useEffect(() => {
    if (!canMark) return;
    const el = box.current;
    const query = searchable(find);
    const typed = search.current.query !== query;
    const before = typed ? new Map<number, Searched>() : search.current.blocks;
    if (typed) {
      marks.current?.clear();
      current.current = null;
    }
    const now = new Map<number, Searched>();
    let count = 0;
    let newest: { block: number; i: number } | null = null;
    if (el && query && tab === "logs" && !error) {
      blocks.forEach((block, i) => {
        const drawn = el.children[i];
        if (!drawn) return;
        let entry = before.get(block.at);
        if (!entry || entry.chars !== block.chars) {
          entry?.ranges?.forEach((range) => marks.current?.delete(range));
          entry = { chars: block.chars, count: countIn(searchable(drawn.textContent ?? ""), query) };
        }
        now.set(block.at, entry);
        count += entry.count;
        if (entry.count > 0) newest = { block: block.at, i: entry.count - 1 };
      });
    }
    // Blocks that have left the log, or all of them when there is nothing to search.
    for (const [at, entry] of before) if (now.get(at) !== entry) entry.ranges?.forEach((range) => marks.current?.delete(range));
    search.current = { query, blocks: now };

    const was = current.current;
    const still = was && (now.get(was.block)?.count ?? 0) > was.i;
    if (!still || stick.current) current.current = newest;
    mark();
    if (typed && !stick.current) reveal();
    const at = place();
    setFound((was) => (was.count === count && was.at === at ? was : { count, at }));
  }, [find, blocks, tab, error]);

  useEffect(
    () => () => {
      if (!canMark) return;
      CSS.highlights.delete(MARK);
      CSS.highlights.delete(MARK_CURRENT);
    },
    [],
  );

  const step = (by: number) => {
    if (found.count === 0) return;
    // To the match `by` places on, going round at the ends.
    let at = (place() + by + found.count) % found.count;
    for (const block of blocks) {
      const count = search.current.blocks.get(block.at)?.count ?? 0;
      if (at < count) {
        current.current = { block: block.at, i: at };
        break;
      }
      at -= count;
    }
    // Going from match to match is reading: the view no longer follows the end.
    stick.current = false;
    reveal();
    mark();
    setFound({ count: found.count, at: place() });
  };

  // Scrolling brings other blocks near the screen: mark those, once a frame at most.
  const marking = useRef(0);
  const markSoon = () => {
    if (!find || marking.current) return;
    marking.current = requestAnimationFrame(() => {
      marking.current = 0;
      mark();
    });
  };
  useEffect(() => () => cancelAnimationFrame(marking.current), []);
  return (
    <div
      ref={root}
      className={"logs " + dock}
      style={dock === "bottom" ? { height: layout.bottom } : { width: layout.right }}
    >
      <div
        className="logs-resize"
        title="Drag to resize, double-click to reset"
        onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={resize}
        onLostPointerCapture={commitResize}
        onDoubleClick={() => onLayout({ ...layout, [dock]: DEFAULT_LOGS_LAYOUT[dock] })}
      />
      <header className="logs-head">
        <span className="logs-title">{title}</span>
        <span className="tabs" role="tablist">
          {(["logs", "inspect"] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
              {t === "logs" ? "Logs" : "Inspect"}
            </button>
          ))}
        </span>
        <span className="spacer" />
        {tab === "logs" && canMark && (
          <span className="logs-find">
            <input
              ref={findBox}
              placeholder="Find in logs"
              title="Ctrl+F. Enter for the match before, Shift+Enter for the one after."
              aria-label="Find in logs"
              spellCheck={false}
              value={find}
              onChange={(e) => setFind(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") step(e.shiftKey ? 1 : -1);
                else if (e.key === "Escape") {
                  // First the search goes, then the box is left; the pane stays.
                  e.stopPropagation();
                  if (find) setFind("");
                  else box.current?.focus();
                }
              }}
            />
            <span className="logs-found" aria-live="polite">
              {!find ? "" : found.count === 0 ? "No match" : `${found.at + 1}/${found.count}`}
            </span>
          </span>
        )}
        {tab === "logs" && (
          <button className="btn small" onClick={() => setBlocks([])}>
            Clear
          </button>
        )}
        <IconButton
          icon={dock === "bottom" ? "dock-right" : "dock-bottom"}
          label={dock === "bottom" ? "Move to the side" : "Move to the bottom"}
          onClick={() => onLayout({ ...layout, dock: dock === "bottom" ? "right" : "bottom" })}
        />
        <IconButton icon="close" label="Close panel" onClick={onClose} />
      </header>
      {tab === "inspect" && <Inspect distro={distro} id={id} />}
      <pre
        ref={box}
        hidden={tab !== "logs"}
        className="logs-body"
        tabIndex={-1}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          markSoon();
        }}
      >
        {error ??
          (blocks.length === 0 ? "No output yet." : blocks.map((block) => <LogBlock key={block.at} block={block} />))}
      </pre>
    </div>
  );
}

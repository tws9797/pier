import { useI18n } from "./i18n";
import { displayError } from "./locale";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type RefObject } from "react";
import { ansiReader, append, type Block } from "./ansi";
import { logMatcher, rangesFor, searchable } from "./logSearch";
import * as api from "./api";
import { Inspect } from "./Inspect";
import type { Panel } from "./containerView";
import { Icon, IconButton } from "./ui";
import { downloadLog, logText } from "./logExport";
import { DEFAULT_LOGS_LAYOUT, panelBounds, resizeByKey, tabByKey, type LogsLayout } from "./panelLayout";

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

/** The marks are drawn by the browser over the text (styles.css), so searching changes no element. */
const MARK = "pier-find";
const MARK_CURRENT = "pier-find-current";
const canMark = typeof CSS !== "undefined" && "highlights" in CSS;

/** What a search knows of one block: how much text it had when it was looked at, and the matches in it. */
interface Searched {
  block: Block;
  prefixIn: number;
  prefix: number;
  hits: number[];
  /** Only while the block is on screen or next to it. */
  ranges?: StaticRange[];
}

export function Logs(props: {
  /** The distro the container lives in. */
  distro: string;
  id: string;
  panel: Panel;
  onPanel: (panel: Panel) => void;
  state: string;
  title: string;
  layout: LogsLayout;
  onLayout: (layout: LogsLayout) => void;
  onClose: () => void;
  /** The search box, while there is one: Ctrl+F goes to it. */
  findBox: RefObject<HTMLInputElement | null>;
}) {
  const { t, zh } = useI18n();
  const { distro, id, title, layout, onLayout, onClose, findBox } = props;
  const root = useRef<HTMLDivElement>(null);
  const [area, setArea] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const parent = root.current!.parentElement!;
    const update = () => setArea({ width: parent.clientWidth, height: parent.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);
  const bounds = panelBounds(layout, area.width, area.height);
  const { dock, size, min, max, canDockRight } = bounds;

  // Keep the same limits for pointer and keyboard interaction.
  // While dragging, the size is written straight to the element: going through
  // React state on every mouse move re-rendered the whole container list and
  // made the drag stutter. The final size is committed (and saved) on release.
  const dragged = useRef<number | null>(null);
  const resize = (e: PointerEvent<HTMLDivElement>) => {
    const el = root.current;
    const area = el?.parentElement?.getBoundingClientRect();
    if (!el || !area || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const size = dock === "bottom" ? area.bottom - e.clientY : area.right - e.clientX;
    dragged.current = bounds.clamp(size);
    el.style[dock === "bottom" ? "height" : "width"] = dragged.current + "px";
  };
  const commitResize = () => {
    if (dragged.current !== null) onLayout({ ...layout, [dock]: dragged.current });
    dragged.current = null;
  };
  // What the pane shows. The log stream is only held while its tab is.
  const { tab, find } = props.panel;
  const setTab = (tab: Panel["tab"]) => props.onPanel({ ...props.panel, tab });
  const setFind = (find: string) => props.onPanel({ ...props.panel, find });
  // The log, in blocks of lines made of runs in one colour each (see ansi.ts).
  const [blocks, setBlocks] = useState<Block[]>([]);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  const [copied, setCopied] = useState(false);
  const [exportError, setExportError] = useState("");
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copyLog = async () => {
    const selection = window.getSelection();
    const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    const selected = range && box.current?.contains(range.commonAncestorContainer)
      ? range.cloneContents().textContent ?? undefined : undefined;
    setExportError("");
    try {
      await navigator.clipboard.writeText(logText(blocks, selected));
      setCopied(true);
    } catch {
      setExportError(t("Could not copy logs. Select the text and press Ctrl+C."));
    }
  };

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
      }, (message) => { if (!cancelled) setError(message); })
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
  const [found, setFound] = useState({ count: 0, at: -1 });
  const query = searchable(find);
  const match = useMemo(() => logMatcher(query), [query]);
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
      if (!entry.hits.length) return;
      const at = drawn.getBoundingClientRect();
      // A spanning match can begin on screen even when its final block is below it.
      const firstHit = entry.hits[0];
      const start = firstHit < block.at
        ? el.children[shown.current.findIndex((b) => b.at + b.chars > firstHit)].getBoundingClientRect()
        : at;
      const near = at.bottom > view.top - view.height && start.top < view.bottom + view.height;
      if (entry.ranges && (!near || entry.ranges[0]?.startContainer.isConnected === false)) {
        entry.ranges.forEach((range) => set.delete(range));
        entry.ranges = undefined;
      }
      if (near && !entry.ranges) {
        entry.ranges = rangesFor(el, shown.current, entry.hits, query.length);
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
    if (!el || !now) return;
    const hit = search.current.blocks.get(now.block)?.hits[now.i];
    if (hit === undefined) return;
    const [range] = rangesFor(el, shown.current, [hit], search.current.query.length);
    if (!range) return;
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
      before += search.current.blocks.get(block.at)?.hits.length ?? 0;
    }
    return -1;
  };

  useEffect(() => {
    if (!canMark) return;
    const el = box.current;
    const typed = search.current.query !== query;
    const before = typed ? new Map<number, Searched>() : search.current.blocks;
    if (typed) {
      marks.current?.clear();
      current.current = null;
    }
    const now = new Map<number, Searched>();
    let count = 0;
    let newest: { block: number; i: number } | null = null;
    if (el && query && tab === "logs") {
      let prefix = 0;
      for (const block of blocks) {
        let entry = before.get(block.at);
        if (entry?.block !== block || entry.prefixIn !== prefix) {
          entry = { block, prefixIn: prefix, ...match(block, prefix) };
        }
        now.set(block.at, entry);
        prefix = entry.prefix;
        count += entry.hits.length;
        if (entry.hits.length) newest = { block: block.at, i: entry.hits.length - 1 };
      }
    }
    // Blocks that have left the log, or all of them when there is nothing to search.
    for (const [at, entry] of before) if (now.get(at) !== entry) entry.ranges?.forEach((range) => marks.current?.delete(range));
    search.current = { query, blocks: now };

    const was = current.current;
    if (was && !stick.current) {
      // Eviction can remove a spanning match ahead of the selection in the same block.
      const hit = before.get(was.block)?.hits[was.i];
      const entry = now.get(was.block);
      if (entry !== before.get(was.block)) {
        const i = hit === undefined ? -1 : entry?.hits.indexOf(hit) ?? -1;
        current.current = i < 0 ? newest : { block: was.block, i };
      }
    } else current.current = newest;
    mark();
    if (typed && !stick.current) reveal();
    const at = place();
    setFound((was) => (was.count === count && was.at === at ? was : { count, at }));
  }, [query, match, blocks, tab, error]);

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
      const count = search.current.blocks.get(block.at)?.hits.length ?? 0;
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
      ref={root} id="details" role="region" aria-label={title}
      className={"logs " + dock}
      style={dock === "bottom" ? { height: size } : { width: size }}
    >
      <div
        className="logs-resize" tabIndex={0} role="separator"
        aria-label={t("Resize details panel")}
        aria-controls="details-panel"
        aria-orientation={dock === "bottom" ? "horizontal" : "vertical"}
        aria-valuemin={min} aria-valuemax={max} aria-valuenow={size}
        aria-valuetext={zh ? `${size} 像素` : `${size} pixels`}
        onKeyDown={(e) => {
          const next = resizeByKey(e.key, bounds);
          if (next === null) return;
          e.preventDefault();
          onLayout({ ...layout, [dock]: next });
        }}
        title={`${t("Drag to resize, double-click to reset")} · ${t("Use the arrow keys to resize or Enter to reset.")}`}
        onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={resize}
        onLostPointerCapture={commitResize}
        onDoubleClick={() => onLayout({ ...layout, [dock]: DEFAULT_LOGS_LAYOUT[dock] })}
      />
      <header className="logs-head">
        <span className="logs-title" title={title}>{title}</span>
        <span className="tabs" role="tablist" aria-label={t("Container details")}>
          {(["logs", "inspect"] as const).map((tabId) => (
            <button key={tabId} id={`tab-${tabId}`} role="tab" aria-controls="details-panel"
              tabIndex={tab === tabId ? 0 : -1} aria-selected={tab === tabId}
              className={tab === tabId ? "active" : ""} onClick={() => setTab(tabId)}
              onKeyDown={(e) => {
                const next = tabByKey(e.key, tabId);
                if (!next) return;
                e.preventDefault();
                setTab(next);
                document.getElementById(`tab-${next}`)?.focus();
              }}>
              {tabId === "logs" ? t("Logs") : t("Inspect")}
            </button>
          ))}
        </span>
        <span className="spacer" />
        {tab === "logs" && <div className="log-tools">
          {canMark && (
            <span className="logs-find">
              <input
                ref={findBox}
                placeholder={t("Find in logs")}
                title={t("Ctrl+F. Enter for the match before, Shift+Enter for the one after.")}
                aria-label={t("Find in logs")}
                spellCheck={false}
                value={find}
                onChange={(e) => setFind(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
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
                {!find ? "" : found.count === 0 ? t("No match") : `${found.at + 1}/${found.count}`}
              </span>
            </span>
          )}
          <span className="log-actions">
            <button className="icon-btn" disabled={!blocks.length}
              title={t("Copy selection or all loaded logs")} aria-label={copied ? t("Copied") : t("Copy logs")}
              onMouseDown={(event) => event.preventDefault()} onClick={copyLog}>
              <Icon name={copied ? "done" : "copy"} />
            </button>
            <IconButton icon="save" label={t("Save loaded logs")} disabled={!blocks.length} onClick={() => {
              setExportError("");
              try { downloadLog(title, logText(blocks)); }
              catch (e) { setExportError(api.errorText(e)); }
            }} />
            <button className="btn small" onClick={() => { setBlocks([]); setExportError(""); setCopied(false); }}>
              {t("Clear")}
            </button>
          </span>
        </div>}
        {canDockRight && <IconButton
          icon={dock === "bottom" ? "dock-right" : "dock-bottom"}
          label={dock === "bottom" ? t("Move to the side") : t("Move to the bottom")}
          onClick={() => onLayout({ ...layout, dock: dock === "bottom" ? "right" : "bottom" })}
        />}
        <IconButton icon="close" label={t("Close panel")} onClick={onClose} />
      </header>
      <div className="details-panel" id="details-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {tab === "inspect" && <Inspect distro={distro} id={id} state={props.state} />}
        {tab === "logs" && exportError && (
          <div className="read-error" role="alert">
            <span>{exportError}</span>
            <button className="btn small" onClick={() => setExportError("")}>{t("Dismiss")}</button>
          </div>
        )}
        {tab === "logs" && error && (
          <div className="read-error" role="alert">
            <span>{displayError(error, zh)}</span>
            <button className="btn small" onClick={() => setRun((n) => n + 1)}>{t("Retry logs")}</button>
          </div>
        )}
        <pre
          ref={box}
          hidden={tab !== "logs"}
          className="logs-body"
          tabIndex={0} aria-label={t("Logs")} role="region"
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            markSoon();
          }}
        >
          {blocks.length === 0 ? (error ? null : t("No output yet.")) : blocks.map((block) => <LogBlock key={block.at} block={block} />)}
        </pre>
      </div>
    </div>
  );
}

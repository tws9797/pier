// Colours in container logs: the SGR escape codes ("\x1b[31m") a program
// writes for a terminal, turned into styled runs of text. Every other
// escape sequence (cursor moves, clearing) is dropped.

import type { CSSProperties } from "react";

/** A stretch of text in one look. `key` is equal for equal looks. */
export interface Run {
  text: string;
  key: string;
  style?: CSSProperties;
}

interface State {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
}

// Includes ESC and the opening bracket. Longer control sequences are skipped.
const MAX_CSI_CHARS = 256;

/** The 16 named colours come from styles.css, which has them for light and dark. */
const named = (n: number) => `var(--ansi-${n})`;

function indexed(n: number): string | undefined {
  if (!(n >= 0 && n <= 255)) return undefined;
  if (n < 16) return named(n);
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const level = (i: number) => (i === 0 ? 0 : 55 + i * 40);
  n -= 16;
  return `rgb(${level(Math.floor(n / 36))},${level(Math.floor(n / 6) % 6)},${level(n % 6)})`;
}

function apply(s: State, codes: number[]): State {
  s = { ...s };
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i];
    if (c === 0) s = {};
    else if (c === 1) s.bold = true;
    else if (c === 2) s.dim = true;
    else if (c === 3) s.italic = true;
    else if (c === 4) s.underline = true;
    else if (c === 7) s.inverse = true;
    else if (c === 22) s.bold = s.dim = false;
    else if (c === 23) s.italic = false;
    else if (c === 24) s.underline = false;
    else if (c === 27) s.inverse = false;
    else if (c >= 30 && c <= 37) s.fg = named(c - 30);
    else if (c >= 40 && c <= 47) s.bg = named(c - 40);
    else if (c >= 90 && c <= 97) s.fg = named(c - 82);
    else if (c >= 100 && c <= 107) s.bg = named(c - 92);
    else if (c === 39) s.fg = undefined;
    else if (c === 49) s.bg = undefined;
    else if (c === 38 || c === 48) {
      // 38;5;n is one of 256 colours, 38;2;r;g;b any colour.
      let colour: string | undefined;
      if (codes[i + 1] === 5) {
        colour = indexed(codes[i + 2]);
        i += 2;
      } else if (codes[i + 1] === 2) {
        const [r, g, b] = codes.slice(i + 2, i + 5);
        if ([r, g, b].every((v) => v >= 0 && v <= 255)) colour = `rgb(${r},${g},${b})`;
        i += 4;
      } else break;
      if (c === 38) s.fg = colour;
      else s.bg = colour;
    }
  }
  return s;
}

function look(s: State): Pick<Run, "key" | "style"> {
  let { fg, bg } = s;
  if (s.inverse) [fg, bg] = [bg ?? "var(--bg-side)", fg ?? "var(--text)"];
  // On a background of its own, white and black are meant literally, not as
  // the greys that stand in for them on the pane.
  if (bg && fg) fg = { [named(7)]: "#fff", [named(15)]: "#fff", [named(0)]: "#000" }[fg] ?? fg;
  const style: CSSProperties = {};
  if (fg) style.color = fg;
  if (bg) style.backgroundColor = bg;
  if (s.bold) style.fontWeight = 600;
  if (s.dim) style.opacity = 0.6;
  if (s.italic) style.fontStyle = "italic";
  if (s.underline) style.textDecoration = "underline";
  const key = JSON.stringify(style);
  return key === "{}" ? { key: "" } : { key, style };
}

/**
 * Reads a log as it arrives, chunk by chunk, and gives each chunk back as
 * runs. The colour in force carries over from one chunk to the next, and so
 * does a sequence that a chunk ends in the middle of.
 */
export function ansiReader() {
  let state: State = {};
  let held = "";
  let discarding = false;
  return (chunk: string): Run[] => {
    const runs: Run[] = [];
    const say = (part: string) => part && runs.push({ text: part, ...look(state) });
    let i = 0;
    while (i < chunk.length) {
      if (!held && !discarding) {
        const esc = chunk.indexOf("\x1b", i);
        if (esc === -1) {
          say(chunk.slice(i));
          break;
        }
        say(chunk.slice(i, esc));
        held = "\x1b";
        i = esc + 1;
        continue;
      }
      const code = chunk.charCodeAt(i);
      if (held === "\x1b") {
        if (chunk[i] === "[") {
          held = "\x1b[";
          i++;
        } else {
          say(held);
          held = "";
        }
        continue;
      }
      if (code >= 0x20 && code <= 0x3f) {
        if (!discarding) {
          if (held.length < MAX_CSI_CHARS) held += String.fromCharCode(code);
          else {
            held = "";
            discarding = true;
          }
        }
        i++;
        continue;
      }
      if (code >= 0x40 && code <= 0x7e) {
        if (!discarding && chunk[i] === "m" && /^\x1b\[[0-9;]*$/.test(held)) {
          state = apply(state, held.slice(2).split(";").map(Number));
        }
        i++;
      } else {
        // A newline or another ESC interrupts the sequence. Reprocess it as text.
        say(held);
      }
      held = "";
      discarding = false;
    }
    return runs;
  };
}

/**
 * A stretch of whole lines. The log is kept and drawn as blocks, so that new
 * output redraws the last block and leaves the thousands of coloured runs
 * before it alone: drawn as one list, a full log took 60 ms a frame.
 */
export interface Block {
  /** How many characters of the log came before it. Never the same twice. */
  at: number;
  runs: Run[];
  chars: number;
  /** Nothing more is added to it. */
  full: boolean;
}

const BLOCK_CHARS = 8_000;
/** A line longer than this is cut, so that one endless line cannot grow without limit. */
const LONGEST_BLOCK = 4 * BLOCK_CHARS;

/**
 * `blocks` with `add` after them, keeping about the last `max` characters:
 * whole blocks are dropped from the front. Runs in the same look are joined,
 * so a block of a log without colours is one run.
 */
export function append(blocks: Block[], add: Run[], max: number): Block[] {
  if (add.length === 0) return blocks;
  const out = blocks.slice();
  const last = out[out.length - 1];
  let open: Block =
    last && !last.full
      ? { ...out.pop()!, runs: last.runs.slice() }
      : { at: last ? last.at + last.chars : 0, runs: [], chars: 0, full: false };
  const put = (run: Run) => {
    const tail = open.runs[open.runs.length - 1];
    if (tail && tail.key === run.key) open.runs[open.runs.length - 1] = { ...tail, text: tail.text + run.text };
    else open.runs.push(run);
    open.chars += run.text.length;
  };
  for (let run of add) {
    while (open.chars + run.text.length >= BLOCK_CHARS) {
      // The block is big enough: it ends at the next line break.
      const lineEnd = run.text.indexOf("\n", Math.max(0, BLOCK_CHARS - open.chars));
      let end = lineEnd + 1;
      if (lineEnd === -1) {
        if (open.chars + run.text.length < LONGEST_BLOCK) break;
        end = LONGEST_BLOCK - open.chars;
      }
      put({ ...run, text: run.text.slice(0, end) });
      out.push({ ...open, full: true });
      open = { at: open.at + open.chars, runs: [], chars: 0, full: false };
      run = { ...run, text: run.text.slice(end) };
    }
    if (run.text) put(run);
  }
  if (open.chars > 0) out.push(open);
  let total = out.reduce((n, block) => n + block.chars, 0);
  while (out.length > 1 && total - out[0].chars >= max) total -= out.shift()!.chars;
  return out;
}

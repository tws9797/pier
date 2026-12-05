import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { ansiReader, append } from "../src/ansi.ts";
import { logMatcher, searchable } from "../src/logSearch.ts";

test("an unfinished CSI can outgrow the heap without retaining its payload", () => {
  // Measure while the reader is still waiting for the terminator, after GC.
  const reader = new URL("../src/ansi.ts", import.meta.url);
  const result = spawnSync(process.execPath, ["--expose-gc", "--max-old-space-size=24", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { ansiReader } from ${JSON.stringify(reader.href)};
    const read = ansiReader();
    read("\\x1b[31m\\x1b[");
    const digits = "1".repeat(65536);
    global.gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 1024; i++) assert.equal(read(digits).length, 0);
    global.gc();
    assert.ok(process.memoryUsage().heapUsed - before < 2 * 1024 * 1024);
    const [next] = read("mvisible");
    assert.equal(next.text, "visible");
    assert.equal(next.style.color, "var(--ansi-1)");
  `], { encoding: "utf8", timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test("normal split colours survive, and an interrupted oversized CSI lets the next colour through", () => {
  const read = ansiReader();
  for (const char of "\x1b[38;2;12;34;56m") assert.deepEqual(read(char), []);
  assert.equal(read("rgb")[0].style.color, "rgb(12,34,56)");
  assert.deepEqual(read("\x1b[" + "1".repeat(500)), []);
  const runs = read("\n\x1b[0mplain");
  assert.deepEqual(runs.map((r) => r.text), ["\n", "plain"]);
  assert.equal(runs[1].key, "");
});

function offsets(blocks, query) {
  const match = logMatcher(searchable(query));
  let prefix = 0;
  return blocks.flatMap((block) => {
    const result = match(block, prefix);
    prefix = result.prefix;
    return result.hits;
  });
}

test("ERROR is found across a forced block break, counted once and removed on eviction", () => {
  const read = ansiReader();
  const first = append([], read("x".repeat(31_998) + "ER"), 400_000);
  assert.deepEqual(offsets(first, "error"), []);
  const blocks = append(first, read("R\x1b[31mOR\x1b[0m error\n"), 400_000);
  assert.equal(blocks[0].chars, 32_000);
  assert.deepEqual(offsets(blocks, "error"), [31_998, 32_004]);
  assert.deepEqual(offsets(blocks.slice(1), "error"), [32_004]);
});

test("partial matches can fall back, span several blocks and meet without overlapping", () => {
  let at = 0;
  const blocks = ["a", "b", "a", "ba", "c", "ababac"].map((text) => {
    const block = { at, runs: [{ key: "", text }], chars: text.length, full: true };
    at += text.length;
    return block;
  });
  assert.deepEqual(offsets(blocks, "abac"), [2, 8]);
  assert.deepEqual(offsets(blocks, "aba"), [0, 6]);
});

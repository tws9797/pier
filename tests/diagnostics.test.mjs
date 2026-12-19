import assert from "node:assert/strict";
import test from "node:test";
import { exitSummary, needsAttention } from "../src/diagnostics.ts";

test("a missing exit is not presented as a confirmed panic or an exit code", () => {
  const missing = { outcome: "interrupted" };
  assert.equal(needsAttention(missing), true);
  assert.match(exitSummary(missing), /No exit record/);
  assert.doesNotMatch(exitSummary(missing), /panic|crash|code/i);
  const panic = { outcome: "panic", mainThread: false, source: "engine.rs:7:2" };
  assert.equal(needsAttention(panic), true);
  assert.match(exitSummary(panic), /worker thread at engine.rs:7:2/);
});

test("normal exits and update handoffs do not hide an earlier failure", () => {
  const history = [
    { outcome: "exit", code: 0 },
    { outcome: "update" },
    { outcome: "exit", code: null },
    { outcome: "exit", code: 3 },
  ];
  assert.equal(history.findIndex(needsAttention), 3);
  assert.match(exitSummary(history[3]), /code 3/);
});

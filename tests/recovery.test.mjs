import assert from "node:assert/strict";
import test from "node:test";
import { restoreView, selectContainer } from "../src/containerView.ts";
import * as demo from "../src/demo.ts";

test("reconnecting keeps the filter, tab and search only on the original container", () => {
  const saved = { query: "mysql", panel: { id: "original", tab: "inspect", find: "ready" } };
  const sessions = new Map([["Ubuntu", saved]]);
  const rows = [{ Id: "original" }];
  assert.deepEqual(restoreView(sessions.get("Ubuntu"), rows), saved);
  assert.deepEqual(restoreView(sessions.get("Debian"), rows), { query: "", panel: null });
  assert.deepEqual(restoreView(saved, [{ Id: "replacement" }]), { query: "mysql", panel: null });
  assert.deepEqual(selectContainer(saved, "replacement"), {
    query: "mysql", panel: { id: "replacement", tab: "logs", find: "" },
  });
  assert.deepEqual(selectContainer(saved, null), { query: "mysql", panel: null });
});

test("an update check stays optional and never approves a different version", async () => {
  const initial = await demo.status();
  assert.equal(initial.autoCheckUpdates, false);
  const checked = await demo.checkUpdate();
  assert.equal((await demo.status()).autoCheckUpdates, false);
  await assert.rejects(demo.installUpdate("unconfirmed"), /version changed/);
  assert.equal((await demo.status()).appVersion, initial.appVersion);
  await demo.setAutoCheckUpdates(true);
  await demo.setDistro("Debian");
  assert.equal((await demo.status()).autoCheckUpdates, true);
  const installed = await demo.installUpdate(checked.available);
  assert.equal(installed.current, checked.available);
  assert.equal(installed.available, null);
});

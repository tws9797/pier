import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

test("first launch offers an explicit choice without touching a Windows host", async t => {
  const server = await createServer({
    configFile: false, logLevel: "silent",
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(async () => {
    await server.close();
    delete globalThis.window;
  });
  globalThis.window = { location: { search: "?setup=empty" } };
  const { EngineSetup } = await server.ssrLoadModule("/src/EngineSetup.tsx");
  const { DisplayContext } = await server.ssrLoadModule("/src/i18n.tsx");
  const { english, chinese } = await server.ssrLoadModule("/src/messages.ts");
  const api = await server.ssrLoadModule("/src/api.ts");
  const first = await api.getStatus();
  const render = (status, zh = false) => renderToStaticMarkup(createElement(DisplayContext.Provider,
    { value: { zh, t: zh ? chinese : english } },
    createElement(EngineSetup, { status, failure: null, busy: false, refreshing: false })));

  for (const status of [null, first, { ...first, distros: ["Ubuntu"] }]) {
    assert.match(render(status), /Set up pier-engine/);
    assert.match(render(status, true), /一键配置 pier-engine/);
    assert.match(render(status), /Debian 13 slim.*systemd/);
    assert.match(render(status, true), /精简版 Debian 13.*systemd/);
    assert.match(render(status, true), /已有环境不会迁移/);
    assert.match(render(status), /Set up Windows CLI/);
    assert.match(render(status, true), /一键配置 Windows CLI/);
    assert.match(render(status, true), /保留当前默认环境/);
    assert.match(render(status), /Compose and Buildx/);
    assert.doesNotMatch(render(status), /Alpine Linux/);
    assert.match(render(status, true), /默认不随 Windows 启动/);
    assert.doesNotMatch(render(status), /type="checkbox"/);
  }
  const single = render({ ...first, distros: ["Ubuntu"] });
  assert.match(single, /Use this engine/);
  assert.match(single, /Ubuntu/);
  assert.doesNotMatch(render({ ...first, distro: "Ubuntu" }), /Set up pier-engine/);
  assert.doesNotMatch(render({ ...first, distro: "pier-engine" }), /Debian 13 slim/);
  assert.doesNotMatch(render({ ...first, missingDistro: "Debian" }), /Set up pier-engine/);
  assert.equal((await api.getStatus()).distro, null);
  assert.equal((await api.setupProgress()).running, false);
  assert.equal((await api.dockerContext()).cli, false);
  assert.equal((await api.setupWindowsCli()).current, "default");
  assert.equal((await api.setupWindowsCli()).active, false);
  assert.equal((await api.getStatus()).distro, null);
  await api.createEngine();
  const done = await api.getStatus();
  assert.equal(done.distro, "pier-engine");
  assert.equal(done.startOnLogin, false);
  assert.equal(done.engineRunning, true);
  assert.equal((await api.dockerContext()).current, "default");
  assert.equal((await api.setDockerContext(true)).active, true);
  assert.equal((await api.setupWindowsCli()).previous, "default");
  assert.equal((await api.setDockerContext(false)).current, "default");
  assert.equal((await api.getStatus()).startOnLogin, false);
  assert.equal((await api.setupProgress()).phase, "ready");
});

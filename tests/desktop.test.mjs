import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_LOGS_LAYOUT, panelBounds, resizeByKey, tabByKey } from "../src/panelLayout.ts";

test("a saved side pane temporarily docks below the list in a narrow work area", () => {
  const preferred = Object.freeze({ dock: "right", bottom: 300, right: 460 });
  const wide = panelBounds(preferred, 900, 640);
  assert.equal(wide.size, 460);
  assert.equal(wide.dock, "right");
  const narrow = panelBounds(preferred, 378, 323);
  assert.equal(narrow.dock, "bottom");
  assert.equal(narrow.canDockRight, false);
  assert.ok(narrow.size <= 323 - 100);
  assert.equal(panelBounds(preferred, 599, 600).dock, "bottom");
  assert.equal(panelBounds(preferred, 600, 600).size, 280);
  assert.equal(panelBounds(preferred, 900, 640).size, 460);
  assert.equal(panelBounds({ ...preferred, right: NaN }, 900, 640).size, 460);
});

test("both orientations keep pointer and keyboard sizing inside the same range", () => {
  for (const [dock, grow, shrink] of [["right", "ArrowLeft", "ArrowRight"], ["bottom", "ArrowUp", "ArrowDown"]]) {
    const bounds = panelBounds({ ...DEFAULT_LOGS_LAYOUT, dock }, 1000, 650);
    assert.equal(resizeByKey(grow, bounds), bounds.size + 16);
    assert.equal(resizeByKey(shrink, bounds), bounds.size - 16);
    assert.equal(resizeByKey("Home", bounds), bounds.clamp(-100));
    assert.equal(resizeByKey("End", bounds), bounds.clamp(5000));
    assert.equal(resizeByKey("Tab", bounds), null);
    assert.equal(resizeByKey("Enter", bounds), DEFAULT_LOGS_LAYOUT[dock]);
  }
  const small = panelBounds(DEFAULT_LOGS_LAYOUT, 340, 240);
  assert.equal(resizeByKey("ArrowUp", small), small.max);
  assert.ok(small.size >= small.min && small.max <= 160);
});

test("detail tabs wrap on arrows and support Home and End without swallowing Tab", () => {
  assert.equal(tabByKey("ArrowRight", "logs"), "inspect");
  assert.equal(tabByKey("ArrowLeft", "logs"), "inspect");
  assert.equal(tabByKey("ArrowRight", "inspect"), "logs");
  assert.equal(tabByKey("Home", "inspect"), "logs");
  assert.equal(tabByKey("End", "logs"), "inspect");
  assert.equal(tabByKey("Tab", "logs"), null);
  assert.equal(tabByKey("Escape", "inspect"), null);
});

test("rendered rows, tabs and keyboard splitter expose names and relationships", async (t) => {
  // Load the real components with the project's JSX transform. No browser,
  // desktop command or Docker connection is required to check their markup.
  const { createServer } = await import("vite");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await createServer({
    configFile: false, logLevel: "silent",
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(async () => {
    await server.close();
    delete globalThis.window;
    delete globalThis.document;
  });
  globalThis.window = { location: { search: "" } };
  globalThis.document = { visibilityState: "hidden" };
  const { Containers } = await server.ssrLoadModule("/src/Containers.tsx");
  const { Volumes } = await server.ssrLoadModule("/src/Lists.tsx");
  const { DisplayContext } = await server.ssrLoadModule("/src/i18n.tsx");
  const { chinese, english } = await server.ssrLoadModule("/src/messages.ts");
  for (const [tab, zh] of [["logs", false], ["inspect", true]]) {
    const html = renderToStaticMarkup(createElement(DisplayContext.Provider, {
      value: { t: zh ? chinese : english, zh },
    }, createElement(Containers, {
      distro: "demo", pending: new Set(),
      views: new Map([["demo", { query: "", panel: { id: "one", tab, find: "" } }]]),
      containers: [{ Id: "one", Image: "alpine", Labels: {}, Names: ["/sample"], State: "exited", Status: "Exited (0) 2 hours ago", Ports: [] }],
    })));
    assert.match(html, /<button[^>]*aria-label="sample · alpine[^"]*"[^>]*aria-expanded="true"[^>]*aria-controls="details"/);
    assert.equal((html.match(/role="tab"[^>]*aria-selected="true"/g) ?? []).length, 1);
    assert.equal((html.match(/role="tab"[^>]*tabindex="0"/gi) ?? []).length, 1);
    assert.ok(html.includes('role="tabpanel" aria-labelledby="tab-' + tab + '"'));
    assert.match(html, /role="separator"[^>]*aria-valuemin="\d+"[^>]*aria-valuemax="\d+"[^>]*aria-valuenow="\d+"/);
    assert.ok(html.includes(zh ? "调整详情面板大小" : "Resize details panel"));
    const list = renderToStaticMarkup(createElement(DisplayContext.Provider, {
      value: { t: zh ? chinese : english, zh },
    }, createElement(Volumes, {
      distro: "demo", containers: [], removing: false,
      volumes: ["cache", "data"].map(Name => ({ Name, Driver: "local", Labels: {} })),
    })));
    const rows = list.match(/<input[^>]+type="checkbox"[^>]+tabindex="-?\d+"[^>]*>/gi);
    assert.equal(rows?.length, 2);
    assert.equal(rows.filter(row => /tabindex="0"/i.test(row)).length, 1);
    for (const name of ["cache", "data"]) {
      assert.ok(rows.some(row => row.includes(`aria-label="${zh ? "选择" : "Select"} ${name}"`)));
    }
  }
});

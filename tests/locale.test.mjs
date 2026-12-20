import assert from "node:assert/strict";
import test from "node:test";
import { containerStatus, displayError, displayState, preference, pullResult, resolveLanguage, resolveTheme, theme } from "../src/locale.ts";
import { chinese, english, zhCN } from "../src/messages.ts";
import { matchingImages } from "../src/resourceList.ts";
import { exitSummary } from "../src/diagnostics.ts";
import { stopWarning } from "../src/engineStop.ts";

test("automatic language follows Chinese UI locales and falls back to English", () => {
  for (const system of ["zh", "zh-CN", "zh_TW", "zh-Hant-HK", "ZH-sg"]) {
    assert.equal(resolveLanguage(preference(null), system), "zh");
    assert.equal(resolveLanguage("en", system), "en");
  }
  for (const system of ["en-US", "de-DE", "zhx", ""]) {
    assert.equal(resolveLanguage(preference("fr"), system), "en");
    assert.equal(resolveLanguage("zh", system), "zh");
  }
  assert.equal(preference("zh"), "zh");
  assert.equal(preference("en"), "en");
});

test("theme tracks the system only in automatic mode", () => {
  assert.equal(resolveTheme(theme(null), false), "dark");
  assert.equal(resolveTheme(theme("invalid"), true), "light");
  assert.equal(resolveTheme(theme("light"), false), "light");
  assert.equal(resolveTheme(theme("dark"), true), "dark");
});

test("both catalogs cover every static label", () => {
  for (const key of Object.keys(zhCN)) {
    assert.equal(english(key), key);
    assert.ok(chinese(key).trim(), key);
  }
  assert.equal(chinese("Settings"), "设置");
  assert.equal(chinese("Containers"), "容器");
});

test("Docker statuses keep the exit code, duration, health and unfamiliar values", () => {
  assert.equal(displayState("running", true), "运行中");
  assert.equal(containerStatus("Up 3 minutes (healthy)", true), "已运行 3 分钟 · 健康");
  assert.equal(containerStatus("Up About an hour (Paused)", true), "已运行 约 1 小时 · 已暂停");
  assert.equal(containerStatus("Up 0 seconds", true), "已运行 0 秒");
  assert.equal(containerStatus("Exited (137) 2 hours ago", true), "2 小时前退出 (137)");
  assert.equal(containerStatus("Up 1 minute", false), "Up 1 minute");
  assert.equal(containerStatus("Up custom", true), "Up custom");
  assert.equal(displayState("constructor", true), "constructor");
});

test("translated failures and results preserve Docker references and unknown diagnostics", () => {
  const name = "registry.example:5000/project/api:latest";
  assert.equal(pullResult("Downloaded newer image for " + name, true), "已下载新镜像 " + name);
  assert.equal(pullResult("manifest unknown", true), "manifest unknown");
  assert.equal(displayError("Docker did not answer in time", true), "Docker 响应超时。");
  assert.equal(displayError("Docker did not answer in time", false), "Docker did not answer in time");
  assert.equal(displayError("Could not run wsl.exe: OS error 2", true), "无法运行 wsl.exe，OS error 2");
  assert.equal(displayError("2 of 5 could not be deleted: " + name, true), "共 5 项，2 项无法删除。" + name);
  assert.equal(displayError("unexpected: " + name, true), "unexpected: " + name);
  const image = { Id: "abc", RepoTags: null, Created: 10 };
  assert.deepEqual(matchingImages([image], "未标记", "未标记"), [{ image, tag: "未标记" }]);
});

test("Chinese stop confirmations and diagnostics keep safety-critical details", () => {
  const warning = stopWarning({ connections: 1 }, [{ State: "paused" }, { State: "running" }], true, true);
  assert.match(warning, /2 个活动容器.*操作可能会中断.*Windows.*断开/);
  assert.match(stopWarning(null, null, false, true), /无法确认/);
  assert.equal(stopWarning({ connections: 0 }, [], false, true), null);
  assert.match(exitSummary({ outcome: "panic", mainThread: true, source: "engine.rs:7" }, true), /主线程.*engine\.rs:7/);
  assert.match(exitSummary({ outcome: "exit", code: 23 }, true), /23/);
});

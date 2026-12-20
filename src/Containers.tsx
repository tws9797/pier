import { containerStatus } from "./locale";
import { useI18n } from "./i18n";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { restoreView, selectContainer, type ContainerView } from "./containerView";
import { moveRow } from "./resourceList";
import * as api from "./api";
import type { Container } from "./api";
import { isActive as isUp } from "./engineStop";
import { Logs } from "./Logs";
import { DEFAULT_LOGS_LAYOUT } from "./panelLayout";
import { ConfirmButton, Empty, formatBytes, IconButton, useStored } from "./ui";

const name = (c: Container) => c.Names[0]?.replace(/^\//, "") ?? c.Id.slice(0, 12);
const project = (c: Container) => c.Labels["com.docker.compose.project"];

function publishedPorts(c: Container) {
  const tcp = c.Ports.filter((p) => p.PublicPort && p.Type === "tcp").map((p) => p.PublicPort!);
  return [...new Set(tcp)].sort((a, b) => a - b);
}

interface Usage {
  /** Percent of one core; null until there are two samples to compare. */
  cpu: number | null;
  memory: number;
}

/**
 * CPU and memory of the running containers, refreshed every few seconds
 * while the window can be seen. One request (and one relay) per refresh,
 * whatever the number of containers; nothing at all while hidden.
 */
function useUsage(distro: string, runningIds: string[]) {
  const [usage, setUsage] = useState<Record<string, Usage>>({});
  const [visible, setVisible] = useState(document.visibilityState === "visible");
  useEffect(() => api.onVisibility(setVisible), []);
  const ids = runningIds.join(",");

  useEffect(() => {
    if (!visible || !ids) {
      setUsage({});
      return;
    }
    let before: Record<string, api.UsageSample> = {};
    let cancelled = false;
    let asking = false;
    const sample = async () => {
      if (asking) return; // the last one has not answered yet
      asking = true;
      try {
        const now = await api.sampleUsage(distro, ids.split(","));
        if (cancelled) return;
        const next: Record<string, Usage> = {};
        for (const [id, s] of Object.entries(now)) {
          next[id] = { cpu: before[id] ? api.cpuPercent(before[id], s) : null, memory: s.memory };
        }
        before = now;
        setUsage(next);
      } catch {
        // The engine went away, or another distro was selected: the list will follow.
      } finally {
        asking = false;
      }
    };
    sample();
    const second = setTimeout(sample, 1000); // a CPU figure needs two samples: get the second soon
    const every = setInterval(sample, 3000);
    return () => {
      cancelled = true;
      clearTimeout(second);
      clearInterval(every);
    };
  }, [distro, ids, visible]);

  return usage;
}

const percent = (n: number) => (n >= 100 ? n.toFixed(0) : n.toFixed(1)) + "%";

export function Containers(props: {
  distro: string;
  unresponsive: boolean;
  views: Map<string, ContainerView>;
  onImages: () => void;
  onSettings: () => void;
  containers: Container[];
  pending: Set<string>;
  act: (ids: string[], action: (id: string) => Promise<unknown>) => Promise<void>;
  onError: (e: string) => void;
}) {
  const { t, zh } = useI18n();
  // `distro` is the one these rows were loaded from; every action names it.
  const { distro, containers, pending, act } = props;
  const { views } = props;
  const [view, setView] = useState(() => restoreView(views.get(distro), containers));
  const { query, panel } = view;
  const selected = panel?.id ?? null;
  const setSelected = (id: string | null) => setView((v) => selectContainer(v, id));
  const setQuery = (query: string) => setView((v) => ({ ...v, query }));
  const [logsLayout, setLogsLayout] = useStored("pier.logs", DEFAULT_LOGS_LAYOUT);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const shown = containers
      .filter((c) => !q || name(c).toLowerCase().includes(q) || c.Image.toLowerCase().includes(q))
      .sort((a, b) => name(a).localeCompare(name(b)));
    const map = new Map<string, Container[]>();
    for (const c of shown) {
      const key = project(c) ?? "";
      map.set(key, [...(map.get(key) ?? []), c]);
    }
    // Compose projects first, alphabetically; standalone containers last.
    return [...map.entries()].sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
  }, [containers, query]);

  const selectedContainer = containers.find((c) => c.Id === selected);
  useLayoutEffect(() => {
    if (view.panel && !selectedContainer) {
      setView(selectContainer(view, null));
    } else {
      views.set(distro, view);
    }
  }, [distro, views, view, selectedContainer]);

  // The keyboard. Tab stops at one row, the arrow keys go from row to row,
  // Enter opens and closes the row's logs. Ctrl+F goes to the search in the
  // logs when they are open, and to the filter otherwise or when pressed
  // again. Esc closes the logs.
  const filterBox = useRef<HTMLInputElement>(null);
  const findBox = useRef<HTMLInputElement>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const order = groups.flatMap(([, items]) => items.map((c) => c.Id));
  const tabStop = [cursor, selected].find((id) => id && order.includes(id)) ?? order[0];
  const closePanel = () => {
    setSelected(null);
    const row = document.querySelector<HTMLElement>(".split .row-open[aria-expanded=true]");
    (row ?? filterBox.current)?.focus();
  };
  const rowKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const rows = [...(e.currentTarget.closest(".scroll")?.querySelectorAll<HTMLElement>(".row-open") ?? [])];
    const at = rows.indexOf(e.currentTarget);
    const to = moveRow(e.key, at, rows.length);
    if (to !== null) {
      e.preventDefault();
      rows[to]?.focus();
    } else if (e.key === "Enter" && e.repeat) e.preventDefault();
  };
  useEffect(() => {
    if (props.unresponsive) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || document.querySelector("dialog[open]")) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        const box = findBox.current && document.activeElement !== findBox.current ? findBox.current : filterBox.current;
        box?.focus();
        box?.select();
      } else if (e.key === "Escape" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement)) {
        if (document.activeElement?.closest(".logs")) closePanel();
        else setSelected(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.unresponsive]);
  const usage = useUsage(
    distro,
    useMemo(() => props.unresponsive ? [] : containers.filter((c) => c.State === "running").map((c) => c.Id).sort(), [containers, props.unresponsive]),
  );

  return (
    <div className="pane">
      <header className="toolbar">
          <h1>{t("Containers")}</h1>
          <input
            className="search"
            ref={filterBox}
            aria-label={t("Filter by name or image")}
            aria-keyshortcuts="Control+F"
            placeholder={t("Filter by name or image")}
            title={t("Ctrl+F. Down arrow for the list.")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              const first = () => document.querySelector<HTMLElement>(".split .row-open[tabindex='0']");
              if (e.key === "Escape") {
                if (query) setQuery("");
                else first()?.focus();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                first()?.focus();
              }
            }}
          />
      </header>

      <div className="split">
        <div className="scroll">
          {containers.length === 0 && (
            <Empty title={zh ? `${distro} 中暂无容器` : `No containers in ${distro}`}
              hint={zh ? `在 ${distro} 中运行下面的命令试用 Docker。它会下载一个小型示例镜像并创建容器，打印问候语后退出。` : `To try Docker, run this in ${distro}. It downloads a small sample image and creates a container that prints a greeting and exits.`}>
              <code className="sample-command">docker run hello-world</code>
              <div className="empty-actions">
                <button className="btn" onClick={props.onImages}>{t("View images")}</button>
                <button className="btn" onClick={props.onSettings}>{t("Change distro")}</button>
              </div>
            </Empty>
          )}
          {containers.length > 0 && !groups.length && (
            <Empty title={t("No matching containers")}>
              <button className="btn" onClick={() => { setQuery(""); filterBox.current?.focus(); }}>{t("Clear filter")}</button>
            </Empty>
          )}
          {groups.map(([group, items]) => {
            const running = items.filter(isUp);
            const stopped = items.filter((c) => !isUp(c));
            const blocked = items.some((c) => pending.has(c.Id));
            const scope = query.trim() ? (zh ? "匹配的容器" : "matching containers") : (zh ? "全部容器" : "all");
            return (
              <section key={group} className="group">
                <div className="group-head">
                  <span className="group-name">{group || t("Standalone")}</span>
                  <span className="muted">
                    {running.length}/{items.length} {zh ? "运行中" : "running"}
                  </span>
                  {group && (
                    <span className="row-actions always">
                      {stopped.length > 0 && (
                        <IconButton
                          icon="play"
                          label={zh ? `启动 ${group} 中的${scope}` : `Start ${scope} in ${group}`}
                          disabled={blocked}
                          onClick={() => act(stopped.map((c) => c.Id), (id) => api.containerAction(distro, id, "start"))}
                        />
                      )}
                      {running.length > 0 && (
                        <IconButton
                          icon="stop"
                          label={zh ? `停止 ${group} 中的${scope}` : `Stop ${scope} in ${group}`}
                          disabled={blocked}
                          onClick={() => act(running.map((c) => c.Id), (id) => api.containerAction(distro, id, "stop"))}
                        />
                      )}
                    </span>
                  )}
                </div>

                {items.map((c) => {
                  const up = isUp(c);
                  const waiting = pending.has(c.Id);
                  return (
                    <div
                      key={c.Id}
                      className={"row" + (selected === c.Id ? " selected" : "")}
                      role="group"
                      aria-label={name(c)}
                      onFocus={() => setCursor(c.Id)}
                      onClick={() => setSelected(selected === c.Id ? null : c.Id)}
                    >
                      <span className={"dot " + (waiting ? "pending" : up ? "on" : "off")} />
                      <button className="row-main row-open"
                        tabIndex={c.Id === tabStop ? 0 : -1}
                        aria-label={`${name(c)} · ${c.Image} · ${containerStatus(c.Status, zh)}`}
                        title={selected === c.Id ? t("Close panel") : t("Open container details")}
                        aria-expanded={selected === c.Id}
                        aria-controls={selected === c.Id ? "details" : undefined}
                        onKeyDown={rowKey}>
                        <span className="row-title">{c.Labels["com.docker.compose.service"] ?? name(c)}</span>
                        <span className="row-sub">{c.Image}</span>
                      </button>
                      <div className="ports">
                        {up &&
                          publishedPorts(c).map((p) => (
                            <button
                              key={p}
                              className="port"
                              title={`${zh ? "打开" : "Open"} http://localhost:${p}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                api.openInBrowser(`http://localhost:${p}`);
                              }}
                            >
                              :{p}
                            </button>
                          ))}
                      </div>
                      {/* Always there, so rows line up whether or not a container is running. */}
                      <div className="usage">
                        {usage[c.Id] && (
                          <>
                            <span title={t("CPU, in percent of one core")}>
                              {usage[c.Id].cpu === null ? "" : percent(usage[c.Id].cpu!)}
                            </span>
                            <span title={t("Memory in use")}>{formatBytes(usage[c.Id].memory)}</span>
                          </>
                        )}
                      </div>
                      <div className="row-status muted">{containerStatus(c.Status, zh)}</div>
                      <div className="row-actions">
                        {up ? (
                          <>
                            <IconButton
                              icon="terminal"
                              label={t("Open shell")}
                              disabled={waiting}
                              onClick={() => api.openTerminal(distro, c.Id).catch((e) => props.onError(api.errorText(e)))}
                            />
                            <IconButton
                              icon="restart"
                              label={t("Restart")}
                              disabled={waiting}
                              onClick={() => act([c.Id], (id) => api.containerAction(distro, id, "restart"))}
                            />
                            <IconButton
                              icon="stop"
                              label={t("Stop")}
                              disabled={waiting}
                              onClick={() => act([c.Id], (id) => api.containerAction(distro, id, "stop"))}
                            />
                          </>
                        ) : (
                          <IconButton
                            icon="play"
                            label={t("Start")}
                            disabled={waiting}
                            onClick={() => act([c.Id], (id) => api.containerAction(distro, id, "start"))}
                          />
                        )}
                        <ConfirmButton
                          key={c.State}
                          label={`${zh ? "删除容器" : "Delete container"} ${name(c)}`}
                          confirm={up ? t("Force delete") : t("Confirm")}
                          disabled={waiting}
                          onConfirm={() => act([c.Id], (id) => api.removeContainer(distro, id, up))}
                        />
                      </div>
                    </div>
                  );
                })}
              </section>
            );
          })}
        </div>

        {selectedContainer && panel && (
          <Logs
            key={selectedContainer.Id}
            distro={distro}
            id={selectedContainer.Id}
            panel={panel}
            onPanel={(panel) => setView((v) => v.panel?.id === panel.id ? { ...v, panel } : v)}
            state={selectedContainer.State}
            title={name(selectedContainer)}
            layout={logsLayout}
            onLayout={setLogsLayout}
            findBox={findBox}
            onClose={closePanel}
          />
        )}
      </div>
    </div>
  );
}

import { Activity, useCallback, useEffect, useRef, useState } from "react";
import * as api from "./api";
import type { Container, Image, Status, Volume } from "./api";
import { Containers } from "./Containers";
import type { ContainerView } from "./containerView";
import { Images, Volumes } from "./Lists";
import { usePullDraft } from "./Pull";
import { Settings, Updates, type UpdateAction } from "./Settings";
import { EngineSetup } from "./EngineSetup";
import { isActive, stopWarning } from "./engineStop";
import { Empty, ErrorBoundary, Icon, WindowChrome } from "./ui";

type View = "containers" | "images" | "volumes" | "settings";
const LISTS = ["containers", "images", "volumes"] as const;
type List = (typeof LISTS)[number];

/** The lists on screen, and the distro they were loaded from. */
interface Loaded {
  distro: string | null;
  containers?: Container[];
  images?: Image[];
  volumes?: Volume[];
  errors: Partial<Record<List, string>>;
}
const NOTHING: Loaded = { distro: null, errors: {} };

interface StopRequest {
  distro: string;
  shutdown: boolean;
  warning: string;
}

function StopDialog({ request, cancel, confirm }: {
  request: StopRequest;
  cancel: () => void;
  confirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="stop-dialog"
      aria-labelledby="stop-title"
      aria-describedby="stop-warning"
      onCancel={cancel}
      // Keep Escape and other shortcuts out of the container pane behind the modal.
      onKeyDown={(event) => event.stopPropagation()}
    >
      <h1 id="stop-title">{request.shutdown ? "Shut down" : "Stop Docker in"} {request.distro}?</h1>
      <p id="stop-warning">{request.warning}</p>
      <div>
        <button className="btn" onClick={cancel}>Cancel</button>
        <button className="btn danger" onClick={confirm}>{request.shutdown ? "Shut down distro" : "Stop Docker"}</button>
      </div>
    </dialog>
  );
}

export default function App() {
  const [view, setView] = useState<View>("containers");
  const [status, setStatus] = useState<Status | null>(null);
  const [loaded, setLoaded] = useState<Loaded>(NOTHING);
  const [containerViews] = useState(() => new Map<string, ContainerView>());
  // Keep in-flight controls locked even if the user leaves the list and returns.
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [removals, setRemovals] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"starting" | "stopping" | "checking" | "switching" | "refreshing" | null>(null);
  const [startFailure, setStartFailure] = useState<{ distro: string; message: string } | null>(null);
  const [request, setRequest] = useState<StopRequest | null>(null);
  const jobs = useRef(new Map<string, number>());
  const [statusError, setStatusError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const distro = status?.distro ?? null;
  const form = usePullDraft(distro);
  const distroNow = useRef(distro);
  distroNow.current = distro;
  // Rows are only ever shown next to the distro they were loaded from: right
  // after a switch the lists are empty until the new distro's data is in, so
  // there is never a row on screen whose button would act somewhere else.
  const current = loaded.distro === distro ? loaded : NOTHING;
  const staleList = view !== "settings" && current[view] && current.errors[view] ? view : null;
  const { containers = [], images = [], volumes = [] } = current;

  const up = status?.engineRunning ?? false;
  const unresponsive = status?.engineUnresponsive ?? false;
  /** The engine was let go while idle and is being started again for this window. */
  const waking = !up && (status?.sleeping ?? false);

  // One status request at a time. While a sleeping engine wakes the window
  // asks every second, and a slow Docker would otherwise have a pile of
  // probes (each a wsl.exe or two) running at once, answering out of order.
  // A request made while one is running becomes a single follow-up, so the
  // last answer shown is always the newest one asked for.
  const statusRun = useRef<{ again: boolean; done: Promise<void> } | null>(null);
  const rescan = useRef(false);
  const refreshStatus = useCallback((): Promise<void> => {
    if (statusRun.current) {
      statusRun.current.again = true;
      return statusRun.current.done;
    }
    const run = { again: false, done: Promise.resolve() };
    run.done = (async () => {
      try {
        do {
          run.again = false;
          const fresh = rescan.current;
          rescan.current = false;
          await api.getStatus(fresh).then((s) => {
            setStatus(s);
            for (const name of containerViews.keys()) {
              if (!s.distros.includes(name) || s.missingDistro === name) containerViews.delete(name);
            }
            if (s.engineRunning || s.distro !== distroNow.current) setStartFailure(null);
            setStatusError(null);
            if ((!s.engineRunning && !s.engineUnresponsive) || s.distro !== distroNow.current) setLoaded(NOTHING);
          }, (e) => setStatusError(api.errorText(e)));
        } while (run.again);
      } finally {
        statusRun.current = null;
      }
    })();
    statusRun.current = run;
    return run.done;
  }, [containerViews]);

  // One request per list at a time. A refresh asked for while one is running
  // is folded into a single follow-up run, so slow answers cannot pile up.
  //
  // A list that fails to load is asked for again, twice, a little later each
  // time. It used to be dropped without a word, which left an empty list on
  // screen until the next Docker event or the one-minute refresh. If it still
  // fails while the engine is up, the reason is shown.
  const loading = useRef<Partial<Record<List, { again: boolean; done: Promise<void> }>>>({});
  const upNow = useRef(up);
  upNow.current = up;
  const load = useCallback(async (list: List, from: string) => {
    // Not worth another try once a different distro is selected or the engine
    // is known to be down: the status says so already.
    const wanted = () => distroNow.current === from && upNow.current;
    const ask = (): Promise<Container[] | Image[] | Volume[]> =>
      list === "containers" ? api.listContainers(from) : list === "images" ? api.listImages(from) : api.listVolumes(from);
    return api.retrying(ask, wanted);
  }, []);
  const refresh = useCallback((list: List): Promise<void> => {
    const running = loading.current[list];
    if (running) {
      running.again = true;
      return running.done;
    }
    const state = { again: false, done: Promise.resolve() };
    loading.current[list] = state;
    state.done = (async () => {
      try {
        do {
          state.again = false;
          const from = distroNow.current;
          if (!from || !upNow.current) break;
          const result = await load(list, from);
          // An answer from a distro that is no longer selected is dropped.
          if (distroNow.current !== from) state.again = true;
          else if (upNow.current) {
            setLoaded((prev) => {
              const data = prev.distro === from ? prev : NOTHING;
              const errors = { ...data.errors };
              if (result.ok) {
                delete errors[list];
                return { ...data, distro: from, errors, [list]: result.value };
              }
              errors[list] = api.errorText(result.error);
              return { ...data, distro: from, errors };
            });
          }
        } while (state.again);
      } finally {
        delete loading.current[list];
      }
    })();
    return state.done;
  }, [load]);
  const refreshData = useCallback(() => Promise.all(LISTS.map(refresh)), [refresh]);

  // Nothing polls while the window is minimised or hidden to the tray.
  const [visible, setVisible] = useState(document.visibilityState === "visible");
  useEffect(() => api.onVisibility(setVisible), []);

  // Wait for the saved preference. Status polling must not repeat a check.
  const [update, setUpdate] = useState<api.UpdateInfo | null>(null);
  // A check or install outlives the Settings page. A second visit must
  // show the same operation, including its failure if it finished offline.
  const [updateAction, setUpdateAction] = useState<UpdateAction>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const installing = updateAction === "installing";
  const manualUpdate = useRef(0);
  useEffect(() => {
    if (!status?.autoCheckUpdates) return;
    let active = true;
    const before = manualUpdate.current;
    api.checkUpdate().then((result) => {
      if (active && before === manualUpdate.current) setUpdate(result);
    }, () => {});
    return () => { active = false; };
  }, [status?.autoCheckUpdates]);

  const [maximized, setMaximized] = useState(false);
  useEffect(() => api.onMaximizedChange(setMaximized), []);

  // The first status is fetched even if the window starts out hidden.
  useEffect(() => void refreshStatus(), [refreshStatus]);
  useEffect(() => {
    if (!visible) return;
    refreshStatus();
    // Poll faster while a sleeping engine is coming back, so the wait looks short.
    const t = setInterval(() => { if (!statusRun.current) void refreshStatus(); }, waking ? 1000 : 5000);
    return () => clearInterval(t);
  }, [visible, waking, refreshStatus]);

  // Load data when the engine comes up, on Docker events, and on a slow timer as a fallback.
  // An event only reloads the lists it can have changed.
  const debounce = useRef<number>(undefined);
  const stale = useRef(new Set<List>());
  useEffect(() => {
    // Nothing is asked of an engine that is being stopped. The backend refuses
    // such requests anyway; this just avoids making them.
    if (!up || !visible || busy) return;
    refreshData();
    const off = api.onDockerEvent((e) => {
      if (e.type === "container") {
        stale.current.add("containers");
        // Creating or removing a container changes which images are in use.
        if (e.action === "create" || e.action === "destroy") stale.current.add("images");
      } else if (e.type === "image") stale.current.add("images");
      else if (e.type === "volume") stale.current.add("volumes");
      else return;
      clearTimeout(debounce.current);
      debounce.current = window.setTimeout(() => {
        const lists = [...stale.current];
        stale.current.clear();
        lists.forEach(refresh);
      }, 250);
    });
    const t = setInterval(refreshData, 60000);
    return () => {
      off();
      clearInterval(t);
      // A refresh already waiting on the debounce timer goes with it.
      clearTimeout(debounce.current);
      stale.current.clear();
    };
    // `distro` is here so that selecting another one reloads everything at once.
  }, [up, visible, busy, distro, refreshData, refresh]);

  /** Runs an action, surfaces its error, then refreshes the lists. */
  const run = useCallback(
    async (action: () => Promise<unknown>) => {
      if (!distro) return;
      setError(null);
      const counts = jobs.current;
      counts.set(distro, (counts.get(distro) ?? 0) + 1);
      try {
        await action();
      } catch (e) {
        setError(`${distro}: ${api.errorText(e)}`);
      } finally {
        const left = counts.get(distro)! - 1;
        if (left) counts.set(distro, left);
        else counts.delete(distro);
      }
      if (distroNow.current === distro && upNow.current) await refreshData();
    },
    [distro, refreshData],
  );

  const refreshDistros = async () => {
    if (busy) return;
    setBusy("refreshing");
    rescan.current = true;
    await refreshStatus();
    setBusy(null);
  };
  const engineAction = async (label: "starting" | "stopping" | "switching", action: () => Promise<unknown>) => {
    setError(null);
    if (label === "starting") setStartFailure(null);
    setBusy(label);
    try {
      await action();
    } catch (e) {
      if (label === "starting" && distro) setStartFailure({ distro, message: api.errorText(e) });
      else setError(api.errorText(e));
    }
    await refreshStatus();
    setBusy(null);
  };
  const act = async (ids: string[], action: (id: string) => Promise<unknown>) => {
    if (ids.some((id) => pending.has(id))) return;
    setPending((p) => new Set([...p, ...ids]));
    try {
      await run(() => api.runEach(ids, action));
    } finally {
      setPending((p) => new Set([...p].filter((id) => !ids.includes(id))));
    }
  };
  // A prune can outlive this page. Keep conflicting writes locked through
  // the refresh, without blocking another list or a different distro.
  const scope = JSON.stringify([distro, view]);
  const removing = removals.has(scope);
  const remove = async (action: () => Promise<unknown>) => {
    if (removing) return;
    setRemovals((prev) => new Set(prev).add(scope));
    try {
      await run(action);
    } finally {
      setRemovals((prev) => {
        const next = new Set(prev);
        next.delete(scope);
        return next;
      });
    }
  };
  const stop = (target: string, shutdown: boolean) => {
    setRequest(null);
    return engineAction("stopping", () => api.stopEngine(target, shutdown));
  };
  const toggleEngine = async () => {
    if (!distro || busy) return;
    if (unresponsive) {
      setRequest({ distro, shutdown: false, warning: "Docker is not responding. Stopping it may interrupt running containers." });
      return;
    }
    if (!up) return engineAction("starting", () => api.startEngine(distro));
    // Never infer "idle" from an empty, filtered or stale list on screen.
    setBusy("checking");
    // A stalled engine must still give the user a way to stop it.
    let timer = 0;
    const timeout = new Promise<null>((resolve) => { timer = window.setTimeout(() => resolve(null), 3000); });
    const latest = await Promise.race([api.getStatus().catch(() => null), timeout]);
    if (latest && (latest.distro !== distro || !latest.engineRunning)) {
      clearTimeout(timer);
      await refreshStatus();
      setBusy(null);
      return;
    }
    const rows = latest ? await Promise.race([api.listContainers(distro).catch(() => null), timeout]) : null;
    clearTimeout(timer);
    const warning = stopWarning(latest, rows, jobs.current.has(distro));
    if (distroNow.current === distro && upNow.current) {
      if (!warning) return stop(distro, false);
      setRequest({ distro, shutdown: false, warning });
    }
    setBusy(null);
  };
  const shutdownDistro = () => {
    if (distro && !busy) setRequest({
      distro, shutdown: true,
      warning: `This stops every process in ${distro}, including Docker and any open shells. Unsaved work may be lost.`,
    });
  };

  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), 6000);
    return () => clearTimeout(t);
  }, [error]);

  const nav: { id: View; label: string; icon: string; count?: number }[] = [
    { id: "containers", label: "Containers", icon: "box", count: containers.filter(isActive).length },
    { id: "images", label: "Images", icon: "layers", count: images.length },
    { id: "volumes", label: "Volumes", icon: "disk", count: volumes.length },
    { id: "settings", label: "Settings", icon: "gear" },
  ];

  const engineLabel =
    busy === "starting" ? "Starting…" : busy === "stopping" ? "Stopping…" : busy === "switching" ? "Switching…" :
    busy === "checking" || busy === "refreshing" ? "Checking…" :
    !status ? statusError ? "Unavailable" : "Checking…" : !distro ? "Setup needed" :
    unresponsive ? "Unresponsive" : up ? "Running" : waking ? "Waking…" : "Stopped";
  const picker = {
    busy: busy !== null || waking,
    refreshing: busy === "refreshing",
    onRefresh: refreshDistros,
    onSwitch: (name: string) => engineAction("switching", () => api.setDistro(name)),
  };
  const setup = (
    <EngineSetup {...picker} status={status} starting={busy === "starting"} onStart={toggleEngine}
      failure={!status ? statusError : startFailure?.distro === distro ? startFailure.message : null}
      onError={setError} />
  );

  return (
    <div className={api.hasWindowControls ? "app desktop" : "app"}>
      <WindowChrome
        maximized={maximized}
        showControls={api.hasWindowControls}
        onMinimize={api.minimizeWindow}
        onToggleMaximize={api.toggleMaximizeWindow}
        onClose={api.closeWindow}
      />
      <aside className="sidebar">
        <div className="brand">Pier</div>
        <nav>
          {nav.map((n) => (
            <button key={n.id} className={"nav-item" + (view === n.id ? " active" : "")} onClick={() => setView(n.id)}>
              <Icon name={n.icon} />
              <span>{n.label}</span>
              {up && n.id !== "settings" && current[n.id] && !current.errors[n.id] &&
                <span className="count">{n.count}</span>}
              {n.id === "settings" && update?.available && <span className="dot update" title="An update is available" />}
            </button>
          ))}
        </nav>

        <div className="engine">
          <div className="engine-line">
            <span className={"dot " + (busy || waking || unresponsive ? "pending" : up ? "on" : "off")} />
            <span className="engine-state" role="status">{engineLabel}</span>
            {up && status?.version && <span className="muted">v{status.version}</span>}
          </div>
          <div className="muted engine-distro" title={distro ?? undefined}>
            {status ? distro ?? (status.distros.length ? "Choose a distro" : "No WSL 2 distro") : ""}
          </div>
          <button className="btn block" disabled={!status?.distro || busy !== null || waking || installing} onClick={() => toggleEngine()}>
            {up || unresponsive ? "Stop engine" : "Start engine"}
          </button>
        </div>
      </aside>

      <main className="main" inert={(unresponsive && view !== "settings") || busy === "checking" || busy === "stopping" || busy === "switching" || installing}>
        {/* Retain the filter, selected row, tab and search, but release the
            stream, stats and keyboard listeners while the list is away. */}
        {(up || unresponsive) && distro && current.containers && (
          <Activity mode={view === "containers" ? "visible" : "hidden"} key={distro}>
            <ErrorBoundary>
              <Containers distro={distro} unresponsive={unresponsive} views={containerViews} containers={containers} pending={pending} act={act} onError={setError}
                onImages={() => setView("images")} onSettings={() => setView("settings")} />
            </ErrorBoundary>
          </Activity>
        )}
        <ErrorBoundary key={JSON.stringify([view, distro])}>
        {!status ? (
          statusError ? setup : <Empty title="Checking WSL…" />
        ) : view === "settings" ? (
          <Settings
            status={status}
            {...picker}
            updates={<Updates status={status} update={update} busy={updateAction}
              working={!!busy || !!pending.size || !!removals.size}
              error={updateError} onError={setUpdateError} onChanged={refreshStatus}
              setBusy={(action) => {
                if (action) manualUpdate.current++;
                setUpdateAction(action);
              }}
              onUpdate={setUpdate} />}
            onChanged={refreshStatus}
            onShutdown={shutdownDistro}
            onError={setError}
          />
        ) : waking ? (
          <Empty title="Waking the Docker engine…" hint="Pier let it rest while nothing was running. It will be back in a few seconds." />
        ) : unresponsive && !current[view] ? (
          <Empty title="Docker is not responding" hint="Pier will retry automatically." />
        ) : !up && !unresponsive ? (
          setup
        ) : !current[view] && current.errors[view] ? (
          <Empty title={`Could not load ${view}`} hint={current.errors[view]}>
            <button className="btn" onClick={() => refresh(view)}>Try again</button>
          </Empty>
        ) : !current[view] ? (
          <Empty title={`Loading ${view}…`} />
        ) : view === "containers" ? null : view === "images" ? (
          <Images key={distro} distro={distro ?? ""} images={images} run={run} form={form} removing={removing} remove={remove} />
        ) : (
          <Volumes key={distro} distro={distro ?? ""} volumes={volumes} containers={containers} run={remove} removing={removing} />
        )}
        </ErrorBoundary>
      </main>

      {installing && <div role="status" className="toast">Installing Pier {update?.available}… Pier will restart when ready.</div>}
      {request && request.distro === distro && (
        <StopDialog request={request} cancel={() => setRequest(null)} confirm={() => stop(request.distro, request.shutdown)} />
      )}
      {unresponsive && view !== "settings" && current[view] && !request && !error && !statusError && !installing && (
        <div className="toast" role="alert">Docker is not responding. Showing the last known {view} while Pier retries.</div>
      )}
      {!unresponsive && staleList && !error && !statusError && !installing && (
        <div className="toast" role="alert">
          Showing the last known {staleList}. {current.errors[staleList]}{" "}
          <button className="btn small" onClick={() => refresh(staleList)}>Try again</button>
        </div>
      )}
      {!installing && (error || (status && statusError)) && (
        <div className="toast" role="alert" onClick={() => setError(null)}>
          {error ?? <>Showing the last known WSL status. {statusError}{" "}
            <button className="btn small" disabled={!!busy} onClick={refreshDistros}>Try again</button>
          </>}
        </div>
      )}
    </div>
  );
}

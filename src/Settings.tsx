import { useEffect, useState } from "react";
import * as api from "./api";
import type { Status } from "./api";
import { Check } from "./ui";
import { DistroPicker } from "./EngineSetup";
import { usePulling } from "./Pull";
import { exitSummary, needsAttention, type Session } from "./diagnostics";

/** Amounts offered as a limit, in GB; those the PC does not have are left out. */
const LIMITS = [2, 4, 6, 8, 12, 16, 24, 32, 48, 64];

/**
 * The memory limit of WSL as a whole (`.wslconfig`). Not a setting of Pier's:
 * it is read from the file when the page opens and written there on change.
 */
function MemoryLimit({ onError }: { onError: (e: string) => void }) {
  const [memory, setMemory] = useState<api.WslMemory | null>(null);
  const [saving, setSaving] = useState(false);
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    let wanted = true;
    api.wslMemory().then((m) => wanted && setMemory(m), (e) => wanted && onError(api.errorText(e)));
    return () => {
      wanted = false;
    };
  }, [onError]);
  if (!memory) return null;

  const offered = LIMITS.filter((gb) => gb < memory.totalGb);
  // A limit written by hand in another form ("6144MB") is shown as it is.
  const custom = memory.limit !== null && (memory.limitGb === null || !offered.includes(memory.limitGb));
  const value = memory.limit === null ? "none" : custom ? "custom" : String(memory.limitGb);
  const change = (choice: string) => {
    if (choice === "custom") return;
    setSaving(true);
    api
      .setWslMemory(choice === "none" ? null : Number(choice))
      .then((m) => {
        setMemory(m);
        setChanged(true);
      }, (e) => onError(api.errorText(e)))
      .finally(() => setSaving(false));
  };

  return (
    <section>
      <h2>Memory limit</h2>
      <p className="muted">
        All WSL 2 distros share this limit, including Docker. The setting below is saved in
        {" "}<code>.wslconfig</code>. A running virtual machine may still have the previous limit.
      </p>
      <select aria-label="Memory limit for WSL" value={value} disabled={saving} onChange={(e) => change(e.target.value)}>
        <option value="none">WSL default{memory.totalGb ? ` (about ${memory.totalGb / 2} GB)` : ""}</option>
        {custom && <option value="custom">{memory.limit}</option>}
        {offered.map((gb) => (
          <option key={gb} value={gb}>
            {gb} GB
          </option>
        ))}
      </select>
      <p className="muted note">
        {changed ? "Saved. " : ""}Changes take effect when the WSL 2 virtual machine next starts.
        Pier leaves running projects alone. Save your work before restarting WSL.
      </p>
    </section>
  );
}

export function Updates(props: {
  status: Status;
  onChanged: () => void;
  update: api.UpdateInfo | null;
  onUpdate: (u: api.UpdateInfo) => void;
  working: boolean;
  busy: UpdateAction;
  setBusy: (action: UpdateAction) => void;
  error: string | null;
  onError: (e: string | null) => void;
}) {
  const { update, onUpdate, onError, status, busy, setBusy } = props;
  const pulling = usePulling();
  const toggleAutomatic = () => {
    setBusy("saving");
    onError(null);
    api.setAutoCheckUpdates(!status.autoCheckUpdates)
      .then(props.onChanged)
      .catch((e) => onError(api.errorText(e)))
      .finally(() => setBusy(null));
  };
  const check = () => {
    setBusy("checking");
    onError(null);
    api
      .checkUpdate(true)
      .then(onUpdate, (e) => onError(api.errorText(e)))
      .finally(() => setBusy(null));
  };
  const install = () => {
    if (!update?.available || busy || pulling || props.working) return;
    setBusy("installing");
    onError(null);
    // The desktop installer closes Pier. The browser preview stays open.
    api.installUpdate(update.available)
      .then((result) => { if (result) onUpdate(result); })
      .catch((e) => onError(api.errorText(e)))
      .finally(() => setBusy(null));
  };
  return (
    <section>
      <h2>Updates</h2>
      <label className="option">
        <Check label="Check for updates automatically" checked={status.autoCheckUpdates}
          disabled={busy !== null} onChange={toggleAutomatic} />
        <span>Check for updates automatically</span>
      </label>
      <p className="muted">
        Off by default. When enabled, Pier checks GitHub now and when you open the window.
        Successful checks are cached for 24 hours while Pier runs. You choose when to install.
      </p>
      <p className="muted">
        This is Pier {update?.current ?? status.appVersion}.{" "}
        {update?.available ? `Version ${update.available} is available.` : update && "It is the newest version."}
      </p>
      {props.error && <p className="setup-warning" role="alert">{props.error}</p>}
      <button className="btn" disabled={busy !== null} onClick={check}>
        {busy === "checking" ? "Looking…" : "Look for updates now"}
      </button>
      {update?.available && (
        <>
          <button className="btn primary" disabled={busy !== null || pulling || props.working} onClick={install}>
            {busy === "installing" ? "Installing…" : `Install ${update.available} and restart`}
          </button>
          {(pulling || props.working) && <p className="note" role="status">
            {pulling ? "Wait for the image pull to finish or cancel it in Images before updating." :
              "Wait for the current Docker operation to finish before updating."}
          </p>}
          <p className="muted note">
            Pier closes while the update installs and starts again afterwards. If only Pier is keeping the distro awake,
            WSL may shut it down in the meantime, which stops running containers.
          </p>
        </>
      )}
    </section>
  );
}

export type UpdateAction = "checking" | "installing" | "saving" | null;

function Diagnostics() {
  const [history, setHistory] = useState<Session[]>([]);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState(0);
  const [copy, setCopy] = useState("");
  useEffect(() => {
    api.recentSessions().then((sessions) => {
      setHistory(sessions);
      const incident = sessions.findIndex(needsAttention);
      setSelected(Math.max(incident, 0));
    }, () => setFailed(true));
  }, []);
  const session = history[selected];
  return (
    <section>
      <h2>Diagnostics</h2>
      <p className="muted">
        Pier keeps the last 20 sessions on this PC, including the current one. Nothing is sent automatically.
      </p>
      {failed ? <p className="setup-warning">Local session history is unavailable.</p> :
        !session ? <p className="muted">No previous sessions recorded.</p> : (
          <>
            <select aria-label="Previous session" value={selected} onChange={(event) => {
              setSelected(Number(event.target.value));
              setCopy("");
            }}>
              {history.map((s, i) => (
                <option key={i} value={i}>
                  {new Date(s.startedAt).toLocaleString()} · {s.version}{needsAttention(s) && " · Check exit"}
                </option>
              ))}
            </select>
            <p className={needsAttention(session) ? "note setup-warning" : "note"}>{exitSummary(session)}</p>
            <p className="muted">
              {session.outcome === "interrupted" ? "Last seen" : "Recorded"} {new Date(session.lastSeenAt).toLocaleString()}
              {" · PID "}{session.pid} · {session.hidden ? "Started in tray" : "Started with window"}
            </p>
            <button className="btn" onClick={async () => {
              try {
                await navigator.clipboard.writeText(JSON.stringify(session, null, 2));
                setCopy("Copied");
              } catch {
                setCopy("Could not copy session");
              }
            }}>Copy session details</button>{" "}
            <span className="muted" role="status">{copy}</span>
          </>
        )}
    </section>
  );
}

export function Settings(props: {
  status: Status | null;
  updates: React.ReactNode;
  onChanged: () => void;
  busy: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onSwitch: (distro: string) => void;
  onShutdown: () => void;
  onError: (e: string) => void;
}) {
  const { status } = props;
  const [copied, setCopied] = useState(false);
  // Asked once when the page opens: finding out runs docker.exe. Until the
  // answer is in, the command to copy is shown, which is always right.
  const [context, setContext] = useState<api.DockerContext | null>(null);
  const [switching, setSwitching] = useState(false);
  const [savingStartup, setSavingStartup] = useState(false);
  useEffect(() => {
    let wanted = true;
    api.dockerContext().then((c) => wanted && setContext(c), () => {});
    return () => {
      wanted = false;
    };
  }, []);
  const { onError } = props;
  const switchContext = (pier: boolean) => {
    setSwitching(true);
    api
      .setDockerContext(pier)
      .then(setContext, (e) => onError(api.errorText(e)))
      .finally(() => setSwitching(false));
  };
  if (!status) return null;

  const pipeUrl = "npipe://" + status.pipe.replace(/\\/g, "/");
  const contextCommand = `docker context create pier --docker "host=${pipeUrl}"; docker context use pier`;

  return (
    <div className="pane">
      <header className="toolbar">
        <h1>Settings</h1>
      </header>
      <div className="scroll settings">
        <section>
          <h2>WSL distro</h2>
          <p className="muted">{status.distros.length
            ? "Switching changes the engine for Pier and new connections through its Windows pipe. The previous engine can keep running."
            : "No WSL 2 distro found. Open Containers for setup instructions."}</p>
          <DistroPicker {...props} status={status} />
        </section>

        <section>
          <h2>Use docker from Windows</h2>
          <p className="muted">
            While Pier is running, the engine is also reachable from PowerShell, docker.exe and editors through a named
            pipe.{" "}
            {context?.cli === false
              ? "docker.exe was not found on PATH, and Pier does not include one. Install it (winget install Docker.DockerCLI), then run this:"
              : ""}
            {context?.cli &&
              context.active &&
              `docker commands on Windows go to Pier now. Switching back returns them to the "${context.previous ?? "default"}" context.`}
            {context?.cli &&
              !context.active &&
              (context.current
                ? `docker commands on Windows go to the "${context.current}" context now.`
                : "docker commands on Windows do not go to Pier yet.")}
          </p>
          {context?.cli ? (
            <button className="btn" disabled={switching || (!context.active && !status.distro)} onClick={() => switchContext(!context.active)}>
              {context.active ? "Stop using Pier for docker commands" : "Use Pier for docker commands"}
            </button>
          ) : (
            <div className="code">
              <code>{contextCommand}</code>
              <button
                className="btn small"
                onClick={() =>
                  navigator.clipboard.writeText(contextCommand).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  })
                }
              >
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          )}
        </section>

        <section>
          <h2>Start-up</h2>
          <label className="option">
            <Check
              label="Start when I sign in to Windows"
              checked={status.startOnLogin}
              disabled={savingStartup}
              onChange={() => {
                setSavingStartup(true);
                api
                  .setStartOnLogin(!status.startOnLogin)
                  .then(props.onChanged)
                  .catch((err) => props.onError(api.errorText(err)))
                  .finally(() => setSavingStartup(false));
              }}
            />
            <span>Start when I sign in to Windows</span>
          </label>
          <p className="muted">
            Off by default. If enabled, Pier opens in the tray when you sign in. It checks for a running
            engine without starting Docker. Choosing Pier for Windows Docker commands leaves this setting unchanged.
          </p>
        </section>

        <section>
          <h2>When idle</h2>
          <label className="option">
            <Check
              label="Keep the engine running when idle"
              checked={status.keepRunning}
              onChange={() =>
                api
                  .setKeepRunning(!status.keepRunning)
                  .catch((err) => props.onError(api.errorText(err)))
                  // Read the setting back either way: if it could not be saved it was not applied.
                  .finally(props.onChanged)
              }
            />
            <span>Keep the engine running when nothing is using it</span>
          </label>
          <p className="muted">
            {status.keepRunning
              ? `Pier keeps ${status.distro ?? "the distro"} awake until you stop the engine, so docker commands never wait for it to start.`
              : `After 5 minutes with this window closed, no containers running and no docker command connected, Pier lets go of ${status.distro ?? "the distro"}, and WSL shuts it down to free its memory once nothing else is using it. The next docker command, or opening this window, starts it again.`}
          </p>
          {!status.keepRunning && (
            <p className="muted">
              Pier never stops Docker by itself, so a docker build or pull started in a shell inside the distro is not
              interrupted. On a distro without systemd WSL cannot shut the distro down while Docker runs: use Stop
              engine to free its memory there.
            </p>
          )}
        </section>

        <MemoryLimit onError={onError} />

        <section>
          <h2>Free memory</h2>
          <p className="muted">
            Stops Docker and shuts the distro down, which returns its memory to Windows. Anything else running in{" "}
            {status.distro ?? "the distro"} is stopped too.
          </p>
          <button className="btn" disabled={props.busy || !status.distroRunning} onClick={props.onShutdown}>
            Stop engine and shut down distro
          </button>
        </section>

        {props.updates}
        <Diagnostics />
      </div>
    </div>
  );
}

import * as api from "./api";

interface PickerProps {
  status: api.Status;
  busy: boolean;
  refreshing: boolean;
  onSwitch: (name: string) => void;
  onRefresh: () => void;
}

export function DistroPicker({ status, busy, refreshing, onSwitch, onRefresh }: PickerProps) {
  return (
    <>
      {status.missingDistro && (
        <p className="setup-warning" role="status">
          Pier lost access to {status.missingDistro}. Choose a distro to resume new Docker connections,
          even if the original name has returned.
        </p>
      )}
      <div className="distro-picker">
        {status.distros.length > 0 && (
          <select aria-label="WSL distro" disabled={busy} value={status.distro ?? ""}
            onChange={(e) => onSwitch(e.target.value)}>
            {!status.distro && <option disabled value="">Choose a distro…</option>}
            {status.distros.map((d) => <option key={d}>{d}</option>)}
          </select>
        )}
        <button className="btn" disabled={busy} onClick={onRefresh}>
          {refreshing ? "Refreshing…" : "Refresh distros"}
        </button>
      </div>
      {status.wsl1.length > 0 && <p className="muted note">Unavailable on WSL 1 — {status.wsl1.join(", ")}. Pier requires WSL 2.</p>}
    </>
  );
}

export function EngineSetup(props: Omit<PickerProps, "status"> & {
  status: api.Status | null;
  failure: string | null;
  starting: boolean;
  onStart: () => void;
  onError: (message: string) => void;
}) {
  const { status, failure, starting, busy, onStart, onRefresh, onError } = props;
  const distro = status?.distro;
  const hasChoices = !!status?.distros.length;
  const open = async (url: string) => {
    try { await api.openInBrowser(url); }
    catch (e) { onError(api.errorText(e)); }
  };
  return (
    <div className="scroll setup">
      <section>
        <h1>{!status ? "Could not check WSL" : !hasChoices ? "No WSL 2 distro found"
          : !distro ? "Choose a Docker engine" : failure ? `Could not start Docker in ${distro}`
          : "Docker engine is stopped"}</h1>
        {failure && <p className="setup-warning" role="alert">{failure}</p>}
        <p>{hasChoices
          ? "Select the WSL 2 distro where you installed Docker Engine. Pier and new Docker connections through its Windows pipe will use this distro."
          : "Pier needs a WSL 2 distro with Docker Engine installed. Docker Desktop’s internal distros are hidden."}</p>
        {status && <DistroPicker {...props} status={status} />}
        {distro && (
          <button className="btn primary" disabled={busy} onClick={onStart}>
            {starting ? "Starting…" : "Start engine"}
          </button>
        )}
        {!status && <button className="btn primary" disabled={busy} onClick={onRefresh}>
          {props.refreshing ? "Checking…" : "Try again"}
        </button>}
        <div className="setup-help">
          <h2>{hasChoices ? "Need help connecting?" : "Set up WSL and Docker"}</h2>
          <p>Run <code>wsl --list --verbose</code> in PowerShell. Check for version 2, install Docker Engine inside that distro, then {distro ? "try starting it again" : "refresh here"}.</p>
          {distro && <p>If Windows cannot find <code>pier_docker</code>, open Pier and check{" "}
            <code>docker context show</code>. Pier stays off at sign-in unless you enable it in Settings.</p>}
          <button onClick={() => open("https://learn.microsoft.com/windows/wsl/install")}>WSL setup guide ↗</button>
          <button onClick={() => open("https://docs.docker.com/engine/install/")}>Docker Engine guide ↗</button>
        </div>
      </section>
    </div>
  );
}

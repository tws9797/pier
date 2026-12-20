import { useI18n } from "./i18n";
import { SetupWizard } from "./SetupWizard";
import { displayError } from "./locale";
import * as api from "./api";

interface PickerProps {
  status: api.Status;
  busy: boolean;
  refreshing: boolean;
  onSwitch: (name: string) => void;
  onRefresh: () => void;
}

export function DistroPicker({ status, busy, refreshing, onSwitch, onRefresh }: PickerProps) {
  const { t, zh } = useI18n();
  return (
    <>
      {status.missingDistro && (
        <p className="setup-warning" role="status">
          {zh ? `Pier 无法访问 ${status.missingDistro}。即使同名发行版已恢复，也请重新选择发行版以恢复 Docker 连接。`
            : `Pier lost access to ${status.missingDistro}. Choose a distro to resume new Docker connections, even if the original name has returned.`}
        </p>
      )}
      <div className="distro-picker">
        {status.distros.length > 0 && (
          <select aria-label={t("WSL distro")} disabled={busy} value={status.distro ?? ""}
            onChange={(e) => onSwitch(e.target.value)}>
            {!status.distro && <option disabled value="">{t("Choose a distro…")}</option>}
            {status.distros.map((d) => <option key={d}>{d}</option>)}
          </select>
        )}
        <button className="btn" disabled={busy} onClick={onRefresh}>
          {refreshing ? t("Refreshing…") : t("Refresh distros")}
        </button>
      </div>
      {status.wsl1.length > 0 && <p className="muted note">{zh ? `不支持以下 WSL 1 发行版，请升级至 WSL 2。${status.wsl1.join("、")}` : `Unavailable on WSL 1 — ${status.wsl1.join(", ")}. Pier requires WSL 2.`}</p>}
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
  const { t, zh } = useI18n();
  const { status, failure, starting, busy, onStart, onRefresh, onError } = props;
  const distro = status?.distro;
  const hasChoices = !!status?.distros.length;
  const open = async (url: string) => {
    try { await api.openInBrowser(url); }
    catch (e) { onError(api.errorText(e)); }
  };
  if (!distro && !status?.missingDistro) {
    return <SetupWizard status={status} busy={busy} failure={failure} onRefresh={onRefresh}
      onSwitch={props.onSwitch} open={open} />;
  }
  return (
    <div className="scroll setup">
      <section>
        <h1>{!status ? t("Could not check WSL") : !hasChoices ? t("No WSL 2 distro found")
          : !distro ? t("Choose a Docker engine") : failure ? (zh ? `无法启动 ${distro} 中的 Docker` : `Could not start Docker in ${distro}`)
          : t("Docker engine is stopped")}</h1>
        {failure && <p className="setup-warning" role="alert">{displayError(failure, zh)}</p>}
        <p>{zh ? (hasChoices
          ? "请选择安装了 Docker Engine 的 WSL 2 发行版。Pier 和通过 Windows 管道建立的新连接将使用该发行版。"
          : "Pier 需要一个已安装 Docker Engine 的 WSL 2 发行版。Docker Desktop 的内部发行版不会显示在此处。")
          : hasChoices ? "Select the WSL 2 distro where you installed Docker Engine. Pier and new Docker connections through its Windows pipe will use this distro."
          : "Pier needs a WSL 2 distro with Docker Engine installed. Docker Desktop’s internal distros are hidden."}</p>
        {status && <DistroPicker {...props} status={status} />}
        {distro && (
          <button className="btn primary" disabled={busy} onClick={onStart}>
            {starting ? t("Starting…") : t("Start engine")}
          </button>
        )}
        {!status && <button className="btn primary" disabled={busy} onClick={onRefresh}>
          {props.refreshing ? t("Checking…") : t("Try again")}
        </button>}
        <div className="setup-help">
          <h2>{hasChoices ? t("Need help connecting?") : t("Set up WSL and Docker")}</h2>
          {zh ? <p>在 PowerShell 中运行 <code>wsl --list --verbose</code>，确认发行版使用 WSL 2，并在其中安装 Docker Engine。然后{distro ? "重新启动引擎" : "刷新发行版列表"}。</p>
            : <p>Run <code>wsl --list --verbose</code> in PowerShell. Check for version 2, install Docker Engine inside that distro, then {distro ? "try starting it again" : "refresh here"}.</p>}
          {distro && (zh ? <p>如果 Windows 找不到 <code>pier_docker</code>，请打开 Pier 并运行 <code>docker context show</code>。默认不会在登录时启动 Pier，可在设置中手动开启。</p>
            : <p>If Windows cannot find <code>pier_docker</code>, open Pier and check{" "}
            <code>docker context show</code>. Pier stays off at sign-in unless you enable it in Settings.</p>)}
          <button onClick={() => open("https://learn.microsoft.com/windows/wsl/install")}>{t("WSL setup guide ↗")}</button>
          <button onClick={() => open("https://docs.docker.com/engine/install/")}>{t("Docker Engine guide ↗")}</button>
        </div>
      </section>
    </div>
  );
}

import { useEffect, useRef, useState } from "react";
import * as api from "./api";
import { WindowsCliSetup } from "./WindowsCliSetup";
import { useI18n } from "./i18n";
import { displayError } from "./locale";

const steps = {
  "": ["", ""],
  wsl: ["Checking WSL 2…", "正在检查 WSL 2…"],
  installWsl: ["Installing WSL. Approve the Windows prompt if asked.", "正在安装 WSL。若 Windows 请求授权，请确认。"],
  download: ["Downloading and verifying Debian 13 slim…", "正在下载并校验精简版 Debian 13…"],
  import: ["Creating the pier-engine disk…", "正在创建 pier-engine 磁盘…"],
  packages: ["Installing Docker Engine and Compose…", "正在安装 Docker Engine 和 Compose…"],
  systemd: ["Waiting for pier-engine to exit before starting systemd…", "正在等待 pier-engine 退出，以便启用 systemd…"],
  verify: ["Starting Docker and checking the connection…", "正在启动 Docker 并验证连接…"],
  restart: ["Reopen Pier after restarting Windows and continue setup.", "请在重启 Windows 后重新打开 Pier，继续配置。"],
  ready: ["Docker is ready.", "Docker 已就绪。"],
};

export function SetupWizard({ status, busy, failure, onRefresh, onSwitch, open }: {
  status: api.Status | null;
  busy: boolean;
  failure: string | null;
  onRefresh: () => void;
  onSwitch: (name: string) => void;
  open: (url: string) => void;
}) {
  const { t, zh } = useI18n();
  const [choice, setChoice] = useState("");
  const [progress, setProgress] = useState<api.SetupProgress>({ phase: "", running: false, error: null });
  const [error, setError] = useState("");
  const request = useRef(0);
  const [cliBusy, setCliBusy] = useState(false);
  const distros = (status?.distros ?? []).filter(name => !progress.resumable || name !== "pier-engine");
  const selected = distros.includes(choice) ? choice : !choice && distros.length === 1 ? distros[0] : "";
  const disabled = busy || progress.running || cliBusy;

  // Reattach to work owned by the desktop process after a window is reopened.
  // Only poll while an installation is actually running.
  useEffect(() => {
    const generation = request.current;
    let active = true;
    let timer: number;
    const read = async () => {
      try {
        const current = await api.setupProgress();
        if (!active || request.current !== generation) return;
        setProgress(current);
        if (current.running) timer = window.setTimeout(read, 800);
      } catch (e) {
        if (active) setError(api.errorText(e));
      }
    };
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [progress.running]);

  const create = async () => {
    if (disabled) return;
    ++request.current;
    setError("");
    setProgress({ phase: "wsl", running: true, error: null });
    try {
      await api.createEngine();
    } catch (e) {
      setError(api.errorText(e));
    } finally {
      ++request.current;
      await api.setupProgress().then(setProgress, () => setProgress({ phase: "", running: false, error: null }));
      onRefresh();
    }
  };

  const problem = error || progress.error || "";
  const conflict = problem.includes("already exists");
  const heading = zh ? "选择 Docker 环境" : "Choose your Docker environment";
  return (
    <div className="scroll setup wizard">
      <section aria-labelledby="welcome">
        <h1 id="welcome">{heading}</h1>
        <p>{zh ? "Pier 默认不随 Windows 启动，也不会切换 Windows 的 Docker 上下文。"
          : "Sign-in startup stays off by default. Setup leaves your Windows Docker context unchanged."}</p>
        <div className="setup-option">
          <h2>{zh ? "复用现有环境" : "Use an existing engine"}</h2>
          {distros.length > 0 ? <>
            <p>{zh ? "选择装有 Docker Engine 的 WSL 2 发行版。保留原有容器、镜像和数据卷。" :
              "Pick a WSL 2 distro with Docker Engine. Keep its containers, images and volumes."}</p>
            <div className="distro-picker">
              <select disabled={disabled} value={selected} aria-label={t("WSL distro")} onChange={e => setChoice(e.target.value)}>
                <option value="" disabled>{t("Choose a distro…")}</option>
                {distros.map(d => <option key={d}>{d}</option>)}
              </select>
              <button className="btn primary" disabled={disabled || !selected} onClick={() => onSwitch(selected)}>
                {zh ? "使用此环境" : "Use this engine"}
              </button>
            </div>
          </> : progress.resumable ? <p>{zh ? "请在下方继续配置 pier-engine。" : "Resume pier-engine setup below."}</p>
          : <p>{status ? t("No WSL 2 distro found") : t("Could not check WSL")}</p>}
          {!!status?.wsl1.length && <p>{zh ? "请升级到 WSL 2" : "Upgrade to WSL 2"} · {status.wsl1.join(", ")}</p>}
          {failure && !progress.running && <p className="setup-warning">{displayError(failure, zh)}</p>}
          <button className="btn small" disabled={disabled} onClick={onRefresh}>{status ? t("Refresh distros") : t("Try again")}</button>
        </div>

        <div className="setup-option">
          <h2>{zh ? "配置独立环境" : "Set up a separate engine"} · <code>pier-engine</code></h2>
          <p id="setup-impact">{zh
            ? "联网下载精简版 Debian 13，在独立的 WSL 2 磁盘中安装 systemd、Docker Engine、Linux CLI 和 Compose。缺少 WSL 时会请求管理员授权，可能需要重启电脑。卸载 Pier 会保留磁盘和数据。"
            : "Download Debian 13 slim and install systemd, Docker Engine, the Linux CLI and Compose on a separate WSL 2 disk. Installing WSL requires administrator approval and may need a restart. Uninstalling Pier keeps this disk and its data."}</p>
          <p>{zh ? "已有环境不会迁移。新建磁盘需要至少 2 GiB 可用空间。" :
            "Existing engines stay in place. A new disk requires at least 2 GiB free."}</p>
          {progress.resumable && !progress.running && <p role="status">{zh
            ? "上次配置未完成。继续时将检查磁盘和注册信息，保留已有数据。"
            : "Setup was interrupted. Pier will check the disk and registration before continuing and preserve existing data."}</p>}
          <button className={"btn" + (distros.length ? "" : " primary")} disabled={disabled}
            aria-describedby="setup-impact" onClick={create}>
            {progress.running ? (zh ? "正在配置…" : "Setting up…") :
              progress.resumable ? (zh ? "继续配置 pier-engine" : "Resume pier-engine setup") :
              problem || progress.phase === "restart" ? (zh ? "重试配置" : "Retry setup") :
              (zh ? "一键配置 pier-engine" : "Set up pier-engine")}
          </button>
          <div role="status" className="setup-progress">
            {!problem && progress.phase && <>{progress.running && <span className="spinner" />}{steps[progress.phase][zh ? 1 : 0]}</>}
          </div>
          {problem && <p role="alert" className="setup-warning">
            {zh ? conflict ? "已有同名发行版或数据目录，未覆盖。可在上方选择现有环境。" :
              "配置未完成。请检查 WSL 2、虚拟化和网络，然后重试。"
              : conflict ? "Choose the existing environment above or check the data directory." :
              "Setup did not finish. Check WSL 2, hardware virtualization and your network, then retry."}
            <br />{displayError(problem, zh)}
          </p>}
        </div>
        <div className="setup-option">
          <h2>{zh ? "Windows 命令行（可选）" : "Windows command line (optional)"}</h2>
          <WindowsCliSetup disabled={disabled} onBusy={setCliBusy} />
        </div>
        <div className="setup-help">
          <button onClick={() => open("https://learn.microsoft.com/windows/wsl/install")}>{t("WSL setup guide ↗")}</button>
          <button onClick={() => open("https://docs.docker.com/engine/install/")}>{t("Docker Engine guide ↗")}</button>
        </div>
      </section>
    </div>
  );
}

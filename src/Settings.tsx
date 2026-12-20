import { useI18n } from "./i18n";
import { displayError, preference, theme } from "./locale";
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
  const { t, zh } = useI18n();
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
      <h2>{t("Memory limit")}</h2>
      <p className="muted">
        {zh ? <>所有 WSL 2 发行版（包括 Docker 所在的发行版）共用此上限。设置保存在 <code>.wslconfig</code> 中，当前运行的虚拟机可能仍使用原上限。</>
          : <>All WSL 2 distros share this limit, including Docker. Pier saves it in <code>.wslconfig</code>. A running virtual machine may still have the previous limit.</>}
      </p>
      <select aria-label={t("Memory limit for WSL")} value={value} disabled={saving} onChange={(e) => change(e.target.value)}>
        <option value="none">{t("WSL default")}{memory.totalGb ? ` (${zh ? "约" : "about"} ${memory.totalGb / 2} GB)` : ""}</option>
        {custom && <option value="custom">{memory.limit}</option>}
        {offered.map((gb) => (
          <option key={gb} value={gb}>
            {gb} GB
          </option>
        ))}
      </select>
      <p className="muted note">
        {changed && (zh ? "已保存。" : "Saved. ")}
        {zh ? "下次启动 WSL 2 虚拟机时生效。Pier 不会中断正在运行的项目。重启 WSL 前请保存工作。"
          : "Changes take effect when the WSL 2 virtual machine next starts. Pier leaves running projects alone. Save your work before restarting WSL."}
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
  const { t, zh } = useI18n();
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
      <h2>{t("Updates")}</h2>
      <label className="option">
        <Check label={t("Check for updates automatically")} checked={status.autoCheckUpdates}
          disabled={busy !== null} onChange={toggleAutomatic} />
        <span>{t("Check for updates automatically")}</span>
      </label>
      <p className="muted">
        {zh ? "默认关闭。启用后，Pier 会立即检查 GitHub，之后每次打开窗口时检查。运行期间会保留 24 小时内的成功检查结果，由你决定何时安装。"
          : "Off by default. When enabled, Pier checks GitHub now and when you open the window. Successful checks are cached for 24 hours while Pier runs. You choose when to install."}
      </p>
      <p className="muted">
        {zh ? "当前版本为 Pier " : "This is Pier "}{update?.current ?? status.appVersion}{zh ? "。" : ". "}
        {update?.available ? (zh ? `有新版本 ${update.available}。` : `Version ${update.available} is available.`) : update && t("It is the newest version.")}
      </p>
      {props.error && <p className="setup-warning" role="alert">{displayError(props.error, zh)}</p>}
      <button className="btn" disabled={busy !== null} onClick={check}>
        {busy === "checking" ? t("Looking…") : t("Look for updates now")}
      </button>
      {update?.available && (
        <>
          <button className="btn primary" disabled={busy !== null || pulling || props.working} onClick={install}>
            {busy === "installing" ? t("Installing…") : zh ? `安装 ${update.available} 并重启` : `Install ${update.available} and restart`}
          </button>
          {(pulling || props.working) && <p className="note" role="status">
            {pulling ? t("Wait for the image pull to finish or cancel it in Images before updating.") :
              t("Wait for the current Docker operation to finish before updating.")}
          </p>}
          <p className="muted note">
            {zh ? "安装时 Pier 会退出，完成后自动重启。如果只有 Pier 让此发行版保持运行，WSL 可能在更新期间将其关闭，导致容器停止。"
              : "Pier closes during installation and restarts afterwards. If only Pier is keeping the distro awake, WSL may shut it down and stop its containers."}
          </p>
        </>
      )}
    </section>
  );
}

export type UpdateAction = "checking" | "installing" | "saving" | null;

function Diagnostics() {
  const { t, zh, locale } = useI18n();
  const [history, setHistory] = useState<Session[]>([]);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState(0);
  const [copy, setCopy] = useState<"Copied" | "Could not copy session" | "">("");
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
      <h2>{t("Diagnostics")}</h2>
      <p className="muted">
        {zh ? "Pier 仅在本机保留最近 20 次会话（含本次），不会自动上传。"
          : "Pier keeps the last 20 sessions on this PC, including the current one. Nothing is sent automatically."}
      </p>
      {failed ? <p className="setup-warning">{t("Local session history is unavailable.")}</p> :
        !session ? <p className="muted">{t("No previous sessions recorded.")}</p> : (
          <>
            <select aria-label={t("Previous session")} value={selected} onChange={(event) => {
              setSelected(Number(event.target.value));
              setCopy("");
            }}>
              {history.map((s, i) => (
                <option key={i} value={i}>
                  {new Date(s.startedAt).toLocaleString(locale)} · {s.version}{needsAttention(s) && t(" · Check exit")}
                </option>
              ))}
            </select>
            <p className={needsAttention(session) ? "note setup-warning" : "note"}>{exitSummary(session, zh)}</p>
            <p className="muted">
              {session.outcome === "interrupted" ? t("Last seen") : t("Recorded")} {new Date(session.lastSeenAt).toLocaleString(locale)}
              {" · PID "}{session.pid} · {session.hidden ? t("Started in tray") : t("Started with window")}
            </p>
            <button className="btn" onClick={async () => {
              try {
                await navigator.clipboard.writeText(JSON.stringify(session, null, 2));
                setCopy("Copied");
              } catch {
                setCopy("Could not copy session");
              }
            }}>{t("Copy session details")}</button>{" "}
            <span className="muted" role="status">{copy && t(copy)}</span>
          </>
        )}
    </section>
  );
}

export function DisplaySettings({ onError }: { onError: (message: string) => void }) {
  const { t, zh, language, appearance, saving, setLanguage, setTheme } = useI18n();
  const failed = (e: unknown) => onError((zh ? "无法保存显示设置。" : "Could not save display settings. ") + api.errorText(e));
  return (
    <section className="display-options" aria-label={t("Appearance")}>
      <label>
        {t("Language")} / {zh ? "Language" : "语言"}
        <select value={language} disabled={saving} onChange={e => void setLanguage(preference(e.target.value)).catch(failed)}>
          <option value="system">{t("System default")}</option>
          <option value="zh" lang="zh-CN">简体中文</option>
          <option value="en" lang="en">English</option>
        </select>
      </label>
      <label>
        {t("Theme")}
        <select value={appearance} onChange={e => {
          try { setTheme(theme(e.target.value)); } catch (err) { failed(err); }
        }}>
          <option value="system">{t("System default")}</option>
          <option value="light">{t("Light")}</option>
          <option value="dark">{t("Dark")}</option>
        </select>
      </label>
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
  const { t, zh } = useI18n();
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
        <h1>{t("Settings")}</h1>
      </header>
      <div className="scroll settings">
        <DisplaySettings onError={onError} />
        <section>
          <h2>{t("WSL distro")}</h2>
          <p className="muted">{status.distros.length
            ? t("Switching changes the engine for Pier and new connections through its Windows pipe. The previous engine can keep running.")
            : t("No WSL 2 distro found. Open Containers for setup instructions.")}</p>
          <DistroPicker {...props} status={status} />
        </section>

        <section>
          <h2>{t("Use docker from Windows")}</h2>
          <p className="muted">
            {zh ? "Pier 运行时，PowerShell、docker.exe 和编辑器可通过 Windows 命名管道连接引擎。"
              : "While Pier is running, PowerShell, docker.exe and editors can connect to the engine through a named pipe. "}
            {context?.cli === false
              ? t("docker.exe was not found on PATH, and Pier does not include one. Install it (winget install Docker.DockerCLI), then run this:")
              : ""}
            {context?.cli &&
              context.active &&
              (zh ? `Windows 的 docker 命令当前通过 Pier 运行。切换回去将恢复“${context.previous ?? "default"}”上下文。` : `docker commands on Windows go to Pier now. Switching back returns them to the "${context.previous ?? "default"}" context.`)}
            {context?.cli &&
              !context.active &&
              (context.current
                ? (zh ? `Windows 的 docker 命令当前使用“${context.current}”上下文。` : `docker commands on Windows go to the "${context.current}" context now.`)
                : t("docker commands on Windows do not go to Pier yet."))}
          </p>
          {context?.cli ? (
            <button className="btn" disabled={switching || (!context.active && !status.distro)} onClick={() => switchContext(!context.active)}>
              {context.active ? t("Stop using Pier for docker commands") : t("Use Pier for docker commands")}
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
                  }, () => onError(zh ? "复制失败，请手动复制命令。" : "Could not copy. Select the command and press Ctrl+C."))
                }
              >
                {copied ? t("Copied") : t("Copy")}
              </button>
            </div>
          )}
        </section>

        <section>
          <h2>{t("Start-up")}</h2>
          <label className="option">
            <Check
              label={t("Start when I sign in to Windows")}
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
            <span>{t("Start when I sign in to Windows")}</span>
          </label>
          <p className="muted">
            {zh ? "默认关闭。启用后，登录时 Pier 会进入托盘，只检查引擎状态，不启动 Docker。切换 Docker 上下文不会开启自启动。"
              : "Off by default. When enabled, Pier opens in the tray at sign-in and checks for a running engine without starting Docker. Changing the Docker context leaves this setting alone."}
          </p>
        </section>

        <section>
          <h2>{t("When idle")}</h2>
          <label className="option">
            <Check
              label={t("Keep the engine running when idle")}
              checked={status.keepRunning}
              onChange={() =>
                api
                  .setKeepRunning(!status.keepRunning)
                  .catch((err) => props.onError(api.errorText(err)))
                  // Read the setting back either way: if it could not be saved it was not applied.
                  .finally(props.onChanged)
              }
            />
            <span>{t("Keep the engine running when nothing is using it")}</span>
          </label>
          <p className="muted">
            {status.keepRunning
              ? zh ? `在你停止引擎之前，Pier 会让 ${status.distro ?? "发行版"} 保持运行，docker 命令无需等待唤醒。`
                : `Pier keeps ${status.distro ?? "the distro"} awake until you stop the engine.`
              : zh ? `关闭窗口后，如果连续 5 分钟没有容器运行，也没有 docker 命令连接，Pier 会释放对 ${status.distro ?? "发行版"} 的占用。没有其他程序使用时，WSL 会将其关闭以释放内存。下次打开窗口或运行 docker 命令时会自动唤醒。`
                : `After 5 minutes with this window closed, no containers running and no docker command connected, Pier lets go of ${status.distro ?? "the distro"}. WSL shuts it down once nothing else is using it. The next docker command or opening this window starts it again.`}
          </p>
          {!status.keepRunning && (
            <p className="muted">
              {zh ? "Pier 不会主动停止 Docker，以免打断在发行版终端中运行的构建或拉取任务。如果发行版未使用 systemd，Docker 运行时 WSL 无法将其关闭。此时可手动停止引擎。"
                : "Pier never stops Docker by itself, so builds or pulls started inside the distro can finish. Without systemd, use Stop engine to let WSL release memory."}
            </p>
          )}
        </section>

        <MemoryLimit onError={onError} />

        <section>
          <h2>{t("Free memory")}</h2>
          <p className="muted">
            {zh ? `停止 Docker 并关闭 ${status.distro ?? "发行版"}，将内存归还给 Windows。这也会停止该发行版中的其他所有进程。`
              : `Stops Docker and shuts the distro down to return its memory to Windows. Anything else running in ${status.distro ?? "the distro"} is stopped too.`}
          </p>
          <button className="btn" disabled={props.busy || !status.distroRunning} onClick={props.onShutdown}>
            {t("Stop engine and shut down distro")}
          </button>
        </section>

        {props.updates}
        <Diagnostics />
      </div>
    </div>
  );
}

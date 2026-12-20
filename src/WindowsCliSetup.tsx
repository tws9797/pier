import { useState } from "react";
import * as api from "./api";
import { useI18n } from "./i18n";
import { displayError } from "./locale";

export function WindowsCliSetup({ disabled, onBusy, onReady }: {
  disabled: boolean;
  onBusy: (busy: boolean) => void;
  onReady?: (context: api.DockerContext) => void;
}) {
  const { zh } = useI18n();
  const [phase, setPhase] = useState<"idle" | "busy" | "done" | "failed">("idle");
  const [error, setError] = useState("");
  const install = async () => {
    setPhase("busy");
    onBusy(true);
    try {
      const result = await api.setupWindowsCli();
      onReady?.(result);
      setPhase("done");
    } catch (e) {
      setError(api.errorText(e));
      setPhase("failed");
    } finally {
      onBusy(false);
    }
  };
  return <>
    <p className="muted">{zh
      ? "复用现有工具，按需下载 Docker CLI、Compose 和 Buildx。新装的 CLI 会加入用户 PATH。创建 pier 上下文，保留当前默认环境。"
      : "Reuse installed tools and download missing Docker CLI, Compose and Buildx components. A new CLI is added to your user PATH. Create the pier context and keep your current default."}</p>
    {phase !== "done" && <button className="btn" disabled={disabled || phase === "busy"} onClick={install}>
      {phase === "busy" ? (zh ? "正在检查、下载并校验…" : "Checking, downloading and verifying…") :
        phase === "failed" ? (zh ? "重试配置 Windows CLI" : "Retry Windows CLI setup") :
        (zh ? "一键配置 Windows CLI" : "Set up Windows CLI")}
    </button>}
    <div className="setup-progress" role="status">
      {phase === "done" && <>
        {zh ? "配置完成。选好引擎后，在新开的 PowerShell 中运行 " :
          "Ready. After choosing an engine, open a new PowerShell window and run "}
        <code>docker --context pier ps</code>
      </>}
    </div>
    {phase === "failed" && <p role="alert" className="setup-warning">{displayError(error, zh)}</p>}
  </>;
}

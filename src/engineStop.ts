import type { Container, Status } from "./api";

export const isActive = (c: Pick<Container, "State">) => ["running", "restarting", "paused"].includes(c.State);

/** Only a fresh, complete idle result permits a stop without confirmation. */
export function stopWarning(
  status: Pick<Status, "connections"> | null,
  containers: Pick<Container, "State">[] | null,
  working: boolean,
  zh = false,
): string | null {
  if (!status || !Number.isInteger(status.connections) || status.connections < 0 || !containers ||
      containers.some((c) => !isActive(c) && !["created", "exited", "dead"].includes(c.State))) {
    return zh ? "无法确认 Docker 是否空闲。停止引擎可能中断正在进行的工作。" : "Pier could not verify whether Docker is idle. Stopping it may interrupt work.";
  }
  const active = containers.filter(isActive).length;
  const warnings = [];
  if (active) warnings.push(zh ? `可能会停止 ${active} 个活动容器。` : `${active} active container${active === 1 ? "" : "s"} may stop.`);
  if (working) warnings.push(zh ? "Pier 中正在进行的操作可能会中断。" : "An operation in Pier may be interrupted.");
  if (status.connections) warnings.push(zh ? "通过 Pier 连接的 Windows 工具将断开连接。" : "Windows tools connected through Pier will be disconnected.");
  return warnings.join(zh ? "" : " ") || null;
}

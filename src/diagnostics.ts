/** Completed sessions, newest first. All times are Unix milliseconds. */
export type Session = {
  version: string;
  pid: number;
  hidden: boolean;
  startedAt: number;
  lastSeenAt: number;
} & (
  | { outcome: "panic"; source: string | null; mainThread: boolean }
  | { outcome: "interrupted" }
  | { outcome: "exit"; code: number | null }
  | { outcome: "update" }
);

export function needsAttention(session: Session) {
  return session.outcome === "panic" || session.outcome === "interrupted" ||
    (session.outcome === "exit" && session.code !== null && session.code !== 0);
}

export function exitSummary(s: Session, zh = false) {
  if (zh) {
    switch (s.outcome) {
      case "panic": return `${s.mainThread ? "主线程" : "工作线程"}发生 Rust panic${s.source ? "，位置 " + s.source : ""}`;
      case "interrupted": return "缺少退出记录。Pier 可能被强制关闭，或未能保存最后一次记录。";
      case "exit": return s.code === null ? "Pier 已退出" : `Pier 已退出，退出码为 ${s.code}`;
      case "update": return "Pier 已退出以安装更新";
    }
  }
  switch (s.outcome) {
    case "panic":
      return `Rust panic on the ${s.mainThread ? "main thread" : "worker thread"}${s.source ? " at " + s.source : ""}`;
    case "interrupted":
      return "No exit record. Pier may have been forced to close or unable to save its last record.";
    case "exit":
      return s.code === null ? "Pier exited" : `Pier exited with code ${s.code}`;
    case "update":
      return "Pier exited to install an update";
  }
}

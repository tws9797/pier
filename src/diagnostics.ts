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

export function exitSummary(s: Session) {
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

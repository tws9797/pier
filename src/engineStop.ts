import type { Container, Status } from "./api";

export const isActive = (c: Pick<Container, "State">) => ["running", "restarting", "paused"].includes(c.State);

/** Only a fresh, complete idle result permits a stop without confirmation. */
export function stopWarning(
  status: Pick<Status, "connections"> | null,
  containers: Pick<Container, "State">[] | null,
  working: boolean,
): string | null {
  if (!status || !Number.isInteger(status.connections) || status.connections < 0 || !containers ||
      containers.some((c) => !isActive(c) && !["created", "exited", "dead"].includes(c.State))) {
    return "Pier could not verify whether Docker is idle. Stopping it may interrupt work.";
  }
  const active = containers.filter(isActive).length;
  const warnings = [];
  if (active) warnings.push(`${active} active container${active === 1 ? "" : "s"} may stop.`);
  if (working) warnings.push("An operation in Pier may be interrupted.");
  if (status.connections) warnings.push("Windows tools connected through Pier will be disconnected.");
  return warnings.join(" ") || null;
}

import type { Container } from "./api";

/** In memory for this window only. Never retain log output, revealed
 * Inspect data, pending actions or confirmations when reconnecting. */
export type Panel = { id: string; tab: "logs" | "inspect"; find: string };
export type ContainerView = { query: string; panel: Panel | null };

export function restoreView(saved: ContainerView | undefined, rows: Pick<Container, "Id">[]): ContainerView {
  const panel = saved?.panel;
  return {
    query: saved?.query ?? "",
    panel: panel && rows.some((row) => row.Id === panel.id) ? panel : null,
  };
}

export function selectContainer(view: ContainerView, id: string | null): ContainerView {
  return { ...view, panel: id ? { id, tab: "logs", find: "" } : null };
}

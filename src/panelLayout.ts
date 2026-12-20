export type LogsDock = "bottom" | "right";
export interface LogsLayout {
  dock: LogsDock;
  bottom: number;
  right: number;
}

export const DEFAULT_LOGS_LAYOUT: LogsLayout = { dock: "bottom", bottom: 300, right: 460 };

// Bounds are in CSS pixels. Moving between displays must never replace the
// user's preferred size or side with a temporary, constrained position.
export function panelBounds(layout: LogsLayout, width: number, height: number) {
  const canDockRight = width >= 320 + 280;
  const dock = canDockRight && layout.dock === "right" ? "right" : "bottom";
  const min = dock === "right" ? 280 : 128;
  const max = Math.max(min, dock === "right" ? width - 320 : height - Math.min(120, Math.floor(height / 3)));
  const clamp = (value: number) => Math.min(max, Math.max(min, Math.round(value)));
  const size = clamp(Number.isFinite(layout[dock]) ? layout[dock] : DEFAULT_LOGS_LAYOUT[dock]);
  return { canDockRight, dock, size, min, max, clamp } as const;
}

export function resizeByKey(key: string, bounds: ReturnType<typeof panelBounds>) {
  const { dock, size, min, max, clamp } = bounds;
  if (key === "Home") return min;
  if (key === "End") return max;
  if (key === "Enter") return DEFAULT_LOGS_LAYOUT[dock];
  // The divider sits at the top or left edge of the pane.
  if (key === (dock === "right" ? "ArrowLeft" : "ArrowUp")) return clamp(size + 16);
  if (key === (dock === "right" ? "ArrowRight" : "ArrowDown")) return clamp(size - 16);
  return null;
}

export function tabByKey(key: string, current: "logs" | "inspect") {
  if (key === "Home") return "logs";
  if (key === "End") return "inspect";
  if (key === "ArrowLeft" || key === "ArrowRight") return current === "logs" ? "inspect" : "logs";
  return null;
}

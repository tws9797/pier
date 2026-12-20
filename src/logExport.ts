import type { Block } from "./ansi";

// Use the retained text, not the rendered line boxes. A block boundary
// can be in the middle of a very long line.
export function logText(blocks: Block[], selected?: string) {
  const text = selected ?? blocks.map((block) => block.runs.map((r) => r.text).join("")).join("");
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

export function logFilename(title: string, date: Date) {
  const name = title.replace(/[^a-z0-9_.-]+/gi, "-").slice(0, 72);
  return ["pier", name, date.toISOString().replace(/[:.]/g, "-")].join("-") + ".log";
}

export function downloadLog(title: string, text: string) {
  const link = document.createElement("a");
  link.download = logFilename(title, new Date());
  link.href = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  try {
    link.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  }
}

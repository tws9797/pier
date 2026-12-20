import { useI18n } from "./i18n";
import { displayError, pullResult } from "./locale";
import { useState, useSyncExternalStore } from "react";
import * as api from "./api";
import { formatBytes } from "./ui";

/**
 * The pull in progress, if any. It lives outside the Images page so that
 * looking at another page and coming back finds it still there: the pull
 * itself goes on in the backend either way.
 */
interface Running {
  distro: string;
  image: string;
  progress: api.PullProgress | null;
  cancel: () => void;
}
let running: Running | null = null;
const watchers = new Set<() => void>();
const set = (next: Running | null) => {
  running = next;
  watchers.forEach((w) => w());
};
const watch = (w: () => void) => {
  watchers.add(w);
  return () => void watchers.delete(w);
};

type Run = (action: () => Promise<unknown>) => Promise<void>;

type Draft = { image: string; error?: string; result?: string };

/** In-memory only. Editing a name in one distro must never prefill another. */
export function usePullDraft(distro: string | null) {
  const [drafts, setDrafts] = useState(new Map<string, Draft>());
  const update = (next: Draft | null) => {
    if (!distro) return;
    setDrafts((prev) => {
      const copy = new Map(prev);
      if (next) copy.set(distro, next);
      else copy.delete(distro);
      return copy;
    });
  };
  return { draft: distro ? drafts.get(distro) : undefined, update };
}

export type PullForm = ReturnType<typeof usePullDraft>;

/** Starts a pull. `run` shows the reason if it fails and reloads the lists either way. */
function start(distro: string, image: string, run: Run, update: PullForm["update"], zh: boolean) {
  if (running) return;
  // The backend hands back the means to cancel at once, before Docker or the
  // registry has answered. A Cancel pressed in the instant before that is
  // remembered and carried out when it arrives.
  let cancelled = false;
  const cancel = () => { cancelled = true; };
  set({ distro, image: image.replace(/^docker pull /, "").trim(), progress: null, cancel });
  return run(async () => {
    let active = true;
    try {
      const pull = await api.pullImage(distro, image, (progress) => active && running && set({ ...running, progress }));
      if (cancelled) pull.cancel();
      else if (running) set({ ...running, cancel: pull.cancel });
      const result = await pull.finished;
      update({ image: "", result });
    } catch (e) {
      if (cancelled || e === "Cancelled") update({ image });
      else {
        update({ image, error: api.errorText(e) });
        throw zh ? `无法拉取 ${image}。${displayError(api.errorText(e), zh)}` : `Could not pull ${image}: ${api.errorText(e)}`;
      }
    } finally {
      active = false;
      set(null);
    }
  });
}

function describe(p: api.PullProgress, zh: boolean) {
  const layers = zh ? `已完成 ${p.done}/${p.layers} 层` : `${p.done} of ${p.layers} layers`;
  return p.total > 0 ? `${layers} · ${formatBytes(p.received)} / ${formatBytes(p.total)}` : layers;
}

/**
 * The strip under the Images toolbar: a box to type an image name into, or
 * the progress of the pull that is running.
 */
export function PullBar({ distro, run, form }: { distro: string; run: Run; form: PullForm }) {
  const { t, zh } = useI18n();
  const pull = useSyncExternalStore(watch, () => running);
  const { draft, update } = form;
  const image = draft?.image ?? "";

  if (pull) {
    const p = pull.progress;
    const share = p && p.total > 0 ? p.received / p.total : 0;
    return (
      <div className="pull">
        <div className="pull-text">
          <span className="pull-name">{zh ? "正在拉取" : "Pulling"} {pull.image}</span>
          <span className="muted">{pull.distro === distro
            ? p?.layers ? describe(p, zh) : t("Asking the registry…")
            : zh ? `目标发行版 ${pull.distro}` : `into ${pull.distro}`}</span>
        </div>
        <div className="pull-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}>
          <div style={{ width: `${share * 100}%` }} />
        </div>
        <button className="btn small" onClick={pull.cancel}>
          {t("Cancel")}
        </button>
      </div>
    );
  }

  if (draft?.result) return (
    <div className="pull" role="status">
      <span className="pull-name" title={draft.result}>{pullResult(draft.result, zh)}</span>
      <span className="spacer" />
      <button className="btn small" onClick={() => update(null)}>{t("Dismiss")}</button>
    </div>
  );
  return (
    <>
    <form
      className="pull"
      onSubmit={(e) => {
        e.preventDefault();
        if (image.trim()) void start(distro, image.trim(), run, update, zh);
      }}
    >
      <input
        autoFocus
        spellCheck={false}
        placeholder={t("Image to pull, for example nginx:alpine")}
        aria-label={t("Image to pull")}
        value={image}
        onChange={(e) => update({ image: e.target.value })}
        onKeyDown={(e) => e.key === "Escape" && update(null)}
      />
      <button className="btn small primary" disabled={!image.trim()}>
        {t("Pull")}
      </button>
      <button type="button" className="btn small" onClick={() => update(null)}>
        {t("Close")}
      </button>
    </form>
    {draft?.error && <div className="pull-error">{displayError(draft.error, zh)}</div>}
    </>
  );
}

/** True while a pull is running, so the page can keep the strip open. */
export const usePulling = () => useSyncExternalStore(watch, () => running !== null);

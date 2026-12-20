import { useI18n } from "./i18n";
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import * as api from "./api";
import { diskSize, useDiskUsage } from "./UsagePanel";
import { matchingImages, matchingVolumes, moveRow } from "./resourceList";
import type { Container, Image, Volume } from "./api";
import { PullBar, usePulling, type PullForm } from "./Pull";
import { Check, ConfirmButton, ConfirmTextButton, Empty, formatBytes, timeAgo, useSelection } from "./ui";

type Run = (action: () => Promise<unknown>) => Promise<void>;
type Selection = ReturnType<typeof useSelection>;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function useFilteredList(ids: string[], query: string, change: (value: string) => void, noun: "images" | "volumes") {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const tabStop = cursor && ids.includes(cursor) ? cursor : ids[0];
  // Selection (including Shift and select-all) is scoped to visible rows.
  const selection = useSelection(ids);
  useEffect(() => {
    const key = (e: globalThis.KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "f") return;
      if (!input.current || input.current.closest("[inert]") || document.querySelector("dialog[open]")) return;
      e.preventDefault();
      input.current.focus();
      input.current.select();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const reset = () => { change(""); input.current?.focus(); };
  const row = (id: string) => ({
    onFocus: () => setCursor(id),
    onClick: (e: MouseEvent<HTMLDivElement>) => {
      e.currentTarget.querySelector<HTMLInputElement>(".check")?.focus();
      selection.toggle(id, e.shiftKey);
    },
  });
  const checkbox = (id: string) => ({
    tabIndex: tabStop === id ? 0 : -1,
    onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
      const to = moveRow(e.key, ids.indexOf(id), ids.length);
      if (to !== null) {
        e.preventDefault();
        list.current?.querySelectorAll<HTMLElement>(".row .check")[to]?.focus();
      } else if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        if (!e.repeat) selection.toggle(id, e.shiftKey);
      } else if (e.key === "Escape") {
        if (selection.selected.size) selection.clear();
        else reset();
      }
    },
  });
  const placeholder = t(noun === "images" ? "Filter images" : "Filter volumes");
  const filter = (
    <input type="search" className="search" ref={input} value={query} spellCheck={false}
      aria-label={placeholder} aria-keyshortcuts="Control+F" placeholder={placeholder} title={t("Ctrl+F to filter. Down arrow for the list.")}
      onChange={(e) => change(e.target.value)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "ArrowDown" || (e.key === "Escape" && !query)) {
          e.preventDefault();
          list.current?.querySelector<HTMLElement>(".row .check[tabindex='0']")?.focus();
        } else if (e.key === "Escape") reset();
      }} />
  );
  const empty = query.trim() && !ids.length && (
    <Empty title={t(noun === "images" ? "No matching images" : "No matching volumes")}><button className="btn" onClick={reset}>{t("Clear filter")}</button></Empty>
  );
  return { selection, row, checkbox, list, filter, empty };
}

/**
 * The right-hand side of a list toolbar: "Remove unused" normally, and the
 * bulk delete for the ticked rows once any are ticked.
 */
function BulkActions(props: {
  selection: Selection;
  noun: "image" | "volume";
  removing: boolean;
  remove: (id: string) => Promise<unknown>;
  run: Run;
  prune: React.ReactNode;
}) {
  const { t, zh } = useI18n();
  const { selection, noun } = props;
  const resource = noun === "image" ? "镜像" : "数据卷";
  if (props.removing) {
    return <button className="btn" disabled><span className="spinner" />{zh ? `正在删除${resource}…` : `Removing ${noun}s…`}</button>;
  }
  const count = selection.selected.size;
  if (count === 0) return <>{props.prune}</>;
  return (
    <>
      <button className="btn" onClick={selection.clear}>
        {t("Clear selection")}
      </button>
      <ConfirmTextButton
        key="bulk"
        targets={[...selection.selected]}
        text={zh ? `删除 ${count} 个${resource}` : `Delete ${plural(count, noun)}`}
        confirmText={zh ? `确认删除 ${count} 个${resource}` : `Click again to delete ${plural(count, noun)}`}
        onConfirm={() => props.run(() => api.runEach([...selection.selected], props.remove, "could not be deleted"))}
      />
    </>
  );
}

// `distro` is the one these rows were loaded from; every action names it, and
// the backend refuses the action if another distro has been selected since.

export function Images({ distro, images, run, form, removing, remove }: {
  distro: string; images: Image[]; run: Run; form: PullForm; removing: boolean; remove: Run;
}) {
  const { t, zh } = useI18n();
  const [query, setQuery] = useState("");
  const sorted = matchingImages(images, query, zh ? "未标记" : undefined);
  const disk = useDiskUsage(distro);
  if (disk.largest) sorted.sort((a, b) => b.image.Size - a.image.Size);
  const unused = images.filter((i) => i.Containers === 0).map((i) => i.Id);
  const { selection, row, checkbox, list, filter, empty } = useFilteredList(sorted.map(({ image }) => image.Id), query, setQuery, "images");
  // The strip is open while the user is typing a name, and for as long as a
  // pull runs, whichever page it was started from.
  const pulling = usePulling();

  return (
    <div className="pane">
      <header className="toolbar resource-tools">
        <Check
          label={t("Select all visible images")}
          disabled={removing || !sorted.length}
          checked={selection.all}
          partial={selection.some}
          onChange={selection.toggleAll}
        />
        <h1>{t("Images")}</h1>
        <span className="muted">
          {selection.selected.size > 0
            ? zh ? `已选 ${selection.selected.size}/${sorted.length}` : `${selection.selected.size} of ${sorted.length} selected`
            : query.trim() ? `${sorted.length}${zh ? "/" : " of "}${images.length}`
            : zh ? `${images.length} 个镜像` : plural(images.length, "image")}
        </span>
        {filter}
        <div className="resource-actions">
          {!removing && !pulling && (!form.draft || form.draft.result) && (
            <button className="btn" onClick={() => form.update({ image: "" })}>
              {t("Pull image")}
            </button>
          )}
          <BulkActions
            removing={removing}
            selection={selection}
            noun="image"
            remove={(id) => api.removeImage(distro, id)}
            run={remove}
            prune={
              !query.trim() && <ConfirmTextButton
                key="prune"
                targets={unused}
                text={`${t("Remove unused")}${unused.length ? ` (${unused.length})` : ""}`}
                confirmText={t("Delete all unused images")}
                disabled={pulling || !unused.length}
                onConfirm={() => remove(() => api.pruneImages(distro))}
              />
            }
          />
        </div>
      </header>
      {(pulling || (!removing && form.draft)) && <PullBar distro={distro} run={run} form={form} />}
      {disk.panel}
      <div className="scroll" ref={list} inert={removing}>
        {images.length === 0 && <Empty title={t("No images")} hint={t("Pulled and built images appear here.")} />}
        {images.length > 0 && empty}
        {sorted.map(({ image: img, tag }) => {
          const ticked = selection.selected.has(img.Id);
          return (
            <div
              key={img.Id}
              className={"row pick" + (ticked ? " selected" : "")}
              {...row(img.Id)}
            >
              <Check {...checkbox(img.Id)} label={`${zh ? "选择" : "Select"} ${tag}`} checked={ticked} onChange={(shift) => selection.toggle(img.Id, shift)} />
              <div className="row-main">
                <div className="row-title">{tag}</div>
                <div className="row-sub mono">{img.Id.replace("sha256:", "").slice(0, 12)}</div>
              </div>
              {img.Containers > 0 && <span className="badge">{t("in use")}</span>}
              <div className="cell muted">{timeAgo(new Date(img.Created * 1000), zh)}</div>
              <div className="cell num">{formatBytes(img.Size)}</div>
              <div className="row-actions">
                <ConfirmButton label={`${t("Delete image")} · ${tag}`} onConfirm={() => remove(() => api.removeImage(distro, img.Id))} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function Volumes(props: { distro: string; volumes: Volume[]; containers: Container[]; run: Run; removing: boolean }) {
  const { t, zh } = useI18n();
  const { distro, volumes, containers, run, removing } = props;
  const [query, setQuery] = useState("");
  const sorted = matchingVolumes(volumes, containers, query);
  const disk = useDiskUsage(distro);
  const size = (v: Volume) => disk.sizes?.get(v.Name);
  if (disk.largest) sorted.sort((a, b) => (size(b.volume) ?? -1) - (size(a.volume) ?? -1));
  const { selection, row, checkbox, list, filter, empty } = useFilteredList(sorted.map(({ volume }) => volume.Name), query, setQuery, "volumes");

  return (
    <div className="pane">
      <header className="toolbar resource-tools">
        <Check
          label={t("Select all visible volumes")}
          disabled={removing || !sorted.length}
          checked={selection.all}
          partial={selection.some}
          onChange={selection.toggleAll}
        />
        <h1>{t("Volumes")}</h1>
        <span className="muted">
          {selection.selected.size > 0
            ? zh ? `已选 ${selection.selected.size}/${sorted.length}` : `${selection.selected.size} of ${sorted.length} selected`
            : query.trim() ? `${sorted.length}${zh ? "/" : " of "}${volumes.length}`
            : zh ? `${volumes.length} 个数据卷` : plural(volumes.length, "volume")}
        </span>
        {filter}
        <div className="resource-actions">
          <BulkActions
            removing={removing}
            selection={selection}
            noun="volume"
            remove={(name) => api.removeVolume(distro, name)}
            run={run}
            prune={
              !query.trim() && <ConfirmTextButton
                key="prune"
                targets={sorted.map(({ volume }) => volume.Name)}
                text={t("Remove unused")}
                confirmText={t("Delete all unused volumes and data")}
                disabled={volumes.length === 0}
                onConfirm={() => run(() => api.pruneVolumes(distro))}
              />
            }
          />
        </div>
      </header>
      {disk.panel}
      <div className="scroll" ref={list} inert={removing}>
        {volumes.length === 0 && <Empty title={t("No volumes")} hint={t("Named volumes created by your containers appear here.")} />}
        {volumes.length > 0 && empty}
        {sorted.map(({ volume: v, owner }) => {
          const ticked = selection.selected.has(v.Name);
          return (
            <div
              key={v.Name}
              className={"row pick" + (ticked ? " selected" : "")}
              {...row(v.Name)}
            >
              <Check {...checkbox(v.Name)} label={`${zh ? "选择" : "Select"} ${v.Name}`} checked={ticked} onChange={(shift) => selection.toggle(v.Name, shift)} />
              <div className="row-main">
                <div className="row-title">{v.Name}</div>
                <div className="row-sub">{owner ? `${owner} · ${v.Driver}` : v.Driver}</div>
              </div>
              <div className="cell muted">{v.CreatedAt ? timeAgo(new Date(v.CreatedAt), zh) : ""}</div>
              {disk.sizes && <div className="cell num">{diskSize(size(v))}</div>}
              <div className="row-actions">
                <ConfirmButton label={`${t("Delete volume")} · ${v.Name}`} onConfirm={() => run(() => api.removeVolume(distro, v.Name))} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

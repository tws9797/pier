import { useI18n } from "./i18n";
import { displayError } from "./locale";
import { useState } from "react";
import * as api from "./api";
import { diskUsage, type DockerDiskUsage } from "./diskUsage";
import { formatBytes } from "./ui";

export function diskSize(bytes: number | null | undefined) {
  return bytes == null ? "—" : bytes < 1000 ? bytes + " B" : formatBytes(bytes);
}

// Mounted per resource view and distro. Fetch only on an explicit request:
// Docker may have to walk every volume to measure its contents.
export function useDiskUsage(distro: string) {
  const { t, zh, locale } = useI18n();
  const [sample, setSample] = useState<(ReturnType<typeof diskUsage> & { at: string }) | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [largest, setLargest] = useState(false);

  async function measure() {
    setError("");
    setLoading(true);
    try {
      const df = await api.docker<DockerDiskUsage>(distro, "GET", "/system/df");
      setSample({ ...diskUsage(df), at: new Date().toLocaleTimeString(locale) });
    } catch (e) {
      setError(api.errorText(e));
    } finally {
      setLoading(false);
    }
  }

  const panel = (
    <section className="disk" aria-label={t("Disk usage")}>
      <div className="disk-head">
        <button className="btn small" disabled={loading} onClick={measure}>
          {loading ? t("Measuring…") : sample ? t("Refresh usage") : t("Disk usage")}
        </button>
        <span className="muted" role="status">
          {sample ? `${zh ? "全部资源" : "All resources"} · ${sample.at}` : t("Includes volume sizes. May take a while.")}
        </span>
        {sample && <>
          <span className="spacer" />
          <label><input type="checkbox" checked={largest} onChange={e => setLargest(e.target.checked)} /> {t("Largest first")}</label>
          <button className="btn small" disabled={loading} onClick={() => {
            setSample(null); setError(""); setLargest(false);
          }}>{t("Hide")}</button>
        </>}
      </div>
      {error && <div role="alert">{t("Could not measure disk usage.")} {displayError(error, zh)}</div>}
      {sample && <table>
        <thead><tr>
          <th scope="col">{t("Disk usage")}</th>
          {sample.rows.map(r => <th scope="col" key={r.name}>{t(r.name)}</th>)}
        </tr></thead>
        <tbody>
          <tr><th scope="row">{t("Used")}</th>{sample.rows.map(r => <td key={r.name}>{diskSize(r.total)}</td>)}</tr>
          <tr className="muted"><th scope="row" title={t("An estimate. Shared layers may remain. A dash means unknown.")}>
            {t("Est. reclaimable")}</th>{sample.rows.map(r => <td key={r.name}>{diskSize(r.free)}</td>)}</tr>
        </tbody>
      </table>}
    </section>
  );
  return { panel, largest, sizes: sample?.sizes };
}

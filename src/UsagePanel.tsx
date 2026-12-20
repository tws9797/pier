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
  const [sample, setSample] = useState<(ReturnType<typeof diskUsage> & { at: string }) | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [largest, setLargest] = useState(false);

  async function measure() {
    setError("");
    setLoading(true);
    try {
      const df = await api.docker<DockerDiskUsage>(distro, "GET", "/system/df");
      setSample({ ...diskUsage(df), at: new Date().toLocaleTimeString() });
    } catch (e) {
      setError(api.errorText(e));
    } finally {
      setLoading(false);
    }
  }

  const panel = (
    <section className="disk" aria-label="Disk usage">
      <div className="disk-head">
        <button className="btn small" disabled={loading} onClick={measure}>
          {loading ? "Measuring…" : sample ? "Refresh usage" : "Disk usage"}
        </button>
        <span className="muted" role="status">
          {sample ? `All resources · ${sample.at}` : "Includes volume sizes. May take a while."}
        </span>
        {sample && <>
          <span className="spacer" />
          <label><input type="checkbox" checked={largest} onChange={e => setLargest(e.target.checked)} /> Largest first</label>
          <button className="btn small" disabled={loading} onClick={() => {
            setSample(null); setError(""); setLargest(false);
          }}>Hide</button>
        </>}
      </div>
      {error && <div role="alert">Could not measure disk usage. {error}</div>}
      {sample && <table>
        <thead><tr>
          <th scope="col">Disk usage</th>
          {sample.rows.map(r => <th scope="col" key={r.name}>{r.name}</th>)}
        </tr></thead>
        <tbody>
          <tr><th scope="row">Used</th>{sample.rows.map(r => <td key={r.name}>{diskSize(r.total)}</td>)}</tr>
          <tr className="muted"><th scope="row" title="An estimate. Shared layers may remain. A dash means unknown.">
            Est. reclaimable</th>{sample.rows.map(r => <td key={r.name}>{diskSize(r.free)}</td>)}</tr>
        </tbody>
      </table>}
    </section>
  );
  return { panel, largest, sizes: sample?.sizes };
}

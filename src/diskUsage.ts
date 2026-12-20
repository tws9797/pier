type Size = number | null;
type Usage<T> = { Items?: T[] | null; TotalSize?: number; Reclaimable?: number };
type Image = { Size?: number; SharedSize?: number; Containers?: number };
type Container = { SizeRw?: number; State?: string };
type Volume = { Name: string; UsageData?: { Size?: number; RefCount?: number } | null };
type Cache = { Size?: number; Shared?: boolean; InUse?: boolean };

// Engines may return the older arrays, category summaries, or both.
export type DockerDiskUsage = {
  LayersSize?: number;
  Images?: Image[] | null;
  Containers?: Container[] | null;
  Volumes?: Volume[] | null;
  BuildCache?: Cache[] | null;
  ImageUsage?: Usage<Image>;
  ContainerUsage?: Usage<Container>;
  VolumeUsage?: Usage<Volume>;
  BuildCacheUsage?: Usage<Cache>;
};

function bytes(n?: number): Size {
  return n != null && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function sum<T>(items: T[] | null | undefined, size: (item: T) => Size): Size {
  if (items === undefined) return null;
  let total = 0;
  for (const item of items ?? []) {
    const n = size(item);
    if (n === null) return null;
    total += n;
  }
  return total;
}

function category(name: "Images" | "Containers" | "Volumes" | "Build cache", usage: Usage<unknown> | undefined, size: Size, unused: Size) {
  const total = bytes(usage?.TotalSize) ?? size;
  const free = bytes(usage?.Reclaimable) ?? unused;
  return { name, total, free: free !== null && total !== null && free > total ? null : free };
}

export function diskUsage(df: DockerDiskUsage) {
  const images = df.ImageUsage?.Items ?? df.Images;
  const volumes = df.VolumeUsage?.Items ?? df.Volumes;
  const containers = df.ContainerUsage?.Items ?? df.Containers;
  const cache = df.BuildCacheUsage?.Items ?? df.BuildCache;
  const sizes = new Map((volumes ?? []).map(v => [v.Name, bytes(v.UsageData?.Size)]));
  const rows = [
    // A sum of image sizes double-counts shared layers. On older engines
    // estimate only the unique bytes of unreferenced images.
    category("Images", df.ImageUsage, bytes(df.LayersSize), sum(images, i => {
      if (bytes(i.Containers) === null) return null;
      if (i.Containers !== 0) return 0;
      const size = bytes(i.Size), shared = bytes(i.SharedSize);
      return size === null || shared === null || shared > size ? null : size - shared;
    })),
    category("Containers", df.ContainerUsage, sum(containers, c => bytes(c.SizeRw)), sum(containers, c => {
      if (["running", "restarting", "paused"].includes(c.State ?? "")) return 0;
      return ["exited", "dead", "created"].includes(c.State ?? "") ? bytes(c.SizeRw) : null;
    })),
    category("Volumes", df.VolumeUsage, sum(volumes, v => bytes(v.UsageData?.Size)), sum(volumes, v => {
      const refs = bytes(v.UsageData?.RefCount);
      return refs === null ? null : refs === 0 ? bytes(v.UsageData?.Size) : 0;
    })),
    category("Build cache", df.BuildCacheUsage, sum(cache, c => c.Shared ? 0 : bytes(c.Size)), sum(cache, c =>
      c.Shared || c.InUse ? 0 : c.InUse === false && c.Shared === false ? bytes(c.Size) : null)),
  ];
  return { rows, sizes };
}

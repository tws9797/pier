import type { Container, Image, Volume } from "./api";

export function matchingImages(images: Image[], query: string, untagged = "<untagged>") {
  const q = query.trim().toLowerCase();
  return images.flatMap((image) => {
    const tags = image.RepoTags?.length ? image.RepoTags : [untagged];
    const match = tags.find((tag) => tag.toLowerCase().includes(q));
    if (!match && !image.Id.toLowerCase().includes(q)) return [];
    return [{ image, tag: match ?? tags[0] }];
  }).sort((a, b) => b.image.Created - a.image.Created);
}

export function matchingVolumes(volumes: Volume[], containers: Container[], query: string) {
  const q = query.trim().toLowerCase();
  const label = "com.docker.compose.project";
  const projects = [...new Set(containers.map((c) => c.Labels?.[label]).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  return volumes.map((volume) => ({
    volume,
    owner: volume.Labels?.[label] ?? projects.find((p) => volume.Name.startsWith(p + "_")),
  })).filter(({ volume, owner }) =>
    [volume.Name, volume.Driver, owner].some((value) => value?.toLowerCase().includes(q))
  ).sort((a, b) => a.volume.Name.localeCompare(b.volume.Name));
}

export function moveRow(key: string, at: number, count: number) {
  if (count < 1) return null;
  switch (key) {
    case "Home": return 0;
    case "End": return count - 1;
    case "ArrowUp": return Math.max(0, at - 1);
    case "ArrowDown": return Math.min(count - 1, at + 1);
    default: return null;
  }
}

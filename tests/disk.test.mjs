import assert from "node:assert/strict";
import test from "node:test";
import { diskUsage } from "../src/diskUsage.ts";

test("use daemon totals once and retain per-volume sizes when both replies are present", () => {
  const data = { Name: "db", UsageData: { Size: 40, RefCount: 2 } };
  const result = diskUsage({
    Images: [{ Size: 80, SharedSize: 10, Containers: 0 }], LayersSize: 100,
    ImageUsage: { TotalSize: 100, Reclaimable: 90 },
    Volumes: [data], VolumeUsage: { Items: [data], TotalSize: 40 },
    Containers: [], ContainerUsage: {}, BuildCache: null, BuildCacheUsage: {},
  });
  assert.deepEqual(result.rows.map(r => [r.total, r.free]), [[100, 90], [0, 0], [40, 0], [0, 0]]);
  assert.equal(result.sizes.get("db"), 40);
});

test("legacy estimates exclude shared layers, active containers, referenced volumes and busy cache", () => {
  const { rows } = diskUsage({
    LayersSize: 120,
    Images: [{ Size: 80, SharedSize: 10, Containers: 0 }, { Size: 50, SharedSize: 10, Containers: 1 }],
    Containers: [{ State: "paused", SizeRw: 3 }, { State: "exited", SizeRw: 7 }],
    Volumes: [{ Name: "a", UsageData: { Size: 3, RefCount: 0 } }, { Name: "b", UsageData: { Size: 9, RefCount: 1 } }],
    BuildCache: [{ Size: 1, Shared: false, InUse: true }, { Size: 2, Shared: false, InUse: false },
      { Size: 8, Shared: true, InUse: false }],
  });
  assert.deepEqual(rows.map(r => [r.total, r.free]), [[120, 70], [10, 7], [12, 3], [3, 2]]);
});

test("absent or unsupported sizes never turn into negative sizes or a misleading zero", () => {
  const { rows, sizes } = diskUsage({
    LayersSize: -1, Images: [{ Containers: 0, Size: 10, SharedSize: -1 }],
    Volumes: [{ Name: "remote", UsageData: { Size: -1, RefCount: -1 } }, { Name: "missing" }],
  });
  for (const r of rows) assert.deepEqual([r.total, r.free], [null, null]);
  assert.deepEqual([...sizes.values()], [null, null]);
});

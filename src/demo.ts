// Sample data so the UI can be worked on in a browser without Tauri or WSL.
import type { Container, DockerContext, Image, Pull, PullProgress, SetupProgress, Status, UpdateInfo, Volume, WslMemory } from "./api";

const ubuntu = "Ubuntu-22.04";
// Browser-only setup cases. The normal preview still opens on a populated engine.
const setup = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("setup");
// One failure per operation. The same control can then exercise recovery.
const simulate = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("fault") === "once";
const failures = new Set(simulate ? ["inspect", "logs", "update", "status"] : []);
let selected = setup === "missing" ? "Debian" : setup ? "" : ubuntu;
let discovered = setup !== "empty" && setup !== "unavailable";
const engines = new Map([ubuntu, "Debian"].map((name) => [name, { up: true, running: true, images: [] as Image[] }]));
if (setup === "missing") engines.get("Debian")!.up = false;
const now = Math.floor(Date.now() / 1000);

const c = (
  name: string,
  image: string,
  state: string,
  status: string,
  ports: number[] = [],
  project?: string,
): Container => ({
  Id: (name + "0".repeat(64)).replace(/[^a-z0-9]/g, "").slice(0, 64),
  Names: ["/" + name],
  Image: image,
  State: state,
  Status: status,
  Ports: ports.map((p) => ({ PrivatePort: p, PublicPort: p, Type: "tcp" })),
  Labels: project ? { "com.docker.compose.project": project, "com.docker.compose.service": name.split("-")[1] } : {},
});

let containers: Container[] = [
  c("shop-api-1", "php:8.5-fpm", "running", "Up 3 hours", [9000], "shop"),
  c("shop-nginx-1", "nginx:1.29-alpine", "running", "Up 3 hours", [8080], "shop"),
  c("shop-mysql-1", "mysql:8.4", "running", "Up 3 hours (healthy)", [3306], "shop"),
  c("shop-redis-1", "redis:8-alpine", "exited", "Exited (0) 2 hours ago", [], "shop"),
  c("blog-gateway-1", "blog/gateway:dev", "running", "Up 26 minutes", [8787], "blog"),
  c("blog-postgres-1", "postgres:18", "running", "Up 26 minutes", [5432], "blog"),
  c("mailer", "mailer/mailer:latest", "exited", "Exited (137) 4 days ago"),
  c("adminer", "adminer:5", "running", "Up 2 days", [8081]),
];

engines.get(ubuntu)!.images = [
  ["php:8.5-fpm", 512e6, 3, 1],
  ["nginx:1.29-alpine", 52e6, 12, 1],
  ["mysql:8.4", 601e6, 20, 1],
  ["redis:8-alpine", 41e6, 9, 1],
  ["postgres:18", 438e6, 6, 1],
  ["blog/gateway:dev", 188e6, 0, 1],
  ["node:24-slim", 231e6, 31, 0],
  ["golang:1.26", 842e6, 45, 0],
].map(([tag, size, days, used], i) => ({
  Id: "sha256:" + (i + 10).toString(16).repeat(32),
  RepoTags: [tag as string],
  Size: size as number,
  Created: now - (days as number) * 86400 - 3600,
  Containers: used as number,
}));

let volumes: Volume[] = ["shop_mysql-data", "shop_redis-data", "blog_pgdata", "mailer-uploads"].map(
  (Name, i) => ({ Name, Driver: "local", CreatedAt: new Date((now - i * 9 * 86400) * 1000).toISOString(), Labels: null }),
);

const wait = <T>(v: T) => new Promise<T>((r) => setTimeout(() => r(v), 120));
export const ok = () => wait(undefined);

let progress: SetupProgress = { phase: "", running: false, error: null };
export const setupProgress = () => Promise.resolve(progress);
export async function createEngine() {
  for (const phase of ["wsl", "download", "import", "packages", "systemd", "verify"] as const) {
    progress = { phase, running: true, error: null };
    await new Promise(resolve => setTimeout(resolve, 700));
  }
  selected = "pier-engine";
  discovered = true;
  engines.set(selected, { up: true, running: true, images: [] });
  progress = { phase: "ready", running: false, error: null };
}

export const status = (rescan = false): Promise<Status> => {
  if (rescan && failures.delete("status")) return Promise.reject("Could not refresh the WSL distro list.");
  if (rescan) discovered = true;
  if (!discovered && setup === "unavailable") return Promise.reject("wsl.exe did not answer in time");
  const engine = engines.get(selected);
  return wait({
    distros: discovered ? [...engines.keys()] : [],
    wsl1: setup === "empty" ? ["Legacy"] : [],
    missingDistro: setup === "removed" && !selected ? "Old Ubuntu" : null,
    distro: selected || null,
    distroRunning: !!engine?.running,
    engineRunning: !!engine?.up,
    engineUnresponsive: false,
    connections: 0,
    sleeping: false,
    keepRunning,
    startOnLogin,
    autoCheckUpdates,
    version: engine?.up ? "29.8.2" : null,
    appVersion: update.current,
    pipe: "\\\\.\\pipe\\pier_docker",
  });
};

export const setEngine = (distro: string, on: boolean, shutdown = false) => {
  if (selected !== distro) return Promise.reject("The selected distro changed");
  if (on && distro === "Debian" && setup === "missing") return Promise.reject("Docker Engine is not installed in this distro");
  const engine = engines.get(distro)!;
  engine.up = on;
  engine.running = on || (engine.running && !shutdown);
  if (!on && pulling?.distro === distro) pulling.cancel();
  return ok();
};

let autoCheckUpdates = false;
export const setAutoCheckUpdates = (enabled: boolean) => {
  autoCheckUpdates = enabled;
  return ok();
};

let startOnLogin = false;
export const setStartOnLogin = (enabled: boolean) => {
  startOnLogin = enabled;
  return ok();
};

let keepRunning = false;
export const setKeepRunning = (keep: boolean) => {
  keepRunning = keep;
  return ok();
};

/** The sample data lives in Ubuntu-22.04; Debian is an engine with nothing in it. */
export const setDistro = (name: string) => {
  if (!discovered || !engines.has(name)) return Promise.reject("No such distro");
  selected = name;
  return ok();
};

export function docker(distro: string, method: string, path: string): Promise<unknown> {
  const engine = engines.get(distro);
  if (!engine?.up) return Promise.reject("Docker engine is not reachable");
  // Like the real backend: a request for a distro that is no longer selected is refused.
  if (distro !== selected) return Promise.reject(`Nothing was done: this was meant for ${distro}`);
  if (path.startsWith("/containers/json")) return wait(distro === ubuntu ? containers : []);
  if (path.startsWith("/images/json")) return wait(engine.images);
  if (path === "/volumes") return wait({ Volumes: distro === ubuntu ? volumes : [] });
  if (path === "/system/df") {
    const here = distro === ubuntu;
    return wait({
      LayersSize: engine.images.reduce((sum, image) => sum + image.Size, 0),
      Images: engine.images.map(image => ({ ...image, SharedSize: 0 })),
      Containers: here ? containers.map(c => ({ State: c.State, SizeRw: 15e6 })) : [],
      Volumes: here ? volumes.map((v, i) => ({
        Name: v.Name, UsageData: { Size: [1350e6, 12e6, 241e6, 38e6][i], RefCount: v.Name === "mailer-uploads" ? 0 : 1 },
      })) : [],
      BuildCache: here ? [{ Size: 480e6, Shared: false, InUse: false }] : [],
    });
  }
  // Pruning takes a while on a real engine; keep that visible in the demo.
  if (path.startsWith("/images/prune")) {
    return new Promise((r) => setTimeout(r, 1500)).then(() => {
      engine.images = engine.images.filter((i) => i.Containers > 0);
      return null;
    });
  }
  if (method === "DELETE" && path.startsWith("/images/")) {
    const id = decodeURIComponent(path.slice("/images/".length));
    if (engine.images.find((i) => i.Id === id)?.Containers) return Promise.reject("conflict: image is being used by a container");
    engine.images = engine.images.filter((i) => i.Id !== id);
    return wait(null);
  }
  if (distro !== ubuntu) return Promise.reject("No such resource");
  const inUse = (name: string) => containers.some((c) => mount(c) === name);
  if (path.startsWith("/volumes/prune")) {
    return new Promise((r) => setTimeout(r, 1500)).then(() => {
      volumes = volumes.filter((v) => inUse(v.Name));
    });
  }
  if (method === "DELETE" && path.startsWith("/volumes/")) {
    const name = decodeURIComponent(path.slice("/volumes/".length));
    if (inUse(name)) return Promise.reject("conflict: volume is being used by a container");
    volumes = volumes.filter((v) => v.Name !== name);
    return wait(null);
  }
  const inspected = path.match(/^\/containers\/([^/?]+)\/json$/);
  if (inspected) {
    if (failures.delete("inspect")) return Promise.reject("Docker did not return container details.");
    const c = containers.find((x) => x.Id === inspected[1]);
    return c ? wait(inspect(c)) : Promise.reject("No such container");
  }
  const m = path.match(/^\/containers\/([^/?]+)(?:\/(start|stop|restart))?/);
  if (m) {
    if (method === "DELETE") {
      const row = containers.find((x) => x.Id === m[1]);
      if (row?.State === "running" && !path.includes("force=true")) return Promise.reject("Container is running");
      containers = containers.filter((x) => x.Id !== m[1]);
      engine.images = engine.images.map((i) => i.RepoTags?.includes(row?.Image ?? "") ? { ...i, Containers: 0 } : i);
    } else
      containers = containers.map((x) =>
        x.Id !== m[1]
          ? x
          : m[2] === "stop"
            ? { ...x, State: "exited", Status: "Exited (0) just now" }
            : { ...x, State: "running", Status: "Up 1 second" },
      );
  }
  return wait(null);
}

const mounts = new Map([["/shop-mysql-1", "shop_mysql-data"], ["/shop-redis-1", "shop_redis-data"],
  ["/blog-postgres-1", "blog_pgdata"], ["/mailer", "mailer-uploads"]]);
const mount = (c: Container) => mounts.get(c.Names[0]);

/** A plausible `docker inspect` for a sample container. */
function inspect(c: Container) {
  const running = c.State === "running";
  const name = c.Names[0] ?? "/" + c.Id;
  const project = c.Labels["com.docker.compose.project"];
  return {
    Id: c.Id.repeat(6).slice(0, 64),
    Name: name,
    Created: "2026-11-20T08:14:03.512Z",
    Path: "docker-entrypoint.sh",
    Args: [c.Image.split(":")[0].split("/").pop() ?? "app"],
    State: {
      Status: c.State,
      Running: running,
      StartedAt: "2026-11-25T06:02:11.004Z",
      FinishedAt: running ? "0001-01-01T00:00:00Z" : "2026-11-25T09:40:00.000Z",
      ExitCode: c.Status.includes("(137)") ? 137 : 0,
      Health: c.Status.includes("healthy") ? { Status: "healthy" } : undefined,
    },
    Config: {
      Image: c.Image,
      Env: ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "TZ=UTC", "APP_ENV=local"],
      Labels: c.Labels,
      WorkingDir: "/app",
    },
    HostConfig: { RestartPolicy: { Name: project ? "unless-stopped" : "no" } },
    Mounts: mount(c)
      ? [{ Type: "volume", Name: mount(c), Source: `/var/lib/docker/volumes/${mount(c)}/_data`, Destination: "/data", RW: true }]
      : [],
    NetworkSettings: {
      Ports: Object.fromEntries(
        c.Ports.map((p) => [`${p.PrivatePort}/${p.Type}`, p.PublicPort ? [{ HostIp: "0.0.0.0", HostPort: String(p.PublicPort) }] : null]),
      ),
      Networks: { [project ? `${project}_default` : "bridge"]: { IPAddress: running ? "172.18.0.3" : "" } },
    },
  };
}

/** Counters that grow like a real engine's, so the CPU percentage has something to work on. */
const used: Record<string, number> = {};
let machine = 0;
export function containerStats(distro: string, ids: string[]) {
  if (!engines.get(distro)?.up || distro !== selected) return Promise.reject("Docker engine is not reachable");
  machine += 3e9 * 8; // three seconds on eight cores
  return wait(
    ids.map((id, i) => {
      const c = containers.find((x) => x.Id === id);
      if (!c || c.State !== "running") return null;
      const busy = ((i * 37) % 11) / 100 + Math.random() * 0.02; // share of one core
      used[id] = (used[id] ?? 0) + busy * 3e9;
      return {
        read: new Date().toISOString(),
        cpu_stats: { cpu_usage: { total_usage: used[id] }, system_cpu_usage: machine, online_cpus: 8 },
        memory_stats: { usage: (40 + ((i * 53) % 400)) * 1e6 + Math.random() * 2e6, stats: { inactive_file: 8e6 } },
      };
    }),
  );
}

/** A pull that takes a few seconds. A name with "missing" in it is refused; one with "broken" fails halfway. */
export function pullImage(distro: string, image: string, onProgress: (p: PullProgress) => void): Promise<Pull> {
  const engine = engines.get(distro);
  if (!engine?.up || distro !== selected) return Promise.reject("Docker engine is not reachable");
  const name = image.trim().replace(/^docker pull /, "").trim();
  if (!name) return Promise.reject("Type an image name, for example nginx:alpine");
  if (!/^[a-zA-Z0-9._/:@-]+$/.test(name)) return Promise.reject(`"${name}" is not an image name`);
  if (name.includes("missing")) return Promise.reject(`pull access denied for ${name}, repository does not exist`);
  const tag = name.split("/").pop()!.includes(":") ? name : name + ":latest";
  const total = 184e6;
  let received = 0;
  let cancel!: () => void;
  const finished = new Promise<string>((resolve, reject) => {
    cancel = () => {
      clearInterval(timer);
      reject("Cancelled");
    };
    const timer = setInterval(() => {
      received = Math.min(total, received + total / 20);
      onProgress({ layers: 6, done: Math.floor((received / total) * 6), received, total });
      if (name.includes("broken") && received > total / 2) {
        clearInterval(timer);
        reject("unexpected EOF");
      } else if (received >= total) {
        clearInterval(timer);
        const previous = engine.images.find((i) => i.RepoTags?.includes(tag));
        engine.images = [
          previous ?? { Id: "sha256:" + Date.now().toString(16).padEnd(64, "0"), RepoTags: [tag], Size: total, Created: Math.floor(Date.now() / 1000), Containers: 0 },
          ...engine.images.filter((i) => i !== previous),
        ];
        resolve(`Downloaded newer image for ${tag}`);
      }
    }, 150);
  });
  pulling = { distro, cancel };
  const clear = () => { if (pulling?.cancel === cancel) pulling = null; };
  finished.then(clear, clear);
  return wait({ finished, cancel });
}
let pulling: { distro: string; cancel: () => void } | null = null;

let context: DockerContext = setup === "empty"
  ? { cli: false, current: null, active: false, previous: null }
  : { cli: true, current: "my-server", active: false, previous: null };
export const setupWindowsCli = () => {
  if (!context.cli) context = { ...context, cli: true, current: "default" };
  return wait(context);
};
export const dockerContext = () => wait(context);
export const setDockerContext = (pier: boolean) => {
  context = pier
    ? { cli: true, current: "pier", active: true, previous: context.active ? context.previous : context.current }
    : { cli: true, current: context.previous ?? "default", active: false, previous: null };
  return wait(context);
};

/** A newer version is on offer; "installing" it takes a moment and then it is the current one. */
let update: UpdateInfo = { current: "1.0.0-rc.1", available: "1.0.0", notes: "Sample update." };
export const checkUpdate = () => new Promise<UpdateInfo>((resolve, reject) => setTimeout(() => {
  if (failures.delete("update")) reject("Could not reach the update service.");
  else resolve(update);
}, 600));
export const installUpdate = (version: string) =>
  new Promise<UpdateInfo>((r, reject) =>
    setTimeout(() => {
      if (version !== update.available) return reject("The available version changed. Check for updates again.");
      update = { current: update.available ?? update.current, available: null, notes: null };
      r(update);
    }, 1500),
  );

let memory: WslMemory = { limit: null, limitGb: null, totalGb: 32 };
export const wslMemory = () => wait(memory);
export const setWslMemory = (gb: number | null) => {
  memory = { limit: gb ? `${gb}GB` : null, limitGb: gb, totalGb: 32 };
  return wait(memory);
};

export function followLogs(onText: (t: string) => void) {
  if (failures.delete("logs")) throw new Error("Docker could not open the log stream.");
  const lines = [
    '172.18.0.1 - - "GET /health HTTP/1.1" 200 2',
    "[info] worker 12 accepted connection",
    '172.18.0.1 - - "POST /api/v2/orders HTTP/1.1" 201 418',
    "\x1b[33m[warn]\x1b[0m slow query (212 ms): SELECT * FROM products WHERE sku = ?",
    "\x1b[32m[info]\x1b[0m \x1b[2m12:04:31\x1b[0m cache \x1b[1mwarmed\x1b[0m in \x1b[36m48 ms\x1b[0m",
    "\x1b[1;31m[error]\x1b[0m upstream \x1b[4mpayments:8080\x1b[0m refused the connection \x1b[90m(attempt 2 of 5)\x1b[0m",
    "\x1b[38;5;208mGET\x1b[0m /api/v2/orders/918 \x1b[97;44m 200 \x1b[0m \x1b[35m12 ms\x1b[0m",
  ];
  onText(Array.from({ length: 30 }, (_, i) => lines[i % lines.length]).join("\n") + "\n");
  const t = setInterval(() => onText(lines[Math.floor(Math.random() * lines.length)] + "\n"), 1200);
  return () => clearInterval(t);
}

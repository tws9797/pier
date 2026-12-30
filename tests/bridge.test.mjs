import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Use Windows Compose and a local image with sh, cat and sleep. The Rust
// harness supplies a private pipe. Running this file directly tests the installed Pier.
const image = process.env.PIER_TEST_IMAGE;
const skip = process.platform !== "win32" || !image;
const pipe = process.env.PIER_TEST_PIPE || "pier_docker";
const options = ["--pull=never", "--network=none", "--rm", "--entrypoint=sh"];

function docker(args, input, status = 0) {
  const result = spawnSync("docker.exe", ["--host", `npipe:////./pipe/${pipe}`, ...args], {
    input,
    env: { ...process.env, COMPOSE_CONVERT_WINDOWS_PATHS: "0" },
    timeout: args[0] === "compose" ? 45000 : 15000,
    windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr.toString());
  return result.stdout;
}

function project(t) {
  const dir = mkdtempSync(join(tmpdir(), "Pier 挂载 "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "test $file.txt");
  const marker = randomUUID();
  writeFileSync(file, marker);
  return { dir, file, marker };
}

function runWithBinds(args) {
  const name = "pier-binds-" + randomUUID();
  try {
    return docker(["run", ...options, "--name", name, "--user", "0", "--read-only", ...args]);
  } catch (error) {
    // --rm takes effect on exit. A CLI interrupted between create and start
    // can leave the container in Created, still holding a named volume.
    const left = docker(["ps", "-aq", "--filter", "name=^/" + name + "$"]).toString().trim();
    if (left) docker(["rm", "-f", "-v", name]);
    throw error;
  }
}

test("Windows bind sources preserve access, file contents and unrelated fields", { skip }, (t) => {
  const { dir, file, marker } = project(t);
  const literal = "C:\\unchanged\\dir:/data:ro";
  const output = runWithBinds([
    "-v", file + ":/input:ro",
    "--mount", "type=bind,src=" + dir.replaceAll("\\", "/") + ",dst=/output",
    "--env", "LITERAL=" + literal, image, "-ec",
    'test "$LITERAL" = "$1"; if (echo no > /input) 2>/dev/null; then exit 7; fi; cat /input; cat /input > /output/back',
    "sh", literal,
  ]);
  assert.equal(output.toString(), marker);
  assert.equal(readFileSync(join(dir, "back"), "utf8"), marker);
});

test("a Windows bind and a named volume can share a container", { skip }, (t) => {
  const { dir, marker } = project(t);
  const volume = "pier-volume-" + randomUUID();
  docker(["volume", "create", volume]);
  try {
    const output = runWithBinds([
      "-v", dir + ":/input:ro", "-v", volume + ":/data",
      image, "-ec", "cat '/input/test $file.txt' > /data/copy; cat /data/copy"]);
    assert.equal(output.toString(), marker);
  } finally {
    docker(["volume", "rm", volume]);
  }
});

test("Compose relative short and long binds survive a second up", { skip }, (t) => {
  const { dir, file, marker } = project(t);
  const name = "pier-compose-" + randomUUID();
  const config = join(dir, "compose.yaml");
  const sample = {
    image, network_mode: "none", pull_policy: "never", read_only: true,
    entrypoint: ["sh", "-c", "sleep 120"],
    volumes: [
      "./:/first:ro",
      { type: "bind", source: "./", target: "/second", read_only: true, bind: { create_host_path: false } },
    ],
  };
  writeFileSync(config, JSON.stringify({ services: { sample } }));
  const compose = (...args) => docker(["compose", "-p", name, "-f", config, ...args]);
  const up = () => {
    compose("up", "-d", "--no-build", "--pull", "never");
    const id = compose("ps", "-q", "sample").toString().trim();
    assert.match(id, /^[0-9a-f]{64}$/);
    return id;
  };
  try {
    const id = up();
    assert.equal(docker(["exec", id, "cat", "/first/test $file.txt"]).toString(), marker);
    assert.equal(up(), id);
    writeFileSync(file, marker + "-changed");
    assert.equal(docker(["exec", id, "cat", "/second/test $file.txt"]).toString(), marker + "-changed");
  } finally {
    compose("down", "-t", "1");
  }
});

function withContainer(run) {
  const name = `pier-bridge-test-${randomUUID()}`;
  try {
    docker(["run", ...options, "-d", "--name", name, image, "-c", "sleep 90"]);
    run(name);
  } finally {
    docker(["rm", "-f", "-v", name]);
  }
}

test("docker cp streams archives larger than the create limit both ways", { skip }, (t) => {
  const { dir, file } = project(t);
  const bytes = Buffer.alloc(9 * 1024 * 1024 + 9, Buffer.from([0, 10, 13, 255, 42]));
  writeFileSync(file, bytes);
  withContainer((name) => {
    const dest = join(dir, "returned.bin");
    docker(["cp", file, name + ":/pier-archive"]);
    docker(["cp", name + ":/pier-archive", dest]);
    assert.ok(readFileSync(dest).equals(bytes), "archive contents changed");
  });
});

test("attached commands return after Docker closes its output", { skip }, () => {
  withContainer((name) => {
    const exec = docker(["exec", name, "sh", "-c", "echo exec-done"]);
    const run = docker(["run", ...options, image, "-c", "echo run-done"]);
    assert.deepEqual(exec, Buffer.from("exec-done\n"));
    assert.deepEqual(run, Buffer.from("run-done\n"));
  });
});

test("exec -i forwards binary stdin and returns output produced after EOF", { skip }, () => {
  withContainer((name) => {
    const hi = Buffer.from("hi\n");
    assert.deepEqual(docker(["exec", "-i", name, "cat"], hi), hi);
    const input = Buffer.alloc(256 * 1024 + 7, Buffer.from([0, 10, 13, 255, 42]));
    const cmd = ["exec", "-i", name, "sh", "-c", "cat && printf done"];
    assert.deepEqual(docker(cmd, input), Buffer.concat([input, Buffer.from("done")]));
    assert.deepEqual(docker(cmd, Buffer.alloc(0)), Buffer.from("done"));
  });
});

test("run -i drains output after EOF and preserves the exit code", { skip }, () => {
  const name = `pier-bridge-test-${randomUUID()}`;
  const cmd = ["run", ...options, "-i", "--name", name, image, "-c", "cat; printf done; exit 17"];
  try {
    assert.deepEqual(docker(cmd, Buffer.from("hi\n"), 17), Buffer.from("hi\ndone"));
  } finally {
    // A timed-out CLI can leave the container waiting for stdin despite --rm.
    docker(["rm", "-f", "-v", name]);
  }
});

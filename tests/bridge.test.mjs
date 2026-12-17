import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";

// Use a local image with sh, cat and sleep. The Rust harness supplies a private pipe for
// the build under test. Running this file directly tests the installed Pier.
const image = process.env.PIER_TEST_IMAGE;
const skip = process.platform !== "win32" || !image;
const pipe = process.env.PIER_TEST_PIPE || "pier_docker";
const options = ["--pull=never", "--network=none", "--rm", "--entrypoint=sh"];

function docker(args, input, status = 0) {
  const result = spawnSync("docker.exe", ["--host", `npipe:////./pipe/${pipe}`, ...args], {
    input,
    timeout: 15000,
    windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr.toString());
  return result.stdout;
}

function withContainer(run) {
  const name = `pier-bridge-test-${randomUUID()}`;
  try {
    docker(["run", ...options, "-d", "--name", name, image, "-c", "sleep 90"]);
    run(name);
  } finally {
    docker(["rm", "-f", "-v", name]);
  }
}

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

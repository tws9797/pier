import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";

// Opt in with a local image containing sh and sleep. Run against the
// Windows pipe of the build under test, regardless of the current context.
const image = process.env.PIER_TEST_IMAGE;
const skip = process.platform !== "win32" || !image;

function docker(...args) {
  const result = spawnSync("docker.exe", ["--host", "npipe:////./pipe/pier_docker", ...args], {
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("attached commands return after Docker closes its output", { skip }, () => {
  const name = `pier-bridge-test-${randomUUID()}`;
  const options = ["--pull=never", "--network=none", "--rm", "--entrypoint=sh"];
  docker("run", ...options, "-d", "--name", name, image, "-c", "sleep 60");
  try {
    assert.equal(docker("exec", name, "sh", "-c", "echo exec-done"), "exec-done");
    assert.equal(docker("run", ...options, image, "-c", "echo run-done"), "run-done");
  } finally {
    docker("rm", "-f", "-v", name);
  }
});

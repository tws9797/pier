import assert from "node:assert/strict";
import test from "node:test";
import { stopWarning } from "../src/engineStop.ts";
import * as demo from "../src/demo.ts";

const idle = { connections: 0 };
const rows = (...states) => states.map((State) => ({ State }));

test("only an idle engine can stop in one click", () => {
  assert.equal(stopWarning(idle, [], false), null);
  assert.equal(stopWarning(idle, rows("created", "exited", "dead"), false), null);
  assert.match(stopWarning(idle, rows("running", "paused", "restarting", "exited"), false), /3 active/);
  assert.match(stopWarning(idle, [], true), /operation/);
  assert.match(stopWarning({ connections: 1 }, [], false), /Windows tools/);
  assert.match(stopWarning({ connections: 2 }, rows("running"), true), /1 active.*operation.*Windows/);
});

test("unknown engine activity needs confirmation", () => {
  for (const [status, list] of [[null, []], [{}, []], [idle, null], [idle, rows("removing")]]) {
    assert.match(stopWarning(status, list, false), /could not verify/);
  }
});

const ubuntu = "Ubuntu-22.04";
const debian = "Debian";
const get = (distro, path) => demo.docker(distro, "GET", path);
test("Windows sign-in is opt-in and independent of Docker and update preferences", async () => {
  assert.equal((await demo.status()).startOnLogin, false);
  await demo.setDockerContext(true);
  await demo.setAutoCheckUpdates(true);
  assert.equal((await demo.status()).startOnLogin, false);
  await demo.setStartOnLogin(true);
  await demo.setDockerContext(false);
  await demo.setAutoCheckUpdates(false);
  assert.equal((await demo.status()).startOnLogin, true);
  await demo.setStartOnLogin(false);
  assert.equal((await demo.status()).startOnLogin, false);
});

const images = (distro) => get(distro, "/images/json");

test("a pull completes in the originating distro, even if the user switches away", async () => {
  const before = await images(ubuntu);
  await demo.setDistro(debian);
  const pull = await demo.pullImage(debian, "docker pull alpine", () => {});
  await demo.setDistro(ubuntu);
  await pull.finished;
  assert.deepEqual(await images(ubuntu), before);
  await assert.rejects(images(debian), /Nothing was done/);
  await demo.setDistro(debian);
  assert.deepEqual((await images(debian)).map((image) => image.RepoTags), [["alpine:latest"]]);

  const pending = await demo.pullImage(debian, "busybox", () => {});
  const cancelled = assert.rejects(pending.finished, /Cancelled/);
  await demo.setEngine(debian, false);
  await cancelled;
  assert.equal((await demo.status()).distroRunning, true);
  await demo.setEngine(debian, false, true);
  assert.equal((await demo.status()).distroRunning, false);
  await demo.setDistro(ubuntu);
  assert.equal((await demo.status()).engineRunning, true);
  await assert.rejects(demo.setEngine(debian, true), /changed/);
});

test("a stopped container still holds its data and image until it is deleted", async () => {
  const list = await get(ubuntu, "/containers/json?all=true");
  const redis = list.find((c) => c.Image === "redis:8-alpine");
  const path = "/containers/" + redis.Id;
  const inspect = () => get(ubuntu, path + "/json");
  const volume = (await inspect()).Mounts[0].Name;
  const image = () => images(ubuntu).then((list) => list.find((i) => i.RepoTags?.includes(redis.Image)));
  const remove = (path) => demo.docker(ubuntu, "DELETE", path);
  await assert.rejects(remove("/volumes/" + volume), /being used/);
  await assert.rejects(remove("/images/" + encodeURIComponent((await image()).Id)), /being used/);
  await demo.docker(ubuntu, "POST", path + "/start");
  await assert.rejects(remove(path), /running/);
  assert.equal((await inspect()).State.Running, true);
  await demo.docker(ubuntu, "POST", path + "/stop");
  assert.equal((await inspect()).State.ExitCode, 0);
  await remove(path);
  assert.equal((await image()).Containers, 0);
  await demo.docker(ubuntu, "POST", "/volumes/prune");
  const { Volumes } = await get(ubuntu, "/volumes");
  assert.equal(Volumes.length, 3);
  assert.ok(!Volumes.some((v) => v.Name === volume));
});

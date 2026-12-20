import assert from "node:assert/strict";
import test from "node:test";
import { matchingImages, matchingVolumes, moveRow } from "../src/resourceList.ts";
import { ansiReader, append } from "../src/ansi.ts";
import { logFilename, logText } from "../src/logExport.ts";

test("an image has one selectable identity across all tags and short IDs", () => {
  const images = [
    { Id: "sha256:82ba", RepoTags: ["demo:latest", "demo:stable"], Created: 5 },
    { Id: "sha256:54fe", RepoTags: null, Created: 8 },
  ];
  assert.deepEqual(matchingImages(images, " STABLE "), [{ image: images[0], tag: "demo:stable" }]);
  assert.equal(matchingImages(images, "demo").length, 1);
  assert.deepEqual(matchingImages(images, "54F"), [{ image: images[1], tag: "<untagged>" }]);
  assert.equal(matchingImages(images, "")[0].image.Id, images[1].Id);
  assert.equal(matchingImages(images, "unknown").length, 0);
});

test("volumes match the displayed driver or owner, preferring a Compose label to a name hint", () => {
  const project = (name) => ({ Labels: { "com.docker.compose.project": name } });
  const volumes = [
    { Name: "dev_api_data", Driver: "local", Labels: null },
    { Name: "dev_media", Driver: "nfs", ...project("Photos") },
  ];
  const containers = [project("dev"), project("dev_api")];
  assert.equal(matchingVolumes(volumes, containers, "data")[0].owner, "dev_api");
  assert.equal(matchingVolumes(volumes, containers, "photos")[0].volume, volumes[1]);
  assert.equal(matchingVolumes(volumes, containers, " NFS ")[0].owner, "Photos");
  assert.equal(matchingVolumes(volumes, containers, "missing").length, 0);
});

test("row navigation never moves past the visible rows", () => {
  assert.equal(moveRow("ArrowDown", 1, 2), 1);
  assert.equal(moveRow("ArrowUp", 0, 2), 0);
  assert.equal(moveRow("End", 0, 8), 7);
  assert.equal(moveRow("Home", 3, 5), 0);
  assert.equal(moveRow("Home", 0, 0), null);
  assert.equal(moveRow(" ", 0, 1), null);
});

test("export preserves log text across split colors, newlines and very long lines", () => {
  const read = ansiReader();
  const prefix = "x".repeat(40000);
  const blocks = append([], [...read(prefix + "\x1b[3"), ...read("1m失败\x1b[0m\nnext\tline\n")], 400000);
  assert.ok(blocks.length > 1);
  assert.equal(logText(blocks), prefix + "失败\nnext\tline\n");
  assert.equal(logText(blocks, "失败"), "失败");
  assert.equal(logText(blocks, "\x1b]0;title\x07safe\x1b[0m"), "safe");
  assert.equal(logText([]), "");
  assert.match(logFilename("shop/api:1", new Date(0)), /^pier-shop-api-1-[\dTZ.-]+\.log$/);
});

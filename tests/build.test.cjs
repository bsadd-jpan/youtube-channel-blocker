const assert = require("node:assert/strict");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const source = require("../manifest.json");

test("the worktree builds an MV3 manifest for its browser", async t => {
  const { stageExtension } = await import("../scripts/build-extension.mjs");
  const output = await mkdtemp(join(tmpdir(), "ycb-manifest-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const browser = source.browser_specific_settings?.gecko ? "firefox" : "chromium";
  await stageExtension(output, browser);
  const built = JSON.parse(await readFile(join(output, "manifest.json"), "utf8"));
  assert.equal(built.manifest_version, 3);
  assert.equal(built.version, source.version);
  if (browser === "firefox") {
    assert.deepEqual(built.background, { scripts: ["background.js"] });
    assert.equal(built.browser_specific_settings.gecko.id, source.browser_specific_settings.gecko.id);
  } else {
    assert.deepEqual(built.background, { service_worker: "background.js" });
    assert.equal(built.browser_specific_settings, undefined);
  }
  assert.deepEqual(await readFile(join(output, "background.js")), await readFile(join(__dirname, "../background.js")));
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listZipNames, validatePlugin } from "../../scripts/pack-streamdeck.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PLUGIN = path.join(ROOT, "stream-deck", "com.whoslive.streamdeck.sdPlugin");

test("the official plugin manifest is branded WhosLive and lists every action", () => {
  const manifest = JSON.parse(readFileSync(path.join(PLUGIN, "manifest.json"), "utf8"));
  assert.equal(manifest.Author, "WhosLive");
  assert.equal(manifest.Name, "WhosLive Studio");
  assert.equal(manifest.Version, "1.0.2.0");
  assert.equal(manifest.Software.MinimumVersion, "7.1");
  assert.deepEqual(manifest.Actions.map((a) => a.Name), [
    "Switch Scene",
    "Toggle Mic Mute",
    "Toggle Desktop Audio Mute",
    "Start/Stop Recording",
    "Save Clip",
    "Open Recordings Folder",
    "Start Stream",
    "End Stream",
    "Go Live (Toggle)",
  ]);
  const start = manifest.Actions.find((a) => a.UUID === "com.whoslive.streamdeck.start-stream");
  const end = manifest.Actions.find((a) => a.UUID === "com.whoslive.streamdeck.end-stream");
  const toggle = manifest.Actions.find((a) => a.UUID === "com.whoslive.streamdeck.toggle-live");
  assert.equal(start.Name, "Start Stream");
  assert.equal(end.Name, "End Stream");
  assert.equal(toggle.DisableAutomaticStates, true);
  assert.equal(toggle.States.length, 2);
  for (const action of manifest.Actions) {
    if ((action.States ?? []).length > 1) assert.equal(action.DisableAutomaticStates, true, action.UUID);
  }
});

test("the scene picker is local and saves the scene that is shown as selected", () => {
  const html = readFileSync(path.join(PLUGIN, "ui", "switch-scene.html"), "utf8");
  const js = readFileSync(path.join(PLUGIN, "ui", "switch-scene.js"), "utf8");
  assert.equal(html.includes("https://"), false);
  assert.equal(html.includes("sdpi-components"), false);
  assert.match(js, /saveScene\(pick/);
  assert.match(js, /already selected|shown as selected|never changes the dropdown/);
  assert.match(js, /no longer in Studio|missing/);
});

test("plugin build, validation and packaging produce a .streamDeckPlugin", () => {
  const built = spawnSync(process.execPath, [path.join(ROOT, "scripts", "pack-streamdeck.mjs")], { cwd: ROOT, encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  assert.deepEqual(validatePlugin(PLUGIN), []);
  const packed = path.join(ROOT, "release", "com.whoslive.streamdeck.streamDeckPlugin");
  assert.equal(existsSync(packed), true);
  assert.ok(statSync(packed).size > 1000);
  const names = listZipNames(readFileSync(packed)).join("\n");
  assert.match(names, /com\.whoslive\.streamdeck\.sdPlugin\/manifest\.json/);
  assert.match(names, /bin\/plugin\.js/);
  assert.doesNotMatch(names, /sdpi-components/);
  assert.doesNotMatch(names, /node_modules/);
});

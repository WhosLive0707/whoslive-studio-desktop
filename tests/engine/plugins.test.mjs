import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterCrash, cleanState, findPlugins, toLoad } from "../../src/engine/plugins.js";
import { dialogFilters, ObsExtras } from "../../src/obsExtras.js";

/** A stand-in Windows disk: { "C:\\a\\b.dll": 1 }. */
function disk(files) {
  const all = Object.keys(files).map((f) => f.toLowerCase());
  return {
    existsSync: (p) => all.includes(p.toLowerCase()),
    readdirSync: (dir) => {
      const d = dir.toLowerCase() + "\\";
      const kids = new Map();
      for (const f of Object.keys(files)) if (f.toLowerCase().startsWith(d)) { const [first, ...rest] = f.slice(d.length).split("\\"); kids.set(first, rest.length > 0); }
      if (!kids.size) throw new Error("ENOENT");
      return [...kids].map(([name, folder]) => ({ name, isDirectory: () => folder, isFile: () => !folder }));
    },
  };
}
const fs = disk({
  "C:\\ProgramData\\obs-studio\\plugins\\move-transition\\bin\\64bit\\move-transition.dll": 1,
  "C:\\ProgramData\\obs-studio\\plugins\\empty\\readme.txt": 1,
  "C:\\Program Files\\obs-studio\\obs-plugins\\64bit\\win-capture.dll": 1,
  "C:\\Program Files\\obs-studio\\obs-plugins\\64bit\\obs-shaderfilter.dll": 1,
  "C:\\app\\plugins\\mine\\bin\\64bit\\mine.dll": 1,
});
const where = { studioDir: "C:\\app\\plugins", programData: "C:\\ProgramData", programFiles: "C:\\Program Files" };

test("plugins: OBS's new and old folders and Studio's own, never OBS's built-in parts", () => {
  assert.deepEqual(findPlugins(fs, where).map((p) => [p.id, p.from]), [["mine", "studio"], ["move-transition", "obs"], ["obs-shaderfilter", "obs"]]);
  assert.equal(findPlugins(fs, where)[1].data, "C:\\ProgramData\\obs-studio\\plugins\\move-transition\\data");
  assert.deepEqual(findPlugins(disk({}), where), []);
});

test("nothing loads until it's turned on, and only from where it was then", () => {
  const found = findPlugins(fs, where);
  assert.deepEqual(toLoad(cleanState(null), found), []);
  assert.deepEqual(toLoad(cleanState({ on: { mine: found[0].bin } }), found).map((p) => p.id), ["mine"]);
  assert.deepEqual(toLoad(cleanState({ on: { mine: "C:\\elsewhere\\mine.dll" } }), found), []);
  assert.deepEqual(cleanState({ on: { a: 5 }, bad: "x", loading: {} }), { on: {}, bad: {}, loading: null });
});

test("one that took the engine down while loading is off next time, and says why", () => {
  const s = afterCrash({ on: { a: "A", b: "B" }, bad: {}, loading: "a" });
  assert.deepEqual(s.on, { b: "B" });
  assert.match(s.bad.a, /turned off/);
});

test("the app's side: what's on is kept, a crash note turns the plugin off, picked files are kept", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "wl-extras-")), engineDir = path.join(dir, "engine");
  mkdirSync(engineDir);
  const make = () => { const x = new ObsExtras({ dir, engineDir, env: { ProgramData: "C:\\ProgramData", ProgramFiles: "C:\\Program Files" }, fs }); x.studioDir = "C:\\app\\plugins"; return x; };
  const x = make();
  assert.deepEqual(x.forEngine(), { picked: [], plugins: [] });
  assert.equal(x.set("nope", true), false);
  assert.equal(x.set("mine", true), true);
  x.addPicked("D:\\lut.cube");
  assert.equal(x.addPicked("D:\\slides", true), "D:\\slides\\");
  const y = make();
  assert.deepEqual(y.forEngine().plugins.map((p) => p.id), ["mine"]);
  assert.deepEqual(y.forEngine().picked, ["D:\\lut.cube", "D:\\slides\\"]);
  assert.ok(!JSON.stringify(y.list()).includes("C:\\"), "the page never learns where files are");
  writeFileSync(path.join(engineDir, "plugin-loading.json"), JSON.stringify({ id: "mine" }));
  const z = make();
  assert.deepEqual(z.forEngine().plugins, []);
  assert.match(z.list().find((p) => p.id === "mine").error, /turned off/);
  assert.ok(!existsSync(path.join(engineDir, "plugin-loading.json")));
  assert.ok(readFileSync(path.join(dir, "engine-extras.json"), "utf8").includes("bad"));
  assert.equal(z.set("mine", true), true);
  assert.equal(z.list().find((p) => p.id === "mine").error, undefined, "trying again clears it");
});

test("OBS's file filters as the app's dialog takes them", () => {
  assert.deepEqual(dialogFilters("Images (*.png *.jpg);;All files (*.*)"), [{ name: "Images", extensions: ["png", "jpg"] }, { name: "All files", extensions: ["*"] }]);
  assert.deepEqual(dialogFilters("(*.cube *.png)"), [{ name: "Files", extensions: ["cube", "png"] }, { name: "All files", extensions: ["*"] }]);
  assert.deepEqual(dialogFilters(undefined), []);
});

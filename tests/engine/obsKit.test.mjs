import { test } from "node:test";
import assert from "node:assert/strict";
import { catalog, cleanFilters, cleanSettings, describeProps, isPath, mayUseSource, nameOf, offered } from "../../src/engine/obsKit.js";
import { toInput } from "../../src/engine/sources.js";

test("the catalog: newest version of each, by name, without what Studio has its own way", () => {
  const c = catalog({ sources: ["color_source", "color_source_v3", "color_source_v2", "game_capture", "browser_source", "my_plugin_source", "asio_input_capture"], filters: ["compressor_filter", "chroma_key_filter", "chroma_key_filter_v2"], transitions: ["fade_transition"] }, (id) => ({ asio_input_capture: 2, compressor_filter: 2 })[id] ?? 1);
  assert.deepEqual(c.sources.map((s) => s.id).sort(), ["asio_input_capture", "color_source_v3", "my_plugin_source"]);
  assert.equal(c.sources.find((s) => s.id === "my_plugin_source").name, "My plugin");
  assert.deepEqual(c.sources.find((s) => s.id === "asio_input_capture"), { id: "asio_input_capture", name: "Asio capture", video: false, audio: true });
  assert.deepEqual(c.filters.map((f) => [f.name, f.audio]), [["Chroma key", false], ["Compressor", true]]);
  assert.equal(nameOf("obs_stinger_transition"), "Stinger");
});

test("a page can't put a camera, screen or web page in as 'any OBS source'", () => {
  for (const id of ["dshow_input", "monitor_capture", "browser_source", "ffmpeg_source", "image_source", "scene", "../x", "a b", ""]) assert.equal(mayUseSource(id), false, id);
  assert.equal(toInput({ id: "a", kind: "obs", obsId: "browser_source", settings: { url: "file:///c:/x" } }), null);
});

test("paths in any spelling are caught, wherever they are in the settings, unless picked", () => {
  for (const p of ["C:\\x.png", "c:/x.png", "\\\\evil\\share", "//evil/share", "file:///c:/x", "  C:\\x"]) assert.ok(isPath(p), p);
  for (const p of ["hello", "a:b", "https://x.y/z", "50%", ""]) assert.ok(!isPath(p), p);
  const dropped = [];
  const got = cleanSettings({ text: "hi", file: "C:\\secret.txt", playlist: [{ value: "\\\\evil\\a.mp4", hidden: false }, { value: "D:\\ok.mp4" }], n: Infinity, deep: { a: { b: 1 } } }, (p) => p.startsWith("D:"), dropped);
  assert.deepEqual(got, { text: "hi", playlist: [{ hidden: false }, { value: "D:\\ok.mp4" }], deep: { a: { b: 1 } } });
  assert.deepEqual(dropped.map((d) => d.key), ["file", "playlist"]);
  assert.deepEqual(cleanSettings("x"), {});
  assert.deepEqual(cleanSettings([1]), {});
  const loop = {}; loop.me = loop;
  assert.deepEqual(cleanSettings(loop), {});
});

test("a path OBS lists itself for that very setting is fine, any other isn't", () => {
  const props = [{ name: "plugin_path", kind: "list", items: [{ name: "Reverb", value: "C:\\VST\\reverb.dll" }] }];
  assert.equal(offered(props, [{ key: "plugin_path", path: "c:/vst/reverb.dll" }]).length, 1);
  assert.equal(offered(props, [{ key: "plugin_path", path: "C:\\evil.dll" }]).length, 0);
  assert.equal(offered(props, [{ key: "other", path: "C:\\VST\\reverb.dll" }]).length, 0);
});

test("filters: checked, in order, no doubles, off ones kept off", () => {
  const got = cleanFilters([{ id: "a", obsId: "gain_filter", settings: { db: 3 } }, { id: "a", obsId: "gain_filter" }, { id: "b!", obsId: "x" }, { id: "c", obsId: "compressor_filter", on: false }], () => false);
  assert.deepEqual(got, [{ id: "a", obsId: "gain_filter", on: true, settings: { db: 3 } }, { id: "c", obsId: "compressor_filter", on: false, settings: {} }]);
});

test("Studio's chroma key stays first; Studio's own pages never take filters", () => {
  const cam = toInput({ id: "c", kind: "camera", device: "d", chroma: { color: "#00ff00" }, filters: [{ id: "f1", obsId: "sharpness_filter_v2" }] });
  assert.deepEqual(cam.filters.map((f) => f.name), ["chroma", "f-f1"]);
  assert.equal(toInput({ id: "o", kind: "overlay", url: "https://a.b/", filters: [{ id: "f1", obsId: "gain_filter" }] }).filters, undefined);
  assert.equal(toInput({ id: "m", kind: "mic", device: "d" }).filters, undefined);
});

test("properties: every type Studio draws, hidden ones left out, a broken one ends the list quietly", () => {
  const list = [
    { name: "a", description: "On", type: 1, value: true }, { name: "h", type: 1, visible: false }, { name: "n", description: "Gain", type: 3, value: 2, details: { type: 1, min: -30, max: 30, step: 0.1 } },
    { name: "t", description: "Text", type: 4, value: { value: "hi" }, details: { type: 2 } }, { name: "p", description: "File", type: 5, value: "", details: { type: 0, filter: "Images (*.png)" } },
    { name: "l", description: "Mode", type: 6, value: 1, details: { items: [{ name: "One", value: 1 }] } }, { name: "b", description: "Go", type: 8 }, { name: "g", type: 12 },
  ];
  // As obs-studio-node's: one is made on the list it belongs to, at a number (one it can't read leaves a gap).
  const props = (all) => {
    class Prop { constructor(on, i) { assert.equal(on, me, "made on the list that's held"); if (all[i]?.bad) throw new Error("gone"); Object.assign(this, all[i]); } next() { assert.fail("next() isn't safe"); } }
    const me = { count: () => all.filter(Boolean).length, first: () => new Prop(me, 0) };
    return me;
  };
  const got = describeProps(props([list[0], undefined, ...list.slice(1)]));
  assert.deepEqual(got.map((p) => [p.name, p.kind]), [["a", "check"], ["n", "number"], ["t", "text"], ["p", "path"], ["l", "list"], ["b", "button"], ["g", "group"]]);
  assert.deepEqual(got[1], { name: "n", label: "Gain", kind: "number", value: 2, float: true, min: -30, max: 30, step: 0.1, slider: true });
  assert.equal(got[2].value, "hi");
  assert.deepEqual(describeProps(props([{ name: "x", type: 1 }, { bad: true }, { name: "y", type: 1 }])).length, 1);
  assert.deepEqual(describeProps(null), []);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { BROWSER_PROGRAMS, BROWSER_QUIET_MS, BROWSER_WAIT_MS, browserLoadNow, browserPaths, parkBrowser, unparkBrowser, warmFiles } from "../../src/engine/browserEngine.js";

/** A folder of names, with renames that can be made to fail. */
function fakeFs(names, { failRename = () => false } = {}) {
  const files = new Set(names);
  return {
    files,
    existsSync: (p) => files.has(p),
    renameSync: (from, to) => {
      if (failRename(from, to)) throw new Error("EBUSY");
      if (!files.has(from)) throw new Error("ENOENT");
      files.delete(from);
      files.add(to);
    },
  };
}

test("obs-browser stays in OBS's plugin folder; OBS's loader gets forward-slash paths, as from its own scan", () => {
  const p = browserPaths("C:\\Program Files\\WhosLive Studio\\resources\\obs-studio-node");
  assert.match(p.file, /obs-plugins.64bit.obs-browser\.dll$/);
  assert.equal(p.parked, p.file + ".wait");
  assert.equal(p.bin, "C:/Program Files/WhosLive Studio/resources/obs-studio-node/obs-plugins/64bit/obs-browser.dll");
  assert.equal(p.data, "C:/Program Files/WhosLive Studio/resources/obs-studio-node/data/obs-plugins/obs-browser");
  // The parked name isn't *.dll, nor *.DLL as an 8.3 short name (OBS-BR~1.WAI): OBS's plugin scan passes over it.
  assert.doesNotMatch(p.parked, /\.dll$/i);
});

test("parked while OBS starts, then back; a start that ended while it was parked is put right first", () => {
  const p = browserPaths("/osn");
  let fs = fakeFs([p.file]);
  assert.equal(parkBrowser(p, fs), true);
  assert.deepEqual([...fs.files], [p.parked]);
  assert.equal(unparkBrowser(p, fs), true);
  assert.deepEqual([...fs.files], [p.file]);
  // Left parked by a start that was cut short: back first, then parked for this start.
  fs = fakeFs([p.parked]);
  assert.equal(parkBrowser(p, fs), true);
  assert.equal(unparkBrowser(p, fs), true);
  assert.deepEqual([...fs.files], [p.file]);
});

test("when it can't be parked, OBS loads it with its other plugins, as before; none at all, nothing to do", () => {
  const p = browserPaths("/osn");
  const fs = fakeFs([p.file], { failRename: () => true });
  assert.equal(parkBrowser(p, fs), false);
  assert.deepEqual([...fs.files], [p.file]);
  assert.equal(parkBrowser(p, fakeFs([])), false);
});

test("putting it back tries a few times, and says so when it's still parked (then the overlay part doesn't load)", () => {
  const p = browserPaths("/osn");
  let fails = 2;
  const fs = fakeFs([p.parked], { failRename: () => fails-- > 0 });
  const slept = [];
  assert.equal(unparkBrowser(p, fs, { sleep: (ms) => slept.push(ms) }), true);
  assert.deepEqual(slept, [50, 50]);
  assert.deepEqual([...fs.files], [p.file]);
  const stuck = fakeFs([p.parked], { failRename: () => true });
  assert.equal(unparkBrowser(p, stuck, { tries: 3, sleep: () => undefined }), false);
});

test("CEF's program files are opened once each, libcef.dll first, every open queued before warmFiles returns", async () => {
  assert.equal(BROWSER_PROGRAMS[0], "libcef.dll");
  const opened = [];
  const closed = [];
  const open = async (p) => {
    opened.push(p.replace(/\\/g, "/"));
    if (p.endsWith("dxil.dll")) throw new Error("ENOENT");
    return { read: async () => ({ bytesRead: 2 }), close: async () => closed.push(p) };
  };
  const pending = warmFiles("/osn/obs-plugins/64bit", open, ["libcef.dll", "chrome_elf.dll", "dxil.dll"]);
  assert.deepEqual(opened, ["/osn/obs-plugins/64bit/libcef.dll", "/osn/obs-plugins/64bit/chrome_elf.dll", "/osn/obs-plugins/64bit/dxil.dll"]);
  const r = await pending;
  assert.equal(r.files, 2);
  assert.equal(closed.length, 2);
});

test("it loads when Studio wants an overlay, its files were looked at and calls have been quiet (or it waited long enough)", () => {
  const base = { wanted: true, warmed: true, now: 10_000, lastCall: 10_000 - BROWSER_QUIET_MS, since: 9_000 };
  assert.deepEqual(browserLoadNow(base), { now: true });
  assert.deepEqual(browserLoadNow({ ...base, wanted: false }), { now: false });
  assert.deepEqual(browserLoadNow({ ...base, warmed: false }), { now: false });
  assert.deepEqual(browserLoadNow({ ...base, lastCall: 9_900 }), { now: false, retryMs: BROWSER_QUIET_MS - 100 });
  assert.deepEqual(browserLoadNow({ ...base, lastCall: 10_000, since: 10_000 - BROWSER_WAIT_MS }), { now: true });
  assert.deepEqual(browserLoadNow({ ...base, lastCall: 10_000, since: 10_000 - BROWSER_WAIT_MS + 200 }), { now: false, retryMs: 200 });
});

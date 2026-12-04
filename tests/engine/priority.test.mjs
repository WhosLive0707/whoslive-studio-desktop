import { test } from "node:test";
import assert from "node:assert/strict";
import { beginEnginePriority, combinePriority, gpuChoice, gpuTryOrder, reportPriority } from "../../src/engine/priority.js";
import { applyWindowsPriority, parsePriorityOutput, priorityScript } from "../../src/engine/winPriority.js";

test("GPU priority follows OBS: Realtime first, High when hardware scheduling is on, then the next class down", () => {
  assert.deepEqual(gpuTryOrder(false), ["Realtime", "High", "AboveNormal"]);
  assert.deepEqual(gpuTryOrder(true), ["High", "AboveNormal"]);
  assert.equal(gpuChoice(false, { Realtime: false, High: true, AboveNormal: true }), "High");
  assert.equal(gpuChoice(true, { Realtime: true, High: true }), "High");
  assert.equal(gpuChoice(false, { Realtime: false, High: false, AboveNormal: false }), null);
  assert.equal(gpuChoice(false, { Realtime: true }), "Realtime");
});

test("priority is Above Normal on the engine, and a failure or a non-Windows machine leaves the rest unset", async () => {
  const linux = [];
  let native = 0;
  const first = beginEnginePriority({
    platform: "linux",
    rootPid: 10,
    setProcess: () => true,
    applyNative: () => {
      native++;
      return { process: "AboveNormal", gpu: "High" };
    },
    onResult: (r) => linux.push(r),
  });
  assert.deepEqual(first, { process: "AboveNormal", gpu: null });
  await new Promise((r) => setImmediate(r));
  assert.equal(native, 0);
  assert.deepEqual(linux, [{ process: "AboveNormal", gpu: null }]);

  const failed = [];
  beginEnginePriority({
    platform: "darwin",
    rootPid: 10,
    setProcess: () => {
      throw new Error("access denied");
    },
    applyNative: () => {
      native++;
    },
    onResult: (r) => failed.push(r),
  });
  assert.deepEqual(failed, [{ process: null, gpu: null }]);
  assert.equal(native, 0);

  const seen = [];
  beginEnginePriority({
    platform: "win32",
    rootPid: 42,
    setProcess: () => {
      throw new Error("access denied");
    },
    applyNative: async () => ({ process: "AboveNormal", gpu: "High" }),
    onResult: (r) => seen.push(r),
  });
  assert.deepEqual(seen[0], { process: null, gpu: null });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(seen.at(-1), { process: "AboveNormal", gpu: "High" });

  const kept = [];
  beginEnginePriority({
    platform: "win32",
    rootPid: 42,
    setProcess: () => true,
    applyNative: async () => {
      throw new Error("powershell missing");
    },
    onResult: (r) => kept.push(r),
  });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(kept, [{ process: "AboveNormal", gpu: null }]);
  assert.deepEqual(combinePriority("AboveNormal", { gpu: "Realtime" }), { process: "AboveNormal", gpu: "Realtime" });
  assert.deepEqual(reportPriority({ process: "High", gpu: "Low" }), { process: null, gpu: null });
});

test("the Windows priority call is skipped off Windows and when it fails, and a script result is read back", async () => {
  let ran = false;
  const skipped = await applyWindowsPriority(10, {
    platform: "linux",
    execFile: () => {
      ran = true;
    },
  });
  assert.equal(skipped.skipped, "platform");
  assert.equal(ran, false);

  const broken = await applyWindowsPriority(10, {
    platform: "win32",
    execFile: (_f, _a, _o, cb) => cb(new Error("failed")),
  });
  assert.deepEqual(broken, { found: false, process: null, gpu: null, skipped: "error" });

  const ok = await applyWindowsPriority(10, {
    platform: "win32",
    execFile: (_f, args, _o, cb) => {
      assert.match(args[3], /\$root = 10/);
      assert.match(args[3], /if \(\$hags\) \{ 4,3 \} else \{ 5,4,3 \}/);
      cb(null, "found=1\r\nprocess=AboveNormal\r\ngpu=High\r\n");
    },
  });
  assert.deepEqual(ok, { found: true, process: "AboveNormal", gpu: "High", skipped: null });
  assert.deepEqual(parsePriorityOutput("found=0\nprocess=fail\ngpu=fail\n"), { found: false, process: null, gpu: null });
  assert.match(priorityScript(7), /\$root = 7/);
});

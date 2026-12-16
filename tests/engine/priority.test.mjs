import { test } from "node:test";
import assert from "node:assert/strict";
import { beginEnginePriority, combinePriority, gpuChoice, gpuTryOrder, IDLE_PRIORITY, LIVE_PRIORITY, processPriorityFor, reportPriority } from "../../src/engine/priority.js";
import { applyWindowsPriority, parsePriorityOutput, priorityScript } from "../../src/engine/winPriority.js";

test("GPU priority follows OBS: Realtime first, High when hardware scheduling is on, then the next class down", () => {
  assert.deepEqual(gpuTryOrder(false), ["Realtime", "High", "AboveNormal"]);
  assert.deepEqual(gpuTryOrder(true), ["High", "AboveNormal"]);
  assert.equal(gpuChoice(false, { Realtime: false, High: true, AboveNormal: true }), "High");
  assert.equal(gpuChoice(true, { Realtime: true, High: true }), "High");
  assert.equal(gpuChoice(false, { Realtime: false, High: false, AboveNormal: false }), null);
  assert.equal(gpuChoice(false, { Realtime: true }), "Realtime");
});

test("the engine runs at OBS's default priority, Above Normal only while it streams or records", () => {
  assert.equal(IDLE_PRIORITY, "Normal");
  assert.equal(LIVE_PRIORITY, "AboveNormal");
  assert.equal(processPriorityFor({}), "Normal");
  assert.equal(processPriorityFor(), "Normal");
  assert.equal(processPriorityFor({ streaming: true }), "AboveNormal");
  assert.equal(processPriorityFor({ recording: true }), "AboveNormal");
  assert.equal(processPriorityFor({ streaming: false, recording: false }), "Normal");
  assert.deepEqual(reportPriority({ process: "Normal", gpu: "High" }), { process: "Normal", gpu: "High" });
  assert.deepEqual(reportPriority({ process: "AboveNormal", gpu: "High" }), { process: "AboveNormal", gpu: "High" });
});

test("priority starts at Normal on the engine, and a failure or a non-Windows machine leaves the rest unset", async () => {
  const linux = [];
  const asked = [];
  let native = 0;
  const first = beginEnginePriority({
    platform: "linux",
    rootPid: 10,
    setProcess: (name) => {
      asked.push(name);
      return true;
    },
    applyNative: () => {
      native++;
      return { gpu: "High" };
    },
    onResult: (r) => linux.push(r),
  });
  assert.deepEqual(asked, ["Normal"]);
  assert.deepEqual(first, { process: "Normal", gpu: null });
  await new Promise((r) => setImmediate(r));
  assert.equal(native, 0);
  assert.deepEqual(linux, [{ process: "Normal", gpu: null }]);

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
    applyNative: async () => ({ found: true, gpu: "High" }),
    onResult: (r) => seen.push(r),
  });
  assert.deepEqual(seen[0], { process: null, gpu: null });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(seen.at(-1), { process: null, gpu: "High" });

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
  assert.deepEqual(kept, [{ process: "Normal", gpu: null }]);
  assert.deepEqual(combinePriority("Normal", { gpu: "Realtime" }), { process: "Normal", gpu: "Realtime" });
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
  assert.deepEqual(broken, { found: false, gpu: null, skipped: "error" });

  const ok = await applyWindowsPriority(10, {
    platform: "win32",
    execFile: (_f, args, _o, cb) => {
      assert.match(args[3], /\$root = 10/);
      assert.match(args[3], /if \(\$hags\) \{ 4,3 \} else \{ 5,4,3 \}/);
      cb(null, "found=1\r\ngpu=High\r\n");
    },
  });
  assert.deepEqual(ok, { found: true, gpu: "High", skipped: null });
  assert.deepEqual(parsePriorityOutput("found=0\ngpu=fail\n"), { found: false, gpu: null });
  assert.match(priorityScript(7), /\$root = 7/);
  // The processor priority is obs-studio-node's to set (Normal, like OBS): the script only sets the GPU class.
  assert.doesNotMatch(priorityScript(7), /SetPriorityClass|0x8000|process=/);
  assert.match(priorityScript(7), /D3DKMTSetProcessSchedulingPriorityClass/);
});

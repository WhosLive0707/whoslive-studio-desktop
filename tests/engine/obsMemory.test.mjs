import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryReportOf, parseObsProcessCsv, scopedObsMemory } from "../../src/obsMemory.js";

test("only obs64 and its browser pages descended from this app are counted", () => {
  const rows = [
    { name: "obs64.exe", pid: 20, ppid: 10, mb: 400 },
    { name: "obs-browser-page.exe", pid: 21, ppid: 20, mb: 150 },
    { name: "obs-browser-page.exe", pid: 22, ppid: 20, mb: 80 },
    { name: "obs64.exe", pid: 90, ppid: 1, mb: 900 },
    { name: "obs-browser-page.exe", pid: 91, ppid: 90, mb: 300 },
  ];
  assert.deepEqual(scopedObsMemory(rows, [10, 11]), { obs64: 400, browserPages: 230, browserPageCount: 2 });
  assert.deepEqual(scopedObsMemory(rows, []), { obs64: 0, browserPages: 0, browserPageCount: 0 });
});

test("a process listing is read as name, pid, parent and working set", () => {
  const csv = `"Name","ProcessId","ParentProcessId","WorkingSetSize"\r\n"obs64.exe","20","10","419430400"\r\n"OBS64.EXE","90","1","1048576"\r\n"notepad.exe","3","1","100"\r\n`;
  const rows = parseObsProcessCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].mb, 400);
  assert.deepEqual(scopedObsMemory(rows, [10]), { obs64: 400, browserPages: 0, browserPageCount: 0 });
});

test("the memory report names the priority that was applied, and drops a class that was not", () => {
  const report = memoryReportOf([{ mb: 10 }, { mb: 5 }], { obs64: 400, browserPages: 20, browserPageCount: 1 }, { process: "AboveNormal", gpu: "High" });
  assert.equal(report.totalMb, 435);
  assert.deepEqual(report.priority, { process: "AboveNormal", gpu: "High" });
  assert.deepEqual(memoryReportOf([], { obs64: 0, browserPages: 0, browserPageCount: 0 }, { process: "Realtime", gpu: "nope" }).priority, { process: null, gpu: null });
});

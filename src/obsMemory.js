// Studio's memory report used to add up every obs64.exe on the PC, so a creator who also had OBS open
// saw OBS's memory charged to Studio. Only the engine this app started (and the browser pages it spawned) counts.
import { reportPriority } from "./engine/priority.js";

const OBS_NAMES = new Set(["obs64.exe", "obs-browser-page.exe"]);

/** Rows from a process listing: { name, pid, ppid, mb }. Names are compared case-insensitively. */
export function scopedObsMemory(rows, rootPids) {
  const roots = new Set((rootPids ?? []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0));
  const obs = (rows ?? [])
    .map((r) => ({ name: String(r?.name ?? "").toLowerCase(), pid: Number(r?.pid), ppid: Number(r?.ppid), mb: Math.max(0, Math.round(Number(r?.mb) || 0)) }))
    .filter((r) => OBS_NAMES.has(r.name) && Number.isInteger(r.pid) && r.pid > 0);
  const keep = new Set(roots);
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of obs) {
      if (keep.has(r.pid) || !keep.has(r.ppid)) continue;
      keep.add(r.pid);
      grew = true;
    }
  }
  const out = { obs64: 0, browserPages: 0, browserPageCount: 0 };
  for (const r of obs) {
    if (!keep.has(r.pid) || roots.has(r.pid)) continue;
    if (r.name === "obs64.exe") out.obs64 += r.mb;
    else {
      out.browserPages += r.mb;
      out.browserPageCount++;
    }
  }
  return out;
}

/**
 * PowerShell ConvertTo-Csv of Win32_Process (Name, ProcessId, ParentProcessId, WorkingSetSize).
 * WorkingSetSize is bytes. A header row is skipped. Anything we can't read is left out.
 */
export function parseObsProcessCsv(csv) {
  const rows = [];
  for (const line of String(csv ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cols = line.split('","').map((c) => c.replace(/^"|"$/g, "").trim());
    const name = (cols[0] ?? "").toLowerCase();
    if (!OBS_NAMES.has(name)) continue;
    const pid = Number(cols[1]);
    const ppid = Number(cols[2]);
    const bytes = Number(String(cols[3] ?? "").replace(/[^0-9]/g, ""));
    if (!Number.isInteger(pid) || pid <= 0) continue;
    rows.push({ name, pid, ppid: Number.isInteger(ppid) ? ppid : 0, mb: Math.round((Number.isFinite(bytes) ? bytes : 0) / (1024 * 1024)) });
  }
  return rows;
}

/** The memory report Studio polls: the app's processes, this app's OBS, and the priority that was actually applied. */
export function memoryReportOf(procs, obs, priority) {
  const safe = Array.isArray(procs) ? procs : [];
  const o = obs && typeof obs === "object" ? obs : { obs64: 0, browserPages: 0, browserPageCount: 0 };
  return {
    procs: safe,
    obs: o,
    totalMb: safe.reduce((a, p) => a + (Number(p?.mb) || 0), 0) + (Number(o.obs64) || 0) + (Number(o.browserPages) || 0),
    priority: reportPriority(priority),
  };
}

// Turn one run's samples into a row, then a CSV and a markdown table. Pure.

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const p95 = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)];
};
const round = (v, d = 1) => (v == null ? "" : String(Math.round(v * 10 ** d) / 10 ** d));

const inWindow = (rows, t0, t1) => (rows ?? []).filter((r) => r.t >= t0 && r.t <= t1);

/**
 * One app's measured window.
 * `stats` rows use either OBS GetStats names or the engine's stats event.
 * Render-lag percent prefers renderSkipped/renderTotal when OBS sent them.
 * Studio's event has a lagged-frame counter and no render total, so the percent is
 * lagged frames divided by targetFps * seconds (100 means every frame missed).
 */
export function summarizeRun(run) {
  const t0 = run.t0 + (run.warmupMs ?? 0);
  const t1 = run.t1 ?? t0;
  const measuredSec = Math.max(0, (t1 - t0) / 1000);
  const samples = inWindow(run.samples, t0, t1).filter((s) => num(s.cpuCorePct) != null);
  const stats = inWindow(run.stats, t0, t1);
  const gpu = inWindow(run.gpuFps, t0, t1).map((g) => g.fps).filter((n) => num(n) != null);
  const cpu = samples.map((s) => s.cpuCorePct);
  const ram = samples.map((s) => s.ramMb).filter((n) => num(n) != null);
  const gpu3d = samples.map((s) => s.gpu3d).filter((n) => num(n) != null);
  const render = stats.map((s) => num(s.renderMs)).filter((n) => n != null);
  const fps = stats.map((s) => num(s.fps)).filter((n) => n != null);

  let renderLagPct = null;
  let encoderLagPct = null;
  let laggedFrames = null;
  let skippedFrames = null;
  if (stats.length >= 2) {
    const a = stats[0];
    const b = stats[stats.length - 1];
    const d = (k) => Math.max(0, (num(b[k]) ?? 0) - (num(a[k]) ?? 0));
    if (num(b.renderTotal) != null && d("renderTotal") > 0) {
      renderLagPct = (d("renderSkipped") / d("renderTotal")) * 100;
      laggedFrames = d("renderSkipped");
    } else if (num(b.lagged) != null || num(b.laggedFrames) != null) {
      laggedFrames = d("lagged") || d("laggedFrames");
      const target = (run.targetFps ?? 60) * measuredSec;
      renderLagPct = target > 0 ? Math.min(100, (laggedFrames / target) * 100) : null;
    }
    if (num(b.outputTotal) != null && d("outputTotal") > 0) {
      encoderLagPct = (d("outputSkipped") / d("outputTotal")) * 100;
      skippedFrames = d("outputSkipped");
    } else if (num(b.skipped) != null || num(b.skippedFrames) != null) {
      skippedFrames = d("skipped") || d("skippedFrames");
      const encoded = d("encoded") || d("encodedFrames") || d("total") || d("totalFrames");
      const denom = skippedFrames + encoded;
      encoderLagPct = denom > 0 ? (skippedFrames / denom) * 100 : null;
    }
  }

  const roles = new Map();
  for (const s of samples) {
    const byRole = new Map();
    for (const p of s.procs ?? []) {
      const role = p.role || "other";
      const cur = byRole.get(role) ?? { cpu: 0, ram: 0 };
      cur.cpu += num(p.cpuCorePct) ?? 0;
      cur.ram += num(p.ramMb) ?? 0;
      byRole.set(role, cur);
    }
    for (const [role, v] of byRole) {
      const cur = roles.get(role) ?? { cpu: [], ram: [] };
      cur.cpu.push(v.cpu);
      cur.ram.push(v.ram);
      roles.set(role, cur);
    }
  }
  const processes = [...roles.entries()]
    .map(([role, v]) => ({ role, cpuCorePct: avg(v.cpu), ramMb: avg(v.ram) }))
    .sort((a, b) => (b.cpuCorePct ?? 0) - (a.cpuCorePct ?? 0));

  const gameFps = median(gpu);
  const base = num(run.baselineFps);
  return {
    id: run.id,
    label: run.label,
    ok: run.ok !== false,
    error: run.error ?? "",
    note: run.note ?? "",
    measuredSec: Math.round(measuredSec),
    cpuCorePct: avg(cpu),
    cpuCoreP95: p95(cpu),
    ramMb: avg(ram),
    ramPeakMb: ram.length ? Math.max(...ram) : null,
    gpu3d: avg(gpu3d),
    renderMs: avg(render),
    outputFps: avg(fps),
    renderLagPct,
    laggedFrames,
    encoderLagPct,
    skippedFrames,
    gameFps,
    baselineFps: base,
    gameFpsRatio: gameFps != null && base ? gameFps / base : null,
    processes,
    samples: samples.length,
    stats: stats.length,
  };
}

const COLS = [
  ["id", (r) => r.id],
  ["label", (r) => r.label],
  ["ok", (r) => (r.ok ? "yes" : "no")],
  ["measured_s", (r) => r.measuredSec],
  ["cpu_core_pct", (r) => round(r.cpuCorePct)],
  ["cpu_core_p95", (r) => round(r.cpuCoreP95)],
  ["ram_mb", (r) => round(r.ramMb, 0)],
  ["ram_peak_mb", (r) => round(r.ramPeakMb, 0)],
  ["gpu_3d_pct", (r) => round(r.gpu3d)],
  ["render_ms", (r) => round(r.renderMs, 2)],
  ["output_fps", (r) => round(r.outputFps)],
  ["render_lag_pct", (r) => round(r.renderLagPct, 2)],
  ["render_lagged_frames", (r) => r.laggedFrames ?? ""],
  ["encoder_lag_pct", (r) => round(r.encoderLagPct, 2)],
  ["encoder_skipped_frames", (r) => r.skippedFrames ?? ""],
  ["game_fps", (r) => round(r.gameFps)],
  ["game_fps_baseline", (r) => round(r.baselineFps)],
  ["game_fps_ratio", (r) => round(r.gameFpsRatio, 3)],
  ["error", (r) => (r.error || "").replaceAll("\n", " ")],
];

const cell = (v) => {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

export function toCsv(rows) {
  const head = COLS.map(([k]) => k).join(",");
  const body = rows.map((r) => COLS.map(([, f]) => cell(f(r))).join(","));
  return [head, ...body].join("\n") + "\n";
}

const md = (v, d = 1) => (v == null || v === "" ? "—" : round(v, d));

export function toMarkdown(rows, { title = "Benchmark", adapter = "", encoder = "", when = "" } = {}) {
  const lines = [
    `# ${title}`,
    "",
    [when, encoder && `Encoder: ${encoder}`, adapter && `GPU load adapter: ${adapter}`].filter(Boolean).join(" · "),
    "",
    "CPU is the sum of every process in that app, where 100 is one full core. RAM is the summed working set. Render lag for OBS is skipped renders divided by rendered frames. Render lag for Studio is lagged frames divided by the 60 fps target over the measured minute, because the engine's stats event has no render total. Game fps is the median of the concurrent spinning load; the ratio is that median divided by the same load running alone.",
    "",
    "| App | CPU (cores %) | RAM MB | GPU 3D % | Render ms | Output fps | Render lag % | Encoder lag % | Game fps | vs alone |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];
  for (const r of rows) {
    if (!r.ok) {
      lines.push(`| ${r.label} | | | | | | | | | |`);
      lines.push(`| | ${r.error || r.note || "no numbers"} | | | | | | | | |`);
      continue;
    }
    lines.push(`| ${r.label} | ${md(r.cpuCorePct)} | ${md(r.ramMb, 0)} | ${md(r.gpu3d)} | ${md(r.renderMs, 2)} | ${md(r.outputFps)} | ${md(r.renderLagPct, 2)} | ${md(r.encoderLagPct, 2)} | ${md(r.gameFps)} | ${md(r.gameFpsRatio, 3)} |`);
  }
  lines.push("");
  lines.push("## Process split");
  lines.push("");
  lines.push("Average over the measured window. `cef-renderer` is a Chromium renderer inside OBS (an overlay plane or a browser source). `electron-main` is Studio's window. `ffmpeg` is Studio's local copy bridge.");
  lines.push("");
  lines.push("| App | Role | CPU (cores %) | RAM MB |");
  lines.push("|---|---|---:|---:|");
  for (const r of rows) {
    if (!r.ok) continue;
    if (!r.processes.length) lines.push(`| ${r.label} | (no samples) | | |`);
    for (const p of r.processes) lines.push(`| ${r.label} | ${p.role} | ${md(p.cpuCorePct)} | ${md(p.ramMb, 0)} |`);
  }
  lines.push("");
  return lines.join("\n");
}

export function processesCsv(rows) {
  const lines = ["app,role,cpu_core_pct,ram_mb"];
  for (const r of rows) {
    for (const p of r.processes ?? []) lines.push([r.id, p.role, round(p.cpuCorePct), round(p.ramMb, 0)].join(","));
  }
  return lines.join("\n") + "\n";
}

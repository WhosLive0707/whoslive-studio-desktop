// Soak test of the real engine on Windows (CI: .github/workflows/native-engine.yml). Streams with x264 to a stand-in
// relay on this machine for ~10 minutes while switching between two scenes 300 times, the way a creator flips scenes
// during a long stream. Scene A: a color, the screen, an animated browser page (like an alerts widget) and Studio's
// overlay page. Scene B: a color, the screen and a second animated browser page. Every 30 switches it records the
// memory and CPU of OBS (obs64), its browser pages (obs-browser-page) and this app, and at the end it fails if memory
// kept growing after the first minutes, browser pages piled up, the stream stalled, or the engine reported errors.
// Exit code 0 is a pass. Never points at a real relay or platform.
import { app, BrowserWindow } from "electron";
import { execFileSync } from "node:child_process";
import http from "node:http";
import os from "node:os";
import { WebSocketServer } from "ws";
import { EngineClient, engineAvailable, engineDir } from "../src/engine/client.js";
import { OverlayFeed } from "../src/engine/overlayFeed.js";

const SWITCHES = Number(process.env.WL_SOAK_SWITCHES || 300);
const EVERY_MS = Number(process.env.WL_SOAK_EVERY_MS || 2000);
const SAMPLE_EVERY = 30;
const WARMUP = 60; // switches before the baseline sample: caches, the first browser pages and the encoder settle
const MAX_OBS_GROWTH_MB = 150;
const MAX_PAGE_GROWTH_MB = 150;
const MAX_APP_GROWTH_MB = 150;

const fail = (msg) => {
  console.error(`SOAK FAIL: ${msg}`);
  app.exit(1);
};
const step = (msg) => console.log(`soak: ${msg}`);

/** A stand-in for Studio's compositor script: redraws a moving bar, like an animated overlay. */
const FAKE_COMPOSITOR = `let c = null, x = 0;
self.onmessage = (e) => {
  const m = e.data;
  if (m.type === "initCanvas") c = m.canvas.getContext("2d");
  else if (m.type === "scene" && c) setInterval(() => {
    c.clearRect(0, 0, c.canvas.width, c.canvas.height);
    c.fillStyle = "#ff00ff";
    c.fillRect(x = (x + 16) % c.canvas.width, 0, 120, 80);
  }, 33);
};`;

/** An animated web page, like an alerts or goal widget: a canvas redrawn every frame plus some DOM churn. */
const WIDGET = (hue) => `<!doctype html><html><body style="margin:0;background:transparent">
<canvas id=c width=800 height=200></canvas><div id=d style="color:#fff;font:24px sans-serif"></div>
<script>
const c = document.getElementById('c').getContext('2d'); let t = 0;
(function f(){ t++; c.clearRect(0,0,800,200); c.fillStyle='hsl(${hue},80%,55%)'; c.fillRect((t*6)%800,40,140,120);
  if (t % 30 === 0) document.getElementById('d').textContent = 'New follower #' + t; requestAnimationFrame(f); })();
</script></body></html>`;

/** obs64 / obs-browser-page: private MB and CPU seconds per process, from Win32_Process (what the app's memory report uses). */
function osProcs() {
  const ps = "Get-CimInstance Win32_Process -Filter \"Name = 'obs64.exe' OR Name = 'obs-browser-page.exe'\" | Select-Object Name,ProcessId,PrivatePageCount,WorkingSetSize,KernelModeTime,UserModeTime | ConvertTo-Csv -NoTypeInformation";
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: 20000, windowsHide: true });
    const rows = [];
    for (const line of out.split(/\r?\n/).slice(1)) {
      if (!line.trim()) continue;
      const c = line.split('","').map((x) => x.replace(/^"|"$/g, ""));
      const name = (c[0] || "").toLowerCase().replace(/\.exe$/, "");
      rows.push({ Name: name, Id: Number(c[1]), PrivateMemorySize64: Number(c[2]) || Number(c[3]) || 0, CPU: ((Number(c[4]) || 0) + (Number(c[5]) || 0)) / 1e7 });
    }
    return rows;
  } catch (e) {
    console.log(`soak: process listing failed: ${e?.message ?? e}`);
    return [];
  }
}

function sample(label, t0) {
  const procs = osProcs();
  const sum = (name) => procs.filter((p) => p.Name === name).reduce((a, p) => a + (p.PrivateMemorySize64 || 0), 0) / 1048576;
  const cpu = (name) => procs.filter((p) => p.Name === name).reduce((a, p) => a + (p.CPU || 0), 0);
  const appMb = app.getAppMetrics().reduce((a, m) => a + (m.memory?.privateBytes ?? m.memory?.workingSetSize ?? 0), 0) / 1024;
  const s = {
    label,
    secs: Math.round((Date.now() - t0) / 1000),
    obsMb: Math.round(sum("obs64")),
    pagesMb: Math.round(sum("obs-browser-page")),
    pages: procs.filter((p) => p.Name === "obs-browser-page").length,
    appMb: Math.round(appMb),
    obsCpuS: Math.round(cpu("obs64") * 10) / 10,
    pagesCpuS: Math.round(cpu("obs-browser-page") * 10) / 10,
  };
  step(`sample ${JSON.stringify(s)}`);
  return s;
}

app.whenReady().then(async () => {
  try {
    if (!engineAvailable()) return fail(`engine not found in ${engineDir()}`);
    const win = new BrowserWindow({ width: 1280, height: 800, show: true });
    await win.loadURL("about:blank");
    const events = [];
    const engineErrors = [];
    const client = new EngineClient({
      version: "soak",
      log: (s, l, m) => {
        if (l === "error") engineErrors.push(`${s}: ${m}`);
      },
    });
    client.setOwner(win.webContents);
    win.webContents.send = (_ch, event, data) => events.push({ event, data });
    await client.call("init", {});
    const dev = await client.call("devices");

    // Local pages: two animated widgets and the overlay's compositor stand-in.
    const site = http.createServer((req, res) => {
      if (req.url === "/assets/compositor.worker-soak.js") {
        res.writeHead(200, { "Content-Type": "text/javascript" });
        res.end(FAKE_COMPOSITOR);
      } else if (req.url === "/w1") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(WIDGET(190));
      } else if (req.url === "/w2") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(WIDGET(30));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((r) => site.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${site.address().port}`;
    const feed = new OverlayFeed({ log: () => undefined });
    const ov = await feed.start(base);
    feed.post({ type: "scene", scene: { id: "soak", name: "Soak", layers: [] }, fade: false });
    const ovUrl = `http://127.0.0.1:${ov.port}/overlay.html?worker=/assets/compositor.worker-soak.js&key=${ov.key}&w=1920&h=1080&fps=30&plane=0`;

    const canvas = { width: 1920, height: 1080, fps: 30 };
    const screen = dev.monitors[0] ? [{ id: "screen", kind: "display", monitor: dev.monitors[0].id }] : [];
    const screenL = dev.monitors[0] ? [{ id: "L-screen", source: "screen", x: 960, y: 0, w: 960, h: 540 }] : [];
    const A = {
      canvas,
      sources: [{ id: "bgA", kind: "color", color: "#18c2b4" }, ...screen, { id: "w1", kind: "browser", url: `${base}/w1`, width: 800, height: 200 }, { id: "ov", kind: "overlay", url: ovUrl, fps: 30 }, { id: "speakers", kind: "speakers" }],
      layers: [{ id: "L-bgA", source: "bgA", x: 0, y: 0, w: 1920, h: 1080, fit: "fill" }, ...screenL, { id: "L-w1", source: "w1", x: 100, y: 800, w: 800, h: 200 }, { id: "L-ov", source: "ov", x: 0, y: 0, w: 1920, h: 1080, fit: "fill" }],
    };
    const B = {
      canvas,
      sources: [{ id: "bgB", kind: "color", color: "#202040" }, ...screen, { id: "w2", kind: "browser", url: `${base}/w2`, width: 800, height: 200 }, { id: "speakers", kind: "speakers" }],
      layers: [{ id: "L-bgB", source: "bgB", x: 0, y: 0, w: 1920, h: 1080, fit: "fill" }, ...screenL, { id: "L-w2", source: "w2", x: 1000, y: 800, w: 800, h: 200 }],
    };
    await client.call("setScene", A);

    const got = { bytes: 0, ended: false };
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((r) => wss.on("listening", r));
    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "ready", sid: "soak", dests: ["Local"], dry: false }));
      ws.on("message", (d, bin) => {
        if (!bin) {
          if (JSON.parse(String(d)).type === "end") got.ended = true;
          return;
        }
        got.bytes += d.length;
      });
    });
    const start = await client.call("startStream", { url: `ws://127.0.0.1:${wss.address().port}/ingest?t=soak`, kbps: 3000, prefer: "obs_x264" });
    step(`streaming with ${start.encoder.label}; ${SWITCHES} switches every ${EVERY_MS} ms`);
    const t0 = Date.now();
    await new Promise((r) => setTimeout(r, 5000));

    const samples = [sample("start", t0)];
    let baseline = null;
    let lastBytes = got.bytes;
    let stalls = 0;
    for (let i = 1; i <= SWITCHES; i++) {
      await client.call("setScene", i % 2 ? B : A);
      await new Promise((r) => setTimeout(r, EVERY_MS));
      if (i % SAMPLE_EVERY === 0) {
        const s = sample(`switch ${i}`, t0);
        samples.push(s);
        if (i === WARMUP) baseline = s;
        if (got.bytes <= lastBytes) stalls++;
        lastBytes = got.bytes;
        const stats = events.filter((e) => e.event === "stats").at(-1)?.data;
        if (stats) step(`stats ${JSON.stringify(stats)}`);
      }
    }
    await client.call("setScene", A);
    await new Promise((r) => setTimeout(r, 70_000)); // past the 60 s park window: anything parked is released
    const end = sample("after park window", t0);
    samples.push(end);

    await client.call("stopStream");
    for (let i = 0; i < 50 && !events.some((e) => e.event === "closed"); i++) await new Promise((r) => setTimeout(r, 100));
    const mins = (Date.now() - t0) / 60000;
    step(`streamed ${Math.round(mins * 10) / 10} min, relay got ${Math.round(got.bytes / 1048576)} MB`);

    // Growth after warmup, using the lowest of the last three samples (memory moves a little with every switch).
    const tail = samples.slice(-3);
    const low = (k) => Math.min(...tail.map((s) => s[k]));
    const b = baseline ?? samples[1];
    const growth = { obsMb: low("obsMb") - b.obsMb, pagesMb: low("pagesMb") - b.pagesMb, appMb: low("appMb") - b.appMb, pages: end.pages - b.pages };
    step(`growth after warmup ${JSON.stringify(growth)}`);
    const cpuPct = (k) => Math.round((((end[k] - samples[0][k]) / ((end.secs - samples[0].secs) || 1)) * 100) / Math.max(1, os.cpus().length));
    step(`avg CPU (share of all cores): obs64 ${cpuPct("obsCpuS")}%, browser pages ${cpuPct("pagesCpuS")}%`);

    const problems = [];
    if (!samples.some((x) => x.obsMb > 0)) problems.push("couldn't read obs64's memory (the soak would be blind)");
    if (growth.obsMb > MAX_OBS_GROWTH_MB) problems.push(`obs64 grew ${growth.obsMb} MB after warmup`);
    if (growth.pagesMb > MAX_PAGE_GROWTH_MB) problems.push(`browser pages grew ${growth.pagesMb} MB after warmup`);
    if (growth.appMb > MAX_APP_GROWTH_MB) problems.push(`app grew ${growth.appMb} MB after warmup`);
    if (end.pages > 6) problems.push(`${end.pages} browser page processes left (scene A needs 2-3)`);
    if (stalls) problems.push(`stream stalled in ${stalls} sample windows`);
    if (!got.ended) problems.push("relay never got the end message");
    if (engineErrors.length) problems.push(`engine errors: ${engineErrors.slice(0, 5).join(" | ")}`);
    if (events.some((e) => e.event === "source-error")) problems.push("a source failed to start");

    feed.stop();
    site.close();
    client.stop();
    wss.close();
    if (problems.length) return fail(problems.join("; "));
    step("PASS");
    setTimeout(() => app.exit(0), 1500);
  } catch (e) {
    fail(e?.stack ?? e);
  }
});

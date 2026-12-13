// Studio's real engine path for the benchmark. Runs under Electron, the same way the app does:
// EngineClient, the overlay page, and (while live) the window compositor capped at 10 fps.
//
// WL_BENCH_MODE=overlay  two full-canvas overlay planes (image+GIF, and chat+alert), plus the moving video.
// WL_BENCH_MODE=native   the same video, image and GIF as OBS image/media sources, and one overlay plane for chat+alert.
// The app's own scene code is not modified. This only drives it.
import { app, BrowserWindow } from "electron";
import { createWriteStream, readFileSync, writeSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";
import { EngineClient, engineAvailable, engineDir } from "../../src/engine/client.js";
import { OverlayFeed } from "../../src/engine/overlayFeed.js";
import { studioFrameRate } from "../../src/studioPace.js";

const mode = process.env.WL_BENCH_MODE === "native" ? "native" : "overlay";
const seconds = Math.max(10, Number(process.env.WL_BENCH_SECONDS) || 180);
const warmup = Math.max(0, Number(process.env.WL_BENCH_WARMUP) || 20);
const assets = process.env.WL_BENCH_ASSETS;
const compositorPath = process.env.WL_BENCH_COMPOSITOR;
const outPath = process.env.WL_BENCH_OUT;
const kbps = Number(process.env.WL_BENCH_KBPS) || 6000;
const prefer = process.env.WL_BENCH_ENCODER || "obs_x264";
const windowHtml = process.env.WL_BENCH_WINDOW;

const say = (line) => writeSync(1, `${line}\n`);
const fail = (msg) => {
  console.error(`BENCH_FAIL ${msg}`);
  app.exit(1);
};

app.commandLine.appendSwitch("disable-renderer-backgrounding");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

app.whenReady().then(async () => {
  const out = outPath ? createWriteStream(outPath, { flags: "a" }) : null;
  const writeStat = (row) => {
    const line = JSON.stringify(row);
    out?.write(line + "\n");
  };
  try {
    if (!engineAvailable()) return fail(`engine not found in ${engineDir()}`);
    if (!assets || !compositorPath) return fail("assets or compositor path missing");
    const video = path.resolve(assets, "motion.mp4");
    const logo = path.resolve(assets, "logo.png");
    const gif = path.resolve(assets, "spark.gif");
    const script = readFileSync(compositorPath);

    const win = new BrowserWindow({
      width: 1600,
      height: 950,
      show: true,
      backgroundColor: "#070b12",
      webPreferences: { backgroundThrottling: false, contextIsolation: true },
    });
    win.webContents.setFrameRate(studioFrameRate({ live: false }));
    if (windowHtml) await win.loadFile(windowHtml);

    const events = [];
    const client = new EngineClient({
      version: "bench",
      log: (s, l, m) => console.error(`engine ${l} ${s}: ${m}`),
    });
    client.setOwner(win.webContents);
    win.webContents.send = (_ch, event, data) => {
      events.push({ event, data });
      if (event === "stats") writeStat({ t: Date.now(), source: "engine", ...data });
    };

    await client.call("init", {});
    const dev = await client.call("devices");
    if (!dev.encoders?.some((e) => e.id === prefer)) return fail(`encoder ${prefer} is not available (${(dev.encoders || []).map((e) => e.id).join(", ")})`);

    const site = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname === "/assets/bench-compositor.js") {
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
        res.end(script);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((r) => site.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${site.address().port}`;

    const hellos = new Set();
    const feed = new OverlayFeed({
      log: (s, l, m) => console.error(`overlay ${l} ${s}: ${m}`),
      onPage: (m) => {
        if (m?.type === "hello" && m.page) hellos.add(m.page);
        if (m?.type === "pace") void client.call("setOverlayPace", { page: m.page, fps: m.fps }).catch(() => undefined);
      },
    });
    const ov = await feed.start(origin);
    const page = (plane) => `http://127.0.0.1:${ov.port}/overlay.html?worker=/assets/bench-compositor.js&key=${ov.key}&w=1920&h=1080&fps=30&plane=${plane}`;

    const want = mode === "native" ? ["m1"] : ["m0", "m1"];
    if (mode === "overlay") {
      feed.post({
        type: "scene",
        fade: false,
        scene: { id: "bench", layers: [
          { id: "img", sourceId: "logo" },
          { id: "gif", sourceId: "spark" },
          { id: "chat", sourceId: "@chat" },
          { id: "alert", sourceId: "@alertbox" },
        ] },
      });
      feed.post({ type: "planes", planes: { 0: { layers: ["img", "gif"], top: false }, 1: { layers: ["chat", "alert"], top: true } } });
      feed.post({ type: "image", id: "logo", mime: "image/png", data: readFileSync(logo) });
      feed.post({ type: "image", id: "spark", mime: "image/gif", data: readFileSync(gif) });
    } else {
      feed.post({
        type: "scene",
        fade: false,
        scene: { id: "bench", layers: [
          { id: "chat", sourceId: "@chat" },
          { id: "alert", sourceId: "@alertbox" },
        ] },
      });
      feed.post({ type: "planes", planes: { 1: { layers: ["chat", "alert"], top: true } } });
    }

    const sources = [
      { id: "bg", kind: "color", color: "#101018" },
      { id: "vid", kind: "media", file: video, loop: true },
    ];
    const layers = [
      { id: "Lbg", source: "bg", x: 0, y: 0, w: 1920, h: 1080, fit: "fill" },
      { id: "Lvid", source: "vid", x: 0, y: 0, w: 1920, h: 1080, fit: "fill" },
    ];
    if (mode === "native") {
      sources.push({ id: "logo", kind: "image", file: logo }, { id: "spark", kind: "image", file: gif });
      layers.push(
        { id: "Llogo", source: "logo", x: 1500, y: 36, w: 380, h: 180, fit: "contain" },
        { id: "Lspark", source: "spark", x: 36, y: 800, w: 240, h: 240, fit: "contain" },
      );
    }
    if (mode === "overlay") {
      sources.push({ id: "ov0", kind: "overlay", url: page(0), fps: 30 });
      layers.push({ id: "Lov0", source: "ov0", x: 0, y: 0, w: 1920, h: 1080, fit: "fill" });
    }
    sources.push({ id: "ov1", kind: "overlay", url: page(1), fps: 30 });
    layers.push({ id: "Lov1", source: "ov1", x: 0, y: 0, w: 1920, h: 1080, fit: "fill" });

    await client.call("setScene", { canvas: { width: 1920, height: 1080, fps: 60 }, sources, layers });
    await client.call("preview", client.previewArgs(win.webContents, { rect: { x: 40, y: 80, width: 960, height: 540 }, show: true })).catch((e) => console.error(`preview: ${e?.message ?? e}`));

    const deadline = Date.now() + 45000;
    while (want.some((p) => !hellos.has(p)) && Date.now() < deadline) await sleep(200);
    const missing = want.filter((p) => !hellos.has(p));
    if (missing.length) return fail(`overlay page did not connect: ${missing.join(", ")} (saw ${[...hellos].join(", ") || "none"})`);

    let n = 0;
    const chatTimer = setInterval(() => {
      feed.post({ type: "chat", channel: "bench", msg: { user: "viewer", text: `hello from chat ${++n}` } });
    }, 1500);
    const alertTimer = setInterval(() => {
      feed.post({ type: "alert", text: "New follow" });
    }, 12000);
    feed.post({ type: "chat", channel: "bench", msg: { user: "viewer", text: "hello from chat 0" } });

    let sinkBytes = 0;
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((r) => wss.on("listening", r));
    wss.on("connection", (ws) => {
      ws.on("message", (d, bin) => {
        if (bin) sinkBytes += d.length;
      });
    });

    const started = await client.call("startStream", { url: `ws://127.0.0.1:${wss.address().port}/ingest?t=bench`, kbps, prefer });
    win.webContents.setFrameRate(studioFrameRate({ live: true }));
    const opened = Date.now();
    say(`BENCH_OPEN ${opened} ${started.encoder?.label ?? prefer} ${mode}`);
    await sleep((warmup + seconds) * 1000);
    const closed = Date.now();
    clearInterval(chatTimer);
    clearInterval(alertTimer);
    writeStat({ t: closed, source: "bench", sinkBytes, mode });
    say(`BENCH_DONE ${closed} ${sinkBytes}`);
    await client.call("stopStream").catch(() => undefined);
    await client.stop().catch(() => undefined);
    feed.stop();
    site.close();
    wss.close();
    out?.end();
    app.exit(0);
  } catch (e) {
    out?.end();
    fail(e?.stack || e?.message || e);
  }
});

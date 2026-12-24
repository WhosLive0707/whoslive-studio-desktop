// Smoke test of the real engine on Windows (CI: .github/workflows/native-engine.yml). Runs in Electron like the app:
// starts OBS's engine through the same client Studio's calls go through, builds a scene, shows the preview in a
// window, streams with x264 (CI machines have no GPU encoder) to a stand-in relay on this machine for 8 seconds,
// ends it the way Studio does, and checks with ffprobe that the relay got real H.264 + AAC in Matroska. Studio's
// overlays: a see-through overlay page (overlayFeed.js, with a stand-in for Studio's compositor script) is on top, and
// the stream's picture must show it over the scene. A round layer (a camera bubble): OBS cuts its picture to a circle,
// checked in a screenshot of the canvas. The vertical picture: streamed next to the main one for 90 s (past
// the minute mark), both checked for picture and sound the whole way through, with no gap and no black. The output
// window for TikTok LIVE Studio: OBS draws the vertical picture into it, it's listed for window capture, and it keeps
// the picture while open. Record and
// Clip: a recording across a stream and a clip of it, each checked with ffprobe as an H.264 + AAC MP4 showing the
// scene, then deleted. The built-in bridge (used when ffmpeg.exe can't run): a stream with OBS publishing to the app
// itself, checked the same way.
// Everything else OBS has: its lists of sources, filters and transitions, its text source, a filter changing the picture,
// and scene switches with its fade, each checked in a screenshot of the canvas.
// Exit code 0 is a pass. Never points at a real relay or platform.
import { app, BrowserWindow, crashReporter, desktopCapturer } from "electron";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";
import { EngineClient, engineAvailable, engineDir, recordingsDir } from "../src/engine/client.js";
import { OverlayFeed } from "../src/engine/overlayFeed.js";
import { CLIPS_ON } from "../src/engine/recording.js";
import { OUTPUT_TITLE } from "../src/outputPlace.js";
import { OutputWindow } from "../src/outputWindow.js";

/** A stand-in for Studio's compositor script: once Studio's scene arrives, magenta over the top-left quarter. */
const FAKE_COMPOSITOR = `let c = null;
self.onmessage = (e) => {
  const m = e.data;
  if (m.type === "initCanvas") c = m.canvas.getContext("2d");
  else if (m.type === "scene" && c) setInterval(() => {
    c.clearRect(0, 0, c.canvas.width, c.canvas.height);
    c.fillStyle = "#ff00ff";
    c.fillRect(0, 0, c.canvas.width / 2, c.canvas.height / 2);
  }, 100);
};`;

const fail = (msg) => {
  console.error(`SMOKE FAIL: ${msg}`);
  app.exit(1);
};
const step = (msg) => console.log(`smoke: ${msg}`);

crashReporter.start({ submitURL: "", uploadToServer: false });
/** Test only: where a crash happened, from its minidump: the faulting module and offset, and what's on its stack. */
function readDump(f) {
  const b = readFileSync(f);
  const dir = new Map();
  for (let i = 0; i < b.readUInt32LE(8); i++) {
    const at = b.readUInt32LE(12) + i * 12;
    dir.set(b.readUInt32LE(at), b.readUInt32LE(at + 8));
  }
  const mods = [];
  const m = dir.get(4);
  for (let i = 0; i < b.readUInt32LE(m); i++) {
    const at = m + 4 + i * 108, n = b.readUInt32LE(at + 20);
    mods.push({ base: b.readBigUInt64LE(at), size: BigInt(b.readUInt32LE(at + 8)), name: b.toString("utf16le", n + 4, n + 4 + b.readUInt32LE(n)).split("\\").pop() });
  }
  const where = (a) => {
    const x = mods.find((k) => a >= k.base && a < k.base + k.size);
    return x ? `${x.name}+0x${(a - x.base).toString(16)}` : null;
  };
  const e = dir.get(6), tid = b.readUInt32LE(e);
  const out = [`dump ${path.basename(f)}: code 0x${b.readUInt32LE(e + 8).toString(16)} at ${where(b.readBigUInt64LE(e + 24)) ?? "0x" + b.readBigUInt64LE(e + 24).toString(16)}, info ${b.readBigUInt64LE(e + 40)} 0x${b.readBigUInt64LE(e + 48).toString(16)}`];
  const ctx = b.readUInt32LE(e + 164), t = dir.get(3), rsp = b.readBigUInt64LE(ctx + 0x98);
  for (let i = 0; i < b.readUInt32LE(t); i++) {
    const at = t + 4 + i * 48;
    if (b.readUInt32LE(at) !== tid) continue;
    const start = b.readBigUInt64LE(at + 24), size = b.readUInt32LE(at + 32), rva = b.readUInt32LE(at + 36);
    for (let o = Number(rsp - start), n = 0; o >= 0 && o + 8 <= size && n < 45; o += 8) {
      const w = where(b.readBigUInt64LE(rva + o));
      if (w && !/^(ntdll|kernel)/i.test(w)) (out.push(`  ${w}`), n++);
    }
  }
  return out;
}
const dumps = async () => {
  await new Promise((r) => setTimeout(r, 4000));
  const find = (d) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? find(path.join(d, e.name)) : e.name.endsWith(".dmp") ? [path.join(d, e.name)] : [])) : []);
  const list = find(app.getPath("crashDumps"));
  console.log(`dumps: ${list.length}`);
  for (const f of list) {
    try {
      for (const l of readDump(f)) console.log(l);
    } catch (e) {
      console.log(`dump ${f}: ${e?.stack ?? e}`);
    }
  }
};
app.whenReady().then(async () => {
  try {
    if (!engineAvailable()) return fail(`engine not found in ${engineDir()}`);
    const win = new BrowserWindow({ width: 1280, height: 800, show: true });
    await win.loadURL("about:blank");
    const events = [];
    /** How hard OBS is working right now, from its last numbers. */
    const load = () => {
      const d = events.filter((e) => e.event === "stats").at(-1)?.data;
      return d ? `${d.cpu}% cpu, ${d.fps} fps, ${d.renderMs} ms a frame, ${d.laggedFrames} late` : "unknown";
    };
    const engineErrors = [];
    const startup = [];
    const client = new EngineClient({
      version: "smoke",
      log: (s, l, m) => {
        if (l === "error") engineErrors.push(`${s}: ${m}`);
        console.log(`engine ${l} ${s}: ${m}`);
      },
      onStartup: (s) => {
        startup.push(s);
        step(`startup: ${JSON.stringify(s)}`);
      },
    });
    client.setOwner(win.webContents);
    win.webContents.send = (_ch, event, data) => events.push({ event, data });
    const t0 = Date.now();
    // Started the way Studio starts it: an init with no settings from the page.
    await client.call("init", {});
    step(`engine started in ${Date.now() - t0} ms`);
    const dev = await client.call("devices");
    step(`devices: ${dev.cameras.length} cameras, ${dev.mics.length} mics, ${dev.monitors.length} monitors; encoders ${dev.encoders.map((e) => e.id).join(", ")}`);
    if (!dev.encoders.some((e) => e.id === "obs_x264")) return fail("x264 missing");
    const sources = [{ id: "bg", kind: "color", color: "#18c2b4" }];
    const layers = [{ id: "L-bg", source: "bg", x: 0, y: 0, w: 1920, h: 1080, fit: "fill" }];
    if (dev.monitors[0]) {
      sources.push({ id: "screen", kind: "display", monitor: dev.monitors[0].id });
      layers.push({ id: "L-screen", source: "screen", x: 960, y: 540, w: 960, h: 540, flipX: true });
    }
    sources.push({ id: "speakers", kind: "speakers" });
    // Studio's overlays: the app's overlay page, its compositor script from "Studio's site" (here, on this PC).
    const site = http.createServer((req, res) => {
      if (req.url === "/assets/compositor.worker-smoke.js") {
        res.writeHead(200, { "Content-Type": "text/javascript" });
        res.end(FAKE_COMPOSITOR);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((r) => site.listen(0, "127.0.0.1", r));
    const feed = new OverlayFeed({ log: (s, l, m) => console.log(`overlay ${l} ${s}: ${m}`) });
    const ov = await feed.start(`http://127.0.0.1:${site.address().port}`);
    feed.post({ type: "scene", scene: { id: "smoke", name: "Smoke", layers: [] }, fade: false });
    const ovUrl = `http://127.0.0.1:${ov.port}/overlay.html?worker=/assets/compositor.worker-smoke.js&key=${ov.key}&w=1920&h=1080&fps=30&plane=0`;
    sources.push({ id: "ov", kind: "overlay", url: ovUrl, fps: 30 });
    layers.push({ id: "L-ov", source: "ov", x: 0, y: 0, w: 1920, h: 1080, fit: "fill" });
    await client.call("setScene", { canvas: { width: 1920, height: 1080, fps: 30 }, sources, layers });
    await client.call("preview", client.previewArgs(win.webContents, { rect: { x: 0, y: 0, width: 960, height: 540 }, show: true }));
    step("scene and preview up");
    // OBS started without its browser source (parked while it started, src/engine/browserEngine.js); the engine loads
    // it now that the scene wants the overlay. The overlay pixel check below proves its page draws in the stream.
    if ((await client.post("describe", {})).browser?.later) {
      for (let i = 0; i < 300 && !startup.some((s) => s.step === "overlay-engine"); i++) await new Promise((r) => setTimeout(r, 100));
      const ready = startup.find((s) => s.step === "overlay-engine");
      if (!ready?.ok) return fail(`OBS's browser source didn't load: ${JSON.stringify(ready ?? null)}`);
      step(`browser source loaded ${ready.waited} ms after the scene asked for it (its load ${ready.ms} ms, its files ${ready.filesMs} ms)`);
    }
    // The overlay page's browser starts with the scene; give it a moment before the stream starts.
    await new Promise((r) => setTimeout(r, 3000));

    try {
      const cat = await client.call("obsCatalog");
      const text = cat.sources.find((x) => /^text_gdiplus/.test(x.id)).id;
      for (let i = 0; i < 40; i++) {
        const r = await client.call("obsProps", { type: "source", obsId: text, settings: {} });
        if (i % 10 === 0) step(`settings of ${text}, read ${i + 1}: ${r.props.length}`);
      }
      for (const [type, list] of [["source", cat.sources], ["filter", cat.filters], ["transition", cat.transitions]])
        for (const x of list) {
          let n = 0;
          for (let i = 0; i < 6; i++) n = (await client.call("obsProps", { type, obsId: x.id, settings: {} })).props.length;
          step(`settings of ${type} ${x.id}: ${n}`);
        }
      await new Promise((r) => setTimeout(r, 5000));
      step("STRESS PASSED");
    } catch (e) {
      step(`STRESS FAILED: ${e?.message ?? e}`);
      await dumps();
      return fail("stress");
    }
    const got = { bytes: 0, chunks: [], ended: false, url: "" };
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((r) => wss.on("listening", r));
    wss.on("connection", (ws, req) => {
      got.url = req.url;
      ws.send(JSON.stringify({ type: "ready", sid: "smoke", dests: ["Local"], dry: false }));
      ws.on("message", (d, bin) => {
        if (!bin) {
          if (JSON.parse(String(d)).type === "end") got.ended = true;
          return;
        }
        got.bytes += d.length;
        got.chunks.push(Buffer.from(d));
      });
    });
    const start = await client.call("startStream", { url: `ws://127.0.0.1:${wss.address().port}/ingest?t=smoke`, kbps: 3000, prefer: "obs_x264" });
    step(`streaming with ${start.encoder.label}`);
    await new Promise((r) => setTimeout(r, 8000));
    const stats = events.filter((e) => e.event === "stats").at(-1)?.data;
    step(`stats: ${JSON.stringify(stats)}`);
    await client.call("stopStream");
    for (let i = 0; i < 50 && !events.some((e) => e.event === "closed"); i++) await new Promise((r) => setTimeout(r, 100));
    if (!events.some((e) => e.event === "open")) return fail("stream never opened");
    if (!got.ended) return fail("relay never got the end message");
    if (got.bytes < 500_000) return fail(`relay got only ${got.bytes} bytes`);
    if (!/a=aac$/.test(got.url)) return fail(`relay url ${got.url}`);
    const file = path.join(app.getPath("temp"), "whoslive-smoke.mkv");
    writeFileSync(file, Buffer.concat(got.chunks));
    const probe = JSON.parse(execFileSync(path.join(engineDir(), "ffprobe.exe"), ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]).toString());
    const v = probe.streams.find((s) => s.codec_type === "video");
    const a = probe.streams.find((s) => s.codec_type === "audio");
    step(`probe: video ${v?.codec_name} ${v?.width}x${v?.height}, audio ${a?.codec_name} ${a?.sample_rate} Hz`);
    if (v?.codec_name !== "h264" || v.width !== 1920 || v.height !== 1080) return fail("video isn't 1080p H.264");
    if (a?.codec_name !== "aac") return fail("audio isn't AAC");
    // The overlay page is in the picture: magenta top-left (Studio's overlay), the scene's teal top-right through it.
    const px = execFileSync(path.join(engineDir(), "ffmpeg.exe"), ["-v", "error", "-sseof", "-1.5", "-i", file, "-frames:v", "1", "-vf", "scale=192:108", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    const at = (x, y) => [...px.subarray((y * 192 + x) * 3, (y * 192 + x) * 3 + 3)];
    const near = (p, q) => p.every((v, i) => Math.abs(v - q[i]) < 48);
    step(`overlay pixels: top-left ${at(48, 27)}, top-right ${at(144, 27)}`);
    if (!near(at(48, 27), [255, 0, 255])) return fail("the overlay page isn't in the picture");
    if (!near(at(144, 27), [0x18, 0xc2, 0xb4])) return fail("the overlay page isn't see-through");

    // Scene switches on the real OBS: a display or color the next scene doesn't show is parked (kept alive, muted,
    // off monitoring) and reused when a scene shows it again. Game capture and browser pages are not parked. 20
    // switches, with no engine or source error.
    {
      const base = { canvas: { width: 1920, height: 1080, fps: 30 } };
      const a = { ...base, sources: [...sources, { id: "bg2", kind: "color", color: "#202020" }], layers: [...layers, { id: "L-bg2", source: "bg2", x: 0, y: 0, w: 480, h: 270 }] };
      const b = { ...base, sources: sources.filter((x) => x.id !== "screen"), layers: layers.filter((x) => x.source !== "screen") };
      await client.call("setAudio", { screen: { volume: 1, muted: false, monitor: "off" }, bg2: { volume: 1, muted: false, monitor: "off" } });
      const before = engineErrors.length;
      for (let i = 0; i < 20; i++) {
        await client.call("setScene", a);
        await client.call("setScene", b);
      }
      await client.call("setScene", { ...base, sources, layers });
      const errs = engineErrors.slice(before);
      if (errs.length) return fail(`scene switches: ${errs.join(" | ")}`);
      if (events.some((e) => e.event === "source-error")) return fail(`source error: ${JSON.stringify(events.find((e) => e.event === "source-error").data)}`);
      step("20 scene switches on the real engine: sources parked and reused, no errors");
    }

    // OBS's selection box in the main preview, as soon as Studio selects a layer, and never in the picture: here a game
    // capture with nothing to capture (no game runs on this machine, so it's 0 x 0, as before a streamer's game is
    // caught), over the scene's teal top-right quarter.
    {
      const before = engineErrors.length;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const base = { canvas: { width: 1920, height: 1080, fps: 30 } };
      const game = { id: "L-game", source: "game", x: 960, y: 0, w: 960, h: 540 };
      const withGame = (selected) => ({ ...base, sources: [...sources, { id: "game", kind: "game" }], layers: [...layers, selected ? { ...game, selected: true } : game] });
      // The canvas itself (what streams and recordings get), at the middle of the selected box.
      const canvasAt = async () => {
        const shot = (await client.post("describe", { shots: true })).shots?.main;
        if (typeof shot !== "string" || shot.startsWith("failed")) return null;
        const cpx = execFileSync(path.join(engineDir(), "ffmpeg.exe"), ["-v", "error", "-i", shot, "-vf", "scale=192:108", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
        rmSync(shot, { force: true });
        return [...cpx.subarray((27 * 192 + 144) * 3, (27 * 192 + 144) * 3 + 3)];
      };
      // What the preview window shows: pixels of OBS's selection green (26, 230, 168), informational (a CI machine's
      // window capture can differ from a streamer's PC).
      const outlinePixels = async () => {
        const src = (await desktopCapturer.getSources({ types: ["window"], thumbnailSize: win.getBounds() })).find((x) => x.id === win.getMediaSourceId());
        if (!src) return null;
        const bgra = src.thumbnail.toBitmap();
        let n = 0;
        for (let i = 0; i < bgra.length; i += 4) if (Math.abs(bgra[i + 2] - 26) < 12 && Math.abs(bgra[i + 1] - 230) < 12 && Math.abs(bgra[i] - 168) < 12) n++;
        return n;
      };
      await client.call("setScene", withGame(false));
      await sleep(1500);
      const plain = await canvasAt();
      const off = await outlinePixels();
      await client.call("setScene", withGame(true));
      await sleep(1500);
      const sel = (await client.post("describe", {})).selection;
      const picked = await canvasAt();
      const on = await outlinePixels();
      step(`selection box ${JSON.stringify(sel)}; canvas under it ${plain} before, ${picked} selected; preview pixels in OBS's selection green: ${off} before, ${on} selected`);
      if (!sel?.on || sel.frame?.x !== 960 || sel.frame?.w !== 960 || sel.frame?.h !== 540) return fail(`the selection box isn't on the selected game capture: ${JSON.stringify(sel)}`);
      if (picked && plain && !near(picked, plain)) return fail(`the selection box shows in the picture: ${plain} before, ${picked} selected`);
      await client.call("setScene", withGame(false));
      if ((await client.post("describe", {})).selection?.on) return fail("the selection box stayed after the layer was let go");
      await client.call("setScene", { ...base, sources, layers });
      const errs = engineErrors.slice(before);
      if (errs.length) return fail(`selection box: ${errs.join(" | ")}`);
      step("OBS's selection box: on the selected layer's frame even with no picture yet, never in the picture, no errors");
    }

    // A round layer (a camera bubble) on the real OBS: its picture cut to a circle by OBS's mask filter. When OBS
    // couldn't read the mask image the bubble came out square, so the corner of the layer's box must show the scene
    // behind it, and its middle and the top of the circle the picture. Checked in a screenshot of the canvas. The
    // scene keeps the overlay page (browser pages aren't parked; the vertical checks below need it), not the display.
    {
      const dot = path.join(app.getPath("temp"), "whoslive-smoke-round.png");
      execFileSync(path.join(engineDir(), "ffmpeg.exe"), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0xff00ff:s=256x256", "-frames:v", "1", dot]);
      const before = engineErrors.length;
      await client.call("setScene", {
        canvas: { width: 1920, height: 1080, fps: 30 },
        sources: [...sources, { id: "dot", kind: "image", file: dot, mask: "circle" }],
        layers: [...layers.filter((l) => l.source !== "screen"), { id: "L-dot", source: "dot", x: 1300, y: 600, w: 400, h: 400, fit: "fill" }],
      });
      // The bubble shows once OBS has the image's size (the engine looks every half second).
      let placed = null;
      for (let i = 0; i < 50 && !placed; i++) {
        await new Promise((r) => setTimeout(r, 100));
        placed = (await client.post("describe", {})).circles?.find((c) => c.items.some((it) => it.visible));
      }
      if (!placed) return fail("round layer: its picture never showed");
      await new Promise((r) => setTimeout(r, 1000));
      const shot = (await client.post("describe", { shots: true })).shots?.main;
      if (typeof shot !== "string" || shot.startsWith("failed")) return fail(`round layer: no screenshot of the canvas (${shot})`);
      const rpx = execFileSync(path.join(engineDir(), "ffmpeg.exe"), ["-v", "error", "-i", shot, "-vf", "scale=192:108", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
      const rat = (x, y) => [...rpx.subarray((y * 192 + x) * 3, (y * 192 + x) * 3 + 3)];
      // In the 192 x 108 screenshot the box is x 130..170, y 60..100: middle (150, 80), the top of the circle (150, 62),
      // the box's top-left corner (132, 62) (outside the circle), and the scene well away from it (20, 90).
      step(`round layer: middle ${rat(150, 80)}, top of the circle ${rat(150, 62)}, corner of its box ${rat(132, 62)}, scene ${rat(20, 90)}`);
      if (!near(rat(150, 80), [255, 0, 255])) return fail("round layer: its picture isn't in its box");
      if (!near(rat(150, 62), [255, 0, 255])) return fail("round layer: the circle doesn't reach the top of its box");
      if (!near(rat(132, 62), [0x18, 0xc2, 0xb4])) return fail("round layer: the corner of its box isn't cut off (OBS drew it square)");
      if (!near(rat(20, 90), [0x18, 0xc2, 0xb4])) return fail("round layer: the scene behind it is missing");
      const errs = engineErrors.slice(before);
      if (errs.length) return fail(`round layer: ${errs.join(" | ")}`);
      await client.call("setScene", { canvas: { width: 1920, height: 1080, fps: 30 }, sources, layers });
      try {
        rmSync(dot, { force: true });
        rmSync(shot, { force: true });
      } catch {
        /* temp */
      }
      step("round layer: OBS cut the picture to a circle");
    }

    /** Test only: both pictures live for 12 s after each step, with what each relay got; OBS's own log when one got nothing. */
    let obsLogAt = 0;
    const obsLog = () => {
      const find = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? find(path.join(d, e.name)) : /\.txt$/.test(e.name) && /logs/.test(d) ? [path.join(d, e.name)] : []));
      try {
        const text = find(path.join(app.getPath("userData"), "engine")).map((f) => readFileSync(f, "utf8")).join("\n");
        const part = text.slice(obsLogAt);
        obsLogAt = text.length;
        return part;
      } catch (e) {
        return String(e);
      }
    };
    const bothUp = async (when) => {
      obsLog();
      const servers = [];
      const listen = async () => {
        const g = { bytes: 0 };
        const w = new WebSocketServer({ host: "127.0.0.1", port: 0 });
        await new Promise((r) => w.on("listening", r));
        w.on("connection", (ws) => {
          ws.send(JSON.stringify({ type: "ready", sid: "smoke-try", dests: ["Local"], dry: false }));
          ws.on("message", (d, bin) => void (bin && (g.bytes += d.length)));
        });
        servers.push(w);
        return { g, url: `ws://127.0.0.1:${w.address().port}/ingest?t=smoke-try` };
      };
      await client.call("setVerticalScene", {
        canvas: { width: 1080, height: 1920, fps: 30 },
        sources: [{ id: "wl-program-blur", kind: "program-blur" }, { id: "wl-program", kind: "program" }],
        layers: [{ id: "V-bg", source: "wl-program-blur", x: 0, y: 0, w: 1080, h: 1920, fit: "cover" }, { id: "V-main", source: "wl-program", x: 0, y: 656, w: 1080, h: 608, fit: "contain" }],
      });
      await new Promise((r) => setTimeout(r, 1500));
      const a = await listen(), b = await listen(), from = events.length;
      await client.call("startStream", { url: a.url, kbps: 3000, prefer: "obs_x264" });
      await client.call("startStream", { url: b.url, kbps: 3000, prefer: "obs_x264", canvas: "vertical" });
      await new Promise((r) => setTimeout(r, 12_000));
      const said = events.slice(from).filter((e) => e.event === "output" || e.event === "closed").map((e) => `${e.data?.canvas ?? "main"} ${e.event} ${e.data?.signal ?? e.data?.reason ?? ""} ${e.data?.code ?? ""}`);
      step(`TRY ${when}: main ${a.g.bytes}, vertical ${b.g.bytes}; ${load()}; ${said.join(" | ")}`);
      const text = obsLog();
      if (!a.g.bytes || !b.g.bytes) for (const l of text.split(/\r?\n/).slice(-90)) console.log(`obs| ${l.slice(0, 220)}`);
      await client.call("stopStream", { canvas: "vertical" }).catch(() => undefined);
      await client.call("stopStream").catch(() => undefined);
      await new Promise((r) => setTimeout(r, 5000));
      await client.call("setVerticalScene", { off: true });
      for (const w of servers) w.close();
      await new Promise((r) => setTimeout(r, 1000));
    };
    await bothUp("before anything of OBS's");

    // Everything OBS has (obsKit.js) on the real engine: the lists, one source's settings, a source and filters Studio
    // has no kind for, a changed setting showing at once, and a scene switch with OBS's own fade.
    {
      const before = engineErrors.length;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const cat = await client.call("obsCatalog");
      const names = (xs) => xs.map((x) => x.id).join(", ");
      step(`OBS has ${cat.sources.length} more sources (${names(cat.sources)}); ${cat.filters.length} filters (${names(cat.filters)}); ${cat.transitions.length} transitions (${names(cat.transitions)})`);
      const pick = (xs, re) => xs.find((x) => re.test(x.id))?.id;
      const text = pick(cat.sources, /^text_gdiplus/), tint = pick(cat.filters, /^color_filter/), fade = pick(cat.transitions, /^fade_transition/);
      if (!text || !tint || !fade) return fail(`OBS's lists: text ${text}, color correction ${tint}, fade ${fade}`);
      for (const re of [/^compressor_filter/, /^noise_gate_filter/, /^crop_filter/, /^luma_key_filter/, /^sharpness_filter/, /^scroll_filter/]) if (!pick(cat.filters, re)) return fail(`OBS's filters are missing ${re}`);
      for (const re of [/^slide_transition/, /^swipe_transition/, /^obs_stinger_transition/, /^wipe_transition/]) if (!pick(cat.transitions, re)) return fail(`OBS's transitions are missing ${re}`);
      const about = await client.call("obsProps", { type: "source", obsId: text, settings: {} });
      if (!about.props.some((p) => p.name === "text")) return fail(`the text source's settings: ${JSON.stringify(about.props.map((p) => p.name))}`);
      const lists = await client.call("devices", { only: ["ndi", "games", "windows"] });
      step(`lists on their own: ${lists.games?.length} games, ${lists.windows?.length} windows, NDI ${lists.ndi ? `${lists.ndi.length} sources` : "runtime not installed"}`);
      if (!Array.isArray(lists.games) || !Array.isArray(lists.windows) || lists.cameras) return fail(`lists on their own: ${Object.keys(lists).join(", ")}`);
      const canvasAt = async (x, y) => {
        const shot = (await client.post("describe", { shots: true })).shots?.main;
        if (typeof shot !== "string" || shot.startsWith("failed")) return null;
        const cpx = execFileSync(path.join(engineDir(), "ffmpeg.exe"), ["-v", "error", "-i", shot, "-vf", "scale=192:108", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
        rmSync(shot, { force: true });
        return [...cpx.subarray((y * 192 + x) * 3, (y * 192 + x) * 3 + 3)];
      };
      const canvas = { width: 1920, height: 1080, fps: 30 };
      const gray = [{ id: "f1", obsId: tint, on: true, settings: { saturation: -1 } }];
      const scene = (filters, extra = {}) => ({
        canvas,
        sources: [...sources.map((x) => (x.id === "bg" ? { ...x, ...(filters ? { filters } : {}) } : x)), { id: "words", kind: "obs", obsId: text, settings: { text: "WhosLive" } }],
        layers: [...layers.filter((l) => l.source !== "screen"), { id: "L-words", source: "words", x: 1200, y: 700, w: 600, h: 200, fit: "contain" }],
        ...extra,
      });
      await client.call("setScene", scene(null));
      await sleep(1500);
      const plain = await canvasAt(144, 27);
      const words = (await client.post("describe", {})).main?.find((x) => x.layer === "L-words");
      if (!(words?.size?.[0] > 0)) return fail(`OBS's text source has no picture: ${JSON.stringify(words)}`);
      await client.call("setScene", scene(gray));
      await sleep(1000);
      const grayed = await canvasAt(144, 27);
      const isGray = (p) => p && Math.max(...p) - Math.min(...p) < 16;
      step(`filters: the scene ${plain} plain, ${grayed} with color correction at no saturation`);
      if (!plain || !near(plain, [0x18, 0xc2, 0xb4]) || !isGray(grayed)) return fail("OBS's color correction didn't change the picture");
      await client.call("setScene", scene([{ ...gray[0], on: false }]));
      await sleep(1000);
      if (isGray(await canvasAt(144, 27))) return fail("a filter turned off still shows");
      await client.call("setScene", scene([{ ...gray[0], settings: { saturation: 0 } }]));
      const live = await client.call("obsProps", { source: "bg", filter: "f1", set: { saturation: -1 } });
      await sleep(1000);
      if (live.settings.saturation !== -1 || !isGray(await canvasAt(144, 27))) return fail(`a setting changed in the panel didn't show: ${JSON.stringify(live.settings)}`);
      await client.call("setScene", { canvas, sources, layers });
      await sleep(500);
      // The fade: from the teal scene to a red one, then back; the scene is itself again after it.
      const red = { canvas, sources: [{ id: "red", kind: "color", color: "#e02020" }], layers: [{ id: "L-red", source: "red", x: 0, y: 0, w: 1920, h: 1080, fit: "fill" }], transition: { obsId: fade, ms: 600 } };
      await client.call("setScene", red);
      await sleep(1500);
      const after = await canvasAt(144, 27);
      if (!after || !near(after, [0xe0, 0x20, 0x20])) return fail(`after OBS's fade the scene is ${after}`);
      await client.call("setScene", { canvas, sources, layers });
      await sleep(500);
      // Again and again, some cut short by the next one: the way a streamer mashes scenes.
      for (let i = 0; i < 20; i++) {
        await client.call("setScene", { ...scene(null), transition: { obsId: fade, ms: 600 } });
        await sleep(i % 2 ? 100 : 900);
        await client.call("setScene", red);
        await sleep(i % 2 ? 100 : 900);
      }
      await client.call("setScene", { canvas, sources, layers });
      await sleep(1000);
      const back = await canvasAt(144, 27);
      if (!back || !near(back, [0x18, 0xc2, 0xb4])) return fail(`after the switches the scene is ${back}`);
      const errs = engineErrors.slice(before);
      if (errs.length) return fail(`everything OBS has: ${errs.join(" | ")}`);
      step("everything OBS has: its lists, its text source, a filter on, off and changed live, and scene switches with its fade");
      step(`load after them: ${load()}`);
      await bothUp("after many fades");
    }

    // The vertical picture on the engine's second canvas: the main picture (with its overlay) in the middle box,
    // the main picture blurred and dimmed behind it, streamed to its own relay link.
    await client.call("setVerticalScene", {
      canvas: { width: 1080, height: 1920, fps: 30 },
      sources: [{ id: "wl-program-blur", kind: "program-blur" }, { id: "wl-program", kind: "program" }],
      layers: [
        { id: "V-bg", source: "wl-program-blur", x: 0, y: 0, w: 1080, h: 1920, fit: "cover" },
        { id: "V-main", source: "wl-program", x: 0, y: 656, w: 1080, h: 608, fit: "contain" },
      ],
    });
    // What the engine built for it, and what its canvas draws before any stream (for when the stream's pixels are off).
    await new Promise((r) => setTimeout(r, 2000));
    const built = await client.post("describe", { shots: true });
    step(`vertical built: ${JSON.stringify(built)}`);
    if (typeof built.shots?.vertical === "string" && !built.shots.vertical.startsWith("failed")) {
      const spx = execFileSync(path.join(engineDir(), "ffmpeg.exe"), ["-v", "error", "-i", built.shots.vertical, "-vf", "scale=108:192", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
      const sat = (x, y) => [...spx.subarray((y * 108 + x) * 3, (y * 108 + x) * 3 + 3)];
      step(`vertical canvas (screenshot): box top-left ${sat(20, 70)}, box right ${sat(90, 70)}, backdrop ${sat(54, 20)}`);
    }
    // The vertical picture's picked layer: OBS's selection box goes on its frame on the vertical canvas (for the vertical
    // preview), never in the picture, and goes when it's let go. The picture before and after must match.
    {
      const vlayers = (picked) => [
        { id: "V-bg", source: "wl-program-blur", x: 0, y: 0, w: 1080, h: 1920, fit: "cover" },
        { id: "V-main", source: "wl-program", x: 0, y: 656, w: 1080, h: 608, fit: "contain", ...(picked ? { selected: true } : {}) },
      ];
      const vsources = [{ id: "wl-program-blur", kind: "program-blur" }, { id: "wl-program", kind: "program" }];
      const vcanvas = { width: 1080, height: 1920, fps: 30 };
      await client.call("setVerticalScene", { canvas: vcanvas, sources: vsources, layers: vlayers(true) });
      await new Promise((r) => setTimeout(r, 1000));
      const vs = (await client.post("describe", {})).vselection;
      step(`vertical selection box ${JSON.stringify(vs)}`);
      if (!vs?.on || vs.frame?.y !== 656 || vs.frame?.w !== 1080 || vs.frame?.h !== 608) return fail(`the vertical selection box isn't on the picked layer: ${JSON.stringify(vs)}`);
      await client.call("setVerticalScene", { canvas: vcanvas, sources: vsources, layers: vlayers(false) });
      if ((await client.post("describe", {})).vselection?.on) return fail("the vertical selection box stayed after the layer was let go");
      step("OBS's vertical selection box: on the picked layer's frame, gone when let go");
    }
    const vgot = { bytes: 0, chunks: [], ended: false };
    const vss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((r) => vss.on("listening", r));
    vss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "ready", sid: "smoke-v", dests: ["Local"], dry: false }));
      ws.on("message", (d, bin) => {
        if (!bin) {
          if (JSON.parse(String(d)).type === "end") vgot.ended = true;
          return;
        }
        vgot.bytes += d.length;
        vgot.chunks.push(Buffer.from(d));
      });
    });
    // Both pictures live together, as when a streamer goes live on a horizontal and a vertical platform, for 90 s: past
    // the minute mark (a vertical picture once went black after about a minute live) and past a parked-source sweep.
    const LONG_S = 90;
    const longFrom = events.length;
    step(`load before both pictures go live: ${load()}`);
    const longErrs = engineErrors.length;
    Object.assign(got, { bytes: 0, chunks: [], ended: false });
    await client.call("startStream", { url: `ws://127.0.0.1:${wss.address().port}/ingest?t=smoke-both`, kbps: 3000, prefer: "obs_x264" });
    await client.call("startStream", { url: `ws://127.0.0.1:${vss.address().port}/ingest?t=smoke-v`, kbps: 3000, prefer: "obs_x264", canvas: "vertical" });
    for (let i = 0; i < LONG_S / 10; i++) {
      await new Promise((r) => setTimeout(r, 10_000));
      step(`both live, ${(i + 1) * 10} s: ${load()}; relay got ${got.bytes} and ${vgot.bytes}`);
    }
    await client.call("stopStream", { canvas: "vertical" });
    await client.call("stopStream");
    const closedBoth = () => ["main", "vertical"].every((c) => events.slice(longFrom).some((e) => e.event === "closed" && (e.data?.canvas ?? "main") === c));
    for (let i = 0; i < 80 && !closedBoth(); i++) await new Promise((r) => setTimeout(r, 100));
    if (!vgot.ended || vgot.bytes < 200_000) return fail(`vertical: relay got ${vgot.bytes} bytes, ended ${vgot.ended}`);
    if (!got.ended || got.bytes < 500_000) return fail(`main next to vertical: relay got ${got.bytes} bytes, ended ${got.ended}`);
    const longErr = engineErrors.slice(longErrs).filter((x) => /^(output|encoder|relay|source|audio):/.test(x));
    if (longErr.length) return fail(`both pictures live: ${longErr.join(" | ")}`);
    const vfile = path.join(app.getPath("temp"), "whoslive-smoke-vertical.mkv");
    writeFileSync(vfile, Buffer.concat(vgot.chunks));
    const mfile = path.join(app.getPath("temp"), "whoslive-smoke-both.mkv");
    writeFileSync(mfile, Buffer.concat(got.chunks));
    const ffprobe = (args) => execFileSync(path.join(engineDir(), "ffprobe.exe"), ["-v", "error", ...args]).toString();
    const vprobe = JSON.parse(ffprobe(["-show_streams", "-of", "json", vfile]));
    const vv = vprobe.streams.find((s) => s.codec_type === "video");
    const va = vprobe.streams.find((s) => s.codec_type === "audio");
    step(`vertical probe: video ${vv?.codec_name} ${vv?.width}x${vv?.height}, audio ${va?.codec_name} ${va?.sample_rate} Hz`);
    if (vv?.codec_name !== "h264" || vv.width !== 1080 || vv.height !== 1920) return fail("vertical video isn't 1080x1920 H.264");
    if (va?.codec_name !== "aac") return fail("the vertical stream has no sound");
    /** One stream's packet times in a file: how long it ran, its frame count and its longest gap (seconds). */
    const span = (f, sel) => {
      const t = ffprobe(["-select_streams", sel, "-show_entries", "packet=pts_time", "-of", "csv=p=0", f])
        .split(/\r?\n/)
        .map((s) => parseFloat(s))
        .filter(Number.isFinite)
        .sort((x, y) => x - y);
      let gap = 0;
      for (let i = 1; i < t.length; i++) gap = Math.max(gap, t[i] - t[i - 1]);
      return { secs: t.length ? t[t.length - 1] - t[0] : 0, n: t.length, gap };
    };
    for (const [what, f] of [["vertical", vfile], ["main next to vertical", mfile]]) {
      const pv = span(f, "v:0");
      const pa = span(f, "a:0");
      step(`${what}: picture ${pv.secs.toFixed(1)} s (${pv.n} frames, longest gap ${pv.gap.toFixed(2)} s), sound ${pa.secs.toFixed(1)} s (longest gap ${pa.gap.toFixed(2)} s)`);
      if (pv.secs < LONG_S - 10 || pv.gap > 1) return fail(`${what}: the picture stopped or skipped (${pv.secs.toFixed(1)} s, longest gap ${pv.gap.toFixed(2)} s)`);
      if (pa.secs < LONG_S - 10 || pa.gap > 1) return fail(`${what}: the sound stopped or skipped (${pa.secs.toFixed(1)} s, longest gap ${pa.gap.toFixed(2)} s)`);
    }
    // In the box (y 656..1264): the overlay's magenta top-left quarter, the scene's teal top-right. Early, halfway and
    // at the end, so a picture that goes black partway fails.
    for (const t of [10, LONG_S / 2, LONG_S - 3]) {
      const vpx = execFileSync(path.join(engineDir(), "ffmpeg.exe"), ["-v", "error", "-ss", String(t), "-i", vfile, "-frames:v", "1", "-vf", "scale=108:192", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
      const vat = (x, y) => [...vpx.subarray((y * 108 + x) * 3, (y * 108 + x) * 3 + 3)];
      step(`vertical pixels at ${t} s: box top-left ${vat(20, 70)}, box right ${vat(90, 70)}, backdrop ${vat(54, 20)}`);
      if (!near(vat(20, 70), [255, 0, 255])) return fail(`at ${t} s the vertical picture doesn't show the main picture's overlay`);
      if (!near(vat(90, 70), [0x18, 0xc2, 0xb4])) return fail(`at ${t} s the vertical picture doesn't show the main picture`);
      const bg = vat(54, 20);
      if (bg[0] + bg[1] + bg[2] < 60) return fail(`at ${t} s the vertical picture's backdrop is empty`);
    }
    rmSync(vfile, { force: true });
    rmSync(mfile, { force: true });
    step(`both pictures live for ${LONG_S} s: picture and sound the whole way on each, no gap, no black`);
    // The output window for TikTok LIVE Studio's Window capture: OBS draws the vertical picture into a window of its
    // own, listed by its title; Studio taking the vertical picture away doesn't blank it while it's open.
    {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const outWin = new OutputWindow({ engine: () => client, notify: () => undefined });
      outWin.open(win.webContents);
      for (let i = 0; i < 50 && !outWin.win?.isVisible(); i++) await sleep(100);
      await sleep(2000);
      const shown = await client.post("describe", {});
      step(`output window displays: ${JSON.stringify(shown.displays)}`);
      if (!shown.displays?.output) return fail("the output window has no picture from OBS");
      const listed = await desktopCapturer.getSources({ types: ["window"], thumbnailSize: { width: 216, height: 384 } });
      const src = listed.find((s) => s.name === OUTPUT_TITLE);
      if (!src) return fail(`"${OUTPUT_TITLE}" isn't listed for window capture (${listed.map((s) => s.name).join(" | ")})`);
      // What a window capture of it sees (informational: a CI machine's capture can differ from a streamer's PC).
      const { width: tw, height: th } = src.thumbnail.getSize();
      const bgra = src.thumbnail.toBitmap();
      const tpx = (fx, fy) => {
        const i = (Math.min(th - 1, Math.floor(fy * th)) * tw + Math.min(tw - 1, Math.floor(fx * tw))) * 4;
        return [bgra[i + 2], bgra[i + 1], bgra[i]];
      };
      step(`output window capture ${tw}x${th}: box top-left ${tpx(0.2, 0.37)}, box right ${tpx(0.85, 0.37)}, backdrop ${tpx(0.5, 0.1)}`);
      const kept = await client.call("setVerticalScene", { off: true });
      if (kept?.kept !== "output") return fail(`the vertical picture wasn't kept for the output window (${JSON.stringify(kept)})`);
      outWin.close();
      for (let i = 0; i < 30 && (await client.post("describe", {})).displays?.output; i++) await sleep(100);
      const after = await client.post("describe", {});
      if (after.displays?.output || after.canvases?.[1]) return fail(`after the output window closed: displays ${JSON.stringify(after.displays)}, vertical canvas ${after.canvases?.[1]}`);
      step("output window: OBS's vertical picture in its own window, listed for window capture, kept while open, gone after it closed");
    }
    await client.call("setVerticalScene", { off: true });

    // Record and Clip on the real OBS: a recording on its own encoder from before a stream to after it, and a clip of
    // the stream's last seconds (OBS's replay buffer on the stream's own encoder), both MP4s in the recordings folder.
    {
      const before = engineErrors.length;
      // Only this block's own events count (the streams above had Clip too).
      const recFrom = events.length;
      const clipsSaid = (ready) => events.slice(recFrom).some((e) => e.event === "clips" && e.data?.ready === ready);
      const rec = await client.call("startRecording");
      step(`recording with ${rec.encoder?.label}`);
      const rss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise((r) => rss.on("listening", r));
      rss.on("connection", (ws) => ws.send(JSON.stringify({ type: "ready", sid: "smoke-r", dests: ["Local"], dry: false })));
      const closedBefore = events.filter((e) => e.event === "closed").length;
      await client.call("startStream", { url: `ws://127.0.0.1:${rss.address().port}/ingest?t=smoke-r`, kbps: 3000, prefer: "obs_x264" });
      // Clip is off (recording.js CLIPS_ON): then it must stay silent, and only the recording is checked.
      if (CLIPS_ON) {
        for (let i = 0; i < 100 && !clipsSaid(true); i++) await new Promise((r) => setTimeout(r, 100));
        if (!clipsSaid(true)) return fail("Clip never got ready while live");
      }
      await new Promise((r) => setTimeout(r, 6000));
      const clip = CLIPS_ON ? await client.call("saveClip") : null;
      if (clip) step(`clip: ${JSON.stringify(clip)}`);
      await client.call("stopStream");
      for (let i = 0; i < 50 && events.filter((e) => e.event === "closed").length === closedBefore; i++) await new Promise((r) => setTimeout(r, 100));
      if (CLIPS_ON && !clipsSaid(false)) return fail("Clip didn't stop with the stream");
      if (!CLIPS_ON && clipsSaid(true)) return fail("Clip got ready while it is off");
      await new Promise((r) => setTimeout(r, 2000)); // the recording outlives the stream
      const done = await client.call("stopRecording");
      step(`recording: ${JSON.stringify(done)}`);
      rss.close();
      const folder = recordingsDir();
      for (const [what, f, min] of [...(clip ? [["clip", clip.file, 3]] : []), ["recording", done.file, 8]]) {
        if (!f || path.dirname(f) !== folder || !existsSync(f)) return fail(`${what} file ${f} isn't in ${folder}`);
        const p = JSON.parse(execFileSync(path.join(engineDir(), "ffprobe.exe"), ["-v", "error", "-show_streams", "-show_format", "-of", "json", f]).toString());
        const pv = p.streams.find((s) => s.codec_type === "video");
        const pa = p.streams.find((s) => s.codec_type === "audio");
        const secs = Number(p.format?.duration || pv?.duration || 0);
        step(`${what} probe: ${p.format?.format_name}, video ${pv?.codec_name} ${pv?.width}x${pv?.height}, audio ${pa?.codec_name}, ${secs.toFixed(1)} s`);
        if (pv?.codec_name !== "h264" || pv.width !== 1920 || pv.height !== 1080) return fail(`${what} video isn't 1080p H.264`);
        if (pa?.codec_name !== "aac") return fail(`${what} audio isn't AAC`);
        if (!(secs >= min)) return fail(`${what} is only ${secs} s`);
        // The picture is the scene: its teal top-right.
        const fpx = execFileSync(path.join(engineDir(), "ffmpeg.exe"), ["-v", "error", "-sseof", "-1", "-i", f, "-frames:v", "1", "-vf", "scale=192:108", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
        const fat = [...fpx.subarray((27 * 192 + 144) * 3, (27 * 192 + 144) * 3 + 3)];
        if (!near(fat, [0x18, 0xc2, 0xb4])) return fail(`${what} doesn't show the scene (${fat})`);
        rmSync(f, { force: true });
      }
      const errs = engineErrors.slice(before).filter((x) => /^(recording|clips):/.test(x));
      if (errs.length) return fail(`Record and Clip: ${errs.join(" | ")}`);
      step(CLIPS_ON ? "Record and Clip on the real engine: an MP4 recording and an MP4 clip, both H.264 + AAC" : "Record on the real engine: an MP4 recording, H.264 + AAC (Clip is off)");
    }

    // The replay buffer on its own encoder: on before a stream, saved while live, the relay's link cut mid-stream (what hung
    // OBS when clips shared the stream's encoder), saved again after, then off, three times over.
    {
      const before = engineErrors.length;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const check = (what, c) => {
        if (!c?.file || !existsSync(c.file)) throw new Error(`${what}: no file (${JSON.stringify(c)})`);
        const p = JSON.parse(execFileSync(path.join(engineDir(), "ffprobe.exe"), ["-v", "error", "-show_streams", "-show_format", "-of", "json", c.file]).toString());
        const v = p.streams.find((s) => s.codec_type === "video"), a = p.streams.find((s) => s.codec_type === "audio");
        step(`${what}: ${v?.codec_name} ${v?.width}x${v?.height}, ${a?.codec_name}, ${Number(p.format?.duration).toFixed(1)} s`);
        if (v?.codec_name !== "h264" || v.width !== 1920 || a?.codec_name !== "aac" || !(Number(p.format?.duration) >= 2)) throw new Error(`${what}: not a 1080p H.264 + AAC clip`);
        rmSync(c.file, { force: true });
      };
      for (let round = 1; round <= 3; round++) {
        const on = await client.call("replay", { op: "start", seconds: 20 });
        if (!on.on) return fail(`replay buffer: ${JSON.stringify(on)}`);
        const cut = new WebSocketServer({ host: "127.0.0.1", port: 0 });
        await new Promise((r) => cut.on("listening", r));
        cut.on("connection", (ws) => ws.send(JSON.stringify({ type: "ready", sid: `smoke-replay-${round}`, dests: ["Local"], dry: false })));
        const from = events.length;
        await client.call("startStream", { url: `ws://127.0.0.1:${cut.address().port}/ingest?t=smoke-replay`, kbps: 3000, prefer: "obs_x264" });
        await sleep(5000);
        check(`replay ${round}, live`, await client.call("saveClip"));
        for (const c of cut.clients) c.terminate();
        for (let i = 0; i < 100 && !events.slice(from).some((e) => e.event === "closed"); i++) await sleep(100);
        if (!events.slice(from).some((e) => e.event === "closed")) return fail("replay buffer on, link cut: the stream never closed");
        await sleep(3000);
        check(`replay ${round}, after the link dropped`, await client.call("saveClip"));
        const t = Date.now();
        await client.call("replay", { op: "stop" });
        step(`replay ${round}: off in ${Date.now() - t} ms`);
        cut.close();
      }
      const errs = engineErrors.slice(before).filter((x) => /^clips:/.test(x));
      if (errs.length) return fail(`replay buffer: ${errs.join(" | ")}`);
      step("the replay buffer: saved live and after a dropped link, on and off three times, and OBS never hung");
    }

    // The virtual camera on and off, then a stream: it must leave nothing behind that slows OBS or keeps a stream from
    // starting. This machine may refuse to register it (logged, not a failure).
    {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const before = load();
      let on = null;
      try {
        const vc = await client.call("virtualCamera", { op: "status" });
        if (!vc.installed) await client.call("virtualCamera", { op: "install" });
        on = await client.call("virtualCamera", { op: "start" });
        await sleep(3000);
        const during = load();
        const off = await client.call("virtualCamera", { op: "stop" });
        await sleep(3000);
        step(`virtual camera: ${JSON.stringify({ before: vc, started: on, stopped: off })}; load before ${before}, during ${during}, after ${load()}`);
      } catch (e) {
        step(`virtual camera: couldn't be tried here (${e?.message ?? e})`);
      }
      if (on?.on) {
        const from = events.length;
        Object.assign(got, { bytes: 0, chunks: [], ended: false });
        await client.call("startStream", { url: `ws://127.0.0.1:${wss.address().port}/ingest?t=smoke-vcam`, kbps: 3000, prefer: "obs_x264" });
        await sleep(12_000);
        const bytes = got.bytes;
        await client.call("stopStream");
        for (let i = 0; i < 80 && !events.slice(from).some((x) => x.event === "closed"); i++) await sleep(100);
        if (bytes < 200_000) return fail(`a stream after the virtual camera: the relay got ${bytes} bytes in 12 s, load ${load()}`);
        step(`a stream after the virtual camera: ${bytes} bytes in 12 s, load ${load()}`);
      }
    }

    // The built-in bridge (rtmpBridge.js), what the app uses when ffmpeg.exe can't run on a PC (antivirus that blocks or
    // removes it): OBS's own RTMP output publishes to the app instead of to ffmpeg.exe, and the relay must get the same
    // 1080p H.264 + AAC in Matroska, decodable from start to end. Last, so every check above ran on ffmpeg.exe.
    {
      const before = engineErrors.length;
      client.bridge = "js"; // as after the engine reported ffmpeg.exe unusable
      client.initDone = null;
      await client.call("init", {});
      const got2 = { bytes: 0, chunks: [], ended: false, url: "" };
      const bss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise((r) => bss.on("listening", r));
      bss.on("connection", (ws, req) => {
        got2.url = req.url;
        ws.send(JSON.stringify({ type: "ready", sid: "smoke-b", dests: ["Local"], dry: false }));
        ws.on("message", (d, bin) => {
          if (!bin) {
            if (JSON.parse(String(d)).type === "end") got2.ended = true;
            return;
          }
          got2.bytes += d.length;
          got2.chunks.push(Buffer.from(d));
        });
      });
      const opensBefore = events.filter((e) => e.event === "open").length;
      const closedBefore = events.filter((e) => e.event === "closed").length;
      const startB = await client.call("startStream", { url: `ws://127.0.0.1:${bss.address().port}/ingest?t=smoke-b`, kbps: 3000, prefer: "obs_x264" });
      step(`built-in bridge: streaming with ${startB.encoder.label}`);
      await new Promise((r) => setTimeout(r, 8000));
      await client.call("stopStream");
      for (let i = 0; i < 50 && events.filter((e) => e.event === "closed").length === closedBefore; i++) await new Promise((r) => setTimeout(r, 100));
      bss.close();
      const openB = events.filter((e) => e.event === "open").slice(opensBefore)[0];
      if (openB?.data?.bridge !== "js") return fail(`the built-in bridge wasn't used (${JSON.stringify(openB?.data ?? null)})`);
      if (!got2.ended) return fail("built-in bridge: relay never got the end message");
      if (got2.bytes < 500_000) return fail(`built-in bridge: relay got only ${got2.bytes} bytes`);
      const fileB = path.join(app.getPath("temp"), "whoslive-smoke-bridge.mkv");
      writeFileSync(fileB, Buffer.concat(got2.chunks));
      const probeB = JSON.parse(execFileSync(path.join(engineDir(), "ffprobe.exe"), ["-v", "error", "-show_streams", "-show_format", "-of", "json", fileB]).toString());
      const bv = probeB.streams.find((x) => x.codec_type === "video");
      const ba = probeB.streams.find((x) => x.codec_type === "audio");
      step(`built-in bridge probe: video ${bv?.codec_name} ${bv?.width}x${bv?.height}, audio ${ba?.codec_name} ${ba?.sample_rate} Hz`);
      if (bv?.codec_name !== "h264" || bv.width !== 1920 || bv.height !== 1080) return fail("built-in bridge: video isn't 1080p H.264");
      if (ba?.codec_name !== "aac") return fail("built-in bridge: audio isn't AAC");
      // Every frame decodes (ffmpeg exits non-zero, and execFileSync throws, on a broken stream).
      execFileSync(path.join(engineDir(), "ffmpeg.exe"), ["-v", "error", "-xerror", "-i", fileB, "-f", "null", "-"]);
      const bpx = execFileSync(path.join(engineDir(), "ffmpeg.exe"), ["-v", "error", "-sseof", "-1.5", "-i", fileB, "-frames:v", "1", "-vf", "scale=192:108", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
      const bat = (x, y) => [...bpx.subarray((y * 192 + x) * 3, (y * 192 + x) * 3 + 3)];
      if (!near(bat(144, 27), [0x18, 0xc2, 0xb4])) return fail(`built-in bridge: the picture isn't the scene (${bat(144, 27)})`);
      rmSync(fileB, { force: true });
      const errs = engineErrors.slice(before).filter((x) => /^relay:/.test(x));
      if (errs.length) return fail(`built-in bridge: ${errs.join(" | ")}`);
      step("built-in bridge on the real engine: OBS published to the app, the relay got 1080p H.264 + AAC that decodes end to end");
    }

    vss.close();
    feed.stop();
    site.close();
    client.stop();
    wss.close();
    step("PASS");
    setTimeout(() => app.exit(0), 1500);
  } catch (e) {
    fail(e?.stack ?? e);
  }
});

// Windows benchmark: plain OBS, Streamlabs (when it can be driven), and Studio's engine.
// One command from the repo: node scripts/bench/run.mjs
// See docs/benchmark.md. This does not change how the app draws a user's scene.
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateAssets } from "./lib/assets.mjs";
import { classifyProc } from "./lib/classify.mjs";
import { ObsWs } from "./lib/obs-ws.mjs";
import { startNullRtmp } from "./lib/rtmp-null.mjs";
import { processesCsv, summarizeRun, toCsv, toMarkdown } from "./lib/summary.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = path.join(ROOT, "bench-out");
const BENCH = path.join(ROOT, "scripts", "bench");

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`[bench] ${m}`);

function runNode(script, args = []) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: ROOT, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${script} exited ${r.status}`);
}

function npm(args) {
  const cmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`npm ${args.join(" ")} exited ${r.status}`);
}

async function findFile(dir, base) {
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const hit = await findFile(p, base);
      if (hit) return hit;
    } else if (e.name.toLowerCase() === base.toLowerCase()) return p;
  }
  return null;
}

async function download(url, dest, ms = 180000) {
  const res = await fetch(url, { headers: { "User-Agent": "whoslive-studio-bench" }, redirect: "follow", signal: AbortSignal.timeout(ms) });
  if (!res.ok || !res.body) throw new Error(`${url} returned ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  if (/text\/html/i.test(type)) throw new Error(`${url} returned a web page, not a file`);
  const { Readable } = await import("node:stream");
  const { pipeline } = await import("node:stream/promises");
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
}

function writeObsConfig(dir, { port, encoder, bitrate }) {
  const root = path.join(dir, "config", "obs-studio");
  mkdirSync(path.join(root, "basic", "profiles", "Bench"), { recursive: true });
  mkdirSync(path.join(root, "plugin_config", "obs-websocket"), { recursive: true });
  writeFileSync(path.join(dir, "portable_mode"), "");
  writeFileSync(path.join(root, "global.ini"), `[General]
FirstRun=true
EnableAutoUpdates=false

[Basic]
Profile=Bench
ProfileDir=Bench
SceneCollection=Bench
SceneCollectionFile=Bench

[Video]
Renderer=Direct3D 11
`);
  writeFileSync(path.join(root, "basic", "profiles", "Bench", "basic.ini"), `[General]
Name=Bench

[Output]
Mode=Simple

[SimpleOutput]
VBitrate=${bitrate}
ABitrate=160
UseAdvanced=false
Preset=veryfast
RecQuality=Stream
RecFormat2=mkv
StreamEncoder=${encoder}
FilePath=${OUT.replaceAll("\\", "/")}

[Video]
BaseCX=1920
BaseCY=1080
OutputCX=1920
OutputCY=1080
FPSType=0
FPSCommon=60
FPSInt=60
FPSNum=60
FPSDen=1
ScaleType=bicubic
`);
  writeFileSync(path.join(root, "plugin_config", "obs-websocket", "config.json"), JSON.stringify({
    alerts_enabled: false,
    auth_required: false,
    first_load: false,
    server_enabled: true,
    server_port: port,
  }, null, 2));
}

function killTree(pid) {
  if (!pid || process.platform !== "win32") return;
  spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true });
}

function writePids(file, ids) {
  writeFileSync(file, JSON.stringify([...new Set(ids.filter((n) => Number.isInteger(n) && n > 0))]));
}

function installRoot(exe) {
  const dir = path.dirname(exe);
  return /bin[\\/]64bit$/i.test(dir) ? path.resolve(dir, "..", "..") : dir;
}

async function latestObsZip() {
  const res = await fetch("https://api.github.com/repos/obsproject/obs-studio/releases/latest", {
    headers: { "User-Agent": "whoslive-studio-bench", Accept: "application/vnd.github+json" },
  });
  if (!res.ok) throw new Error(`OBS release list failed: ${res.status}`);
  const data = await res.json();
  const asset = (data.assets ?? []).find((a) => /Windows-x64\.zip$/i.test(a.name) && !/pdb|symbol/i.test(a.name));
  if (!asset) throw new Error(`no Windows zip on OBS ${data.tag_name}`);
  return { tag: data.tag_name, url: asset.browser_download_url, name: asset.name };
}

function startSampler(rootsFile, gpuFile) {
  const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(BENCH, "sample-metrics.ps1"), "-RootsFile", rootsFile, "-GpuFile", gpuFile, "-IntervalMs", "1000"], {
    cwd: ROOT,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const samples = [];
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("{")) continue;
      try {
        const row = JSON.parse(line);
        const procs = (Array.isArray(row.procs) ? row.procs : row.procs ? [row.procs] : []).map((p) => ({ ...p, role: classifyProc(p.name, p.cmd) }));
        samples.push({ t: row.t, cpuCorePct: row.cpuCorePct, ramMb: row.ramMb, gpu3d: row.gpu3d, procs });
      } catch {
        /* partial line */
      }
    }
  });
  child.stderr.on("data", (d) => {
    const s = String(d).trim();
    if (s) log(`metrics: ${s.slice(0, 300)}`);
  });
  return { child, samples };
}

function startAssetServer() {
  const files = {
    "/alert.html": path.join(BENCH, "alert.html"),
    "/webgl.html": path.join(BENCH, "webgl.html"),
  };
  const gpuFps = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname === "/fps") {
      const fps = Number(u.searchParams.get("v"));
      if (Number.isFinite(fps)) gpuFps.push({ t: Date.now(), fps });
      res.writeHead(204);
      res.end();
      return;
    }
    const file = files[u.pathname];
    if (!file) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, gpuFps, close: () => new Promise((r) => server.close(() => r())) }));
  });
}

async function ensureObs(cache) {
  const marker = path.join(cache, "obs-version.txt");
  const have = existsSync(marker) ? readFileSync(marker, "utf8").trim() : "";
  let info;
  try {
    info = await latestObsZip();
  } catch (e) {
    const exe = await findFile(cache, "obs64.exe");
    if (exe) {
      log(`OBS download failed (${e.message}); using the cached copy`);
      return exe;
    }
    throw e;
  }
  let exe = have === `${info.tag} ${info.name}` ? await findFile(cache, "obs64.exe") : null;
  if (!exe) {
    log(`downloading ${info.name}`);
    await mkdir(cache, { recursive: true });
    const zip = path.join(cache, info.name);
    await download(info.url, zip);
    spawnSync("tar", ["-xf", zip, "-C", cache], { cwd: ROOT, stdio: "inherit" });
    exe = await findFile(cache, "obs64.exe");
    if (!exe) throw new Error("obs64.exe was not in the OBS zip");
    writeFileSync(marker, `${info.tag} ${info.name}`);
  }
  log(`OBS ${info.tag}: ${exe}`);
  return exe;
}

function spawnLogged(exe, args, { cwd, logPath }) {
  const out = createWriteStream(logPath, { flags: "a" });
  const child = spawn(exe, args, { cwd, windowsHide: false, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(out);
  child.stderr.pipe(out);
  child.once("exit", () => out.end());
  return child;
}

async function obsLogs(exe) {
  const dirs = [path.dirname(exe), installRoot(exe)];
  const chunks = [];
  for (const dir of dirs) {
    const logDir = path.join(dir, "config", "obs-studio", "logs");
    let names = [];
    try {
      names = (await readdir(logDir)).filter((n) => n.endsWith(".txt"));
    } catch {
      continue;
    }
    const latest = names.sort().at(-1);
    if (!latest) continue;
    const text = readFileSync(path.join(logDir, latest), "utf8");
    chunks.push(text.slice(-4000));
  }
  return chunks.join("\n---\n");
}

async function connectObs(port) {
  const obs = new ObsWs(`ws://127.0.0.1:${port}`);
  const hello = await obs.connect(8000);
  return { obs, hello };
}

async function place(obs, scene, name, kind, settings, box) {
  const created = await obs.call("CreateInput", { sceneName: scene, inputName: name, inputKind: kind, inputSettings: settings, sceneItemEnabled: true });
  await obs.call("SetSceneItemTransform", {
    sceneName: scene,
    sceneItemId: created.sceneItemId,
    sceneItemTransform: {
      positionX: box.x,
      positionY: box.y,
      boundsType: "OBS_BOUNDS_SCALE_INNER",
      boundsAlignment: 5,
      boundsWidth: box.w,
      boundsHeight: box.h,
    },
  });
  return created;
}

async function runObs({ exe, rtmp, alertUrl, assets, seconds, warmup, encoder, rootsFile, samples, gpuFps }) {
  const port = 4455;
  const bitrate = 6000;
  for (const dir of [path.dirname(exe), installRoot(exe)]) writeObsConfig(dir, { port, encoder, bitrate });
  const logPath = path.join(OUT, "obs.log");
  const child = spawnLogged(exe, ["--portable", "--disable-shutdown-check", "--multi", "--profile", "Bench", "--collection", "Bench"], { cwd: path.dirname(exe), logPath });
  writePids(rootsFile, [child.pid]);
  let obs = null;
  try {
    const tEnd = Date.now() + 90000;
    let last = "OBS websocket did not open";
    while (Date.now() < tEnd) {
      if (child.exitCode != null) throw new Error(`OBS exited ${child.exitCode} before the websocket opened`);
      try {
        const conn = await connectObs(port);
        obs = conn.obs;
        log(`OBS websocket ${conn.hello?.obsWebSocketVersion ?? ""} (OBS ${conn.hello?.obsVersion ?? "?"})`);
        break;
      } catch (e) {
        last = e.message;
        await sleep(1000);
      }
    }
    if (!obs) throw new Error(`${last}\n${await obsLogs(exe)}`);
    try {
      await obs.call("SetVideoSettings", { fpsNumerator: 60, fpsDenominator: 1, baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080 });
    } catch (e) {
      log(`SetVideoSettings: ${e.message} (profile ini still asks for 1080p60)`);
    }
    const scene = "Bench";
    await obs.call("CreateScene", { sceneName: scene }).catch(() => undefined);
    await obs.call("SetCurrentProgramScene", { sceneName: scene });
    const kinds = (await obs.call("GetInputKindList")).inputKinds ?? [];
    const textKind = ["text_gdiplus_v3", "text_gdiplus_v2", "text_gdiplus", "text_ft2_source_v2", "text_ft2_source"].find((k) => kinds.includes(k));
    if (!textKind) throw new Error(`OBS has no text source (saw ${kinds.filter((k) => /text/i.test(k)).join(", ") || "none"})`);
    for (const kind of ["ffmpeg_source", "image_source", "browser_source"]) if (!kinds.includes(kind)) throw new Error(`OBS is missing ${kind}`);
    await place(obs, scene, "video", "ffmpeg_source", { is_local_file: true, local_file: assets.motion, looping: true, restart_on_activate: true, hw_decode: true }, { x: 0, y: 0, w: 1920, h: 1080 });
    await place(obs, scene, "logo", "image_source", { file: assets.logo }, { x: 1500, y: 36, w: 380, h: 180 });
    await place(obs, scene, "spark", "image_source", { file: assets.gif }, { x: 36, y: 800, w: 240, h: 240 });
    await place(obs, scene, "chat", textKind, { text: "viewer: hello from chat 0", extents: true, extents_cx: 480, extents_cy: 640 }, { x: 36, y: 36, w: 480, h: 640 });
    await place(obs, scene, "alert", "browser_source", {
      url: alertUrl,
      width: 1280,
      height: 240,
      fps: 30,
      fps_custom: true,
      shutdown: false,
      restart_when_active: true,
      css: "body { background-color: rgba(0, 0, 0, 0); margin: 0; overflow: hidden; }",
    }, { x: 620, y: 24, w: 680, h: 200 });
    await obs.call("SetStreamServiceSettings", { streamServiceType: "rtmp_custom", streamServiceSettings: { server: rtmp.url, key: rtmp.key } });
    await obs.call("SetProfileParameter", { parameterCategory: "SimpleOutput", parameterName: "VBitrate", parameterValue: String(bitrate) });
    await obs.call("SetProfileParameter", { parameterCategory: "SimpleOutput", parameterName: "StreamEncoder", parameterValue: encoder });
    await obs.call("StartStream");
    const up = Date.now() + 30000;
    let active = false;
    while (Date.now() < up) {
      const st = await obs.call("GetStreamStatus");
      if (st.outputActive) { active = true; break; }
      await sleep(500);
    }
    if (!active) throw new Error(`OBS did not start streaming\n${await obsLogs(exe)}`);
    const t0 = Date.now();
    log("OBS is streaming");
    const stats = [];
    const end = t0 + (warmup + seconds) * 1000;
    let n = 0;
    while (Date.now() < end) {
      const s = await obs.call("GetStats");
      stats.push({
        t: Date.now(),
        renderMs: s.averageFrameRenderTime,
        fps: s.activeFps,
        renderSkipped: s.renderSkippedFrames,
        renderTotal: s.renderTotalFrames,
        outputSkipped: s.outputSkippedFrames,
        outputTotal: s.outputTotalFrames,
      });
      n += 1;
      if (n % 2 === 0) {
        const lines = Array.from({ length: 8 }, (_, i) => `viewer: hello from chat ${n - i}`);
        await obs.call("SetInputSettings", { inputName: "chat", inputSettings: { text: lines.join("\n") }, overlay: true }).catch(() => undefined);
      }
      await sleep(1000);
    }
    const t1 = Date.now();
    await obs.call("StopStream").catch(() => undefined);
    writeFileSync(path.join(OUT, "obs-stats.jsonl"), stats.map((s) => JSON.stringify(s)).join("\n") + "\n");
    return { t0, t1, stats, samples: samples.filter((s) => s.t >= t0 && s.t <= t1), gpuFps: gpuFps.filter((s) => s.t >= t0 && s.t <= t1) };
  } finally {
    obs?.close();
    killTree(child.pid);
    writePids(rootsFile, []);
  }
}

async function bundleStudio() {
  runNode(path.join(ROOT, "build.mjs"));
  const esbuild = await import("esbuild");
  await esbuild.build({
    entryPoints: [path.join(BENCH, "studio-session.js")],
    outfile: path.join(ROOT, "dist", "studio-bench.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron", "ws"],
    logLevel: "warning",
    banner: { js: '"use strict";' },
  });
}

function runStudio({ mode, seconds, warmup, encoder, assets, rootsFile, samples, gpuFps }) {
  const exe = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
  if (!existsSync(exe)) throw new Error("electron.exe is missing; npm ci did not install Electron");
  const statsPath = path.join(OUT, `studio-${mode}-stats.jsonl`);
  writeFileSync(statsPath, "");
  const child = spawn(exe, [path.join(ROOT, "dist", "studio-bench.cjs")], {
    cwd: ROOT,
    windowsHide: false,
    env: {
      ...process.env,
      WL_ENGINE_DIR: path.join(ROOT, "vendor", "obs-studio-node"),
      WL_BENCH_MODE: mode,
      WL_BENCH_SECONDS: String(seconds),
      WL_BENCH_WARMUP: String(warmup),
      WL_BENCH_ASSETS: path.dirname(assets.motion),
      WL_BENCH_COMPOSITOR: path.join(BENCH, "compositor.js"),
      WL_BENCH_WINDOW: path.join(BENCH, "studio-window.html"),
      WL_BENCH_OUT: statsPath,
      WL_BENCH_ENCODER: encoder,
      WL_BENCH_KBPS: "6000",
    },
  });
  writePids(rootsFile, [child.pid]);
  const logPath = path.join(OUT, `studio-${mode}.log`);
  const out = createWriteStream(logPath);
  let openAt = 0;
  let doneAt = 0;
  let failText = "";
  let buf = "";
  const take = (text) => {
    buf += text;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      out.write(line + "\n");
      if (line.startsWith("BENCH_OPEN")) openAt = Number(line.split(" ")[1]) || Date.now();
      if (line.startsWith("BENCH_DONE")) doneAt = Number(line.split(" ")[1]) || Date.now();
      if (line.startsWith("BENCH_FAIL")) failText = line.slice("BENCH_FAIL".length).trim();
      if (line.startsWith("engine ") || line.startsWith("overlay ")) log(line.slice(0, 240));
    }
  };
  child.stdout.on("data", (d) => take(d.toString()));
  child.stderr.on("data", (d) => take(d.toString()));
  const limit = (warmup + seconds + 150) * 1000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      killTree(child.pid);
      reject(new Error(`Studio ${mode} did not finish within ${limit / 1000}s`));
    }, limit);
    child.once("exit", (code) => {
      clearTimeout(timer);
      out.end();
      writePids(rootsFile, []);
      if (failText || code !== 0 || !openAt) {
        reject(new Error(failText || `Studio ${mode} exited ${code} without streaming`));
        return;
      }
      const stats = readFileSync(statsPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((s) => s.source !== "bench");
      const t0 = openAt;
      const t1 = doneAt || Date.now();
      resolve({ t0, t1, stats, samples: samples.filter((s) => s.t >= t0 && s.t <= t1), gpuFps: gpuFps.filter((s) => s.t >= t0 && s.t <= t1) });
    });
  }).finally(() => killTree(child.pid));
}

async function tryStreamlabs() {
  const cached = [
    path.join(process.env.LOCALAPPDATA ?? "", "Programs", "streamlabs-desktop", "Streamlabs Desktop.exe"),
    path.join(process.env.PROGRAMFILES ?? "", "Streamlabs Desktop", "Streamlabs Desktop.exe"),
  ].find((p) => p && existsSync(p));
  if (cached) return { exe: cached, reason: "Streamlabs is installed, but it has no unattended scene API. Build the scene by hand (docs/benchmark.md) and re-run with --only streamlabs --attach." };
  const urls = [
    "https://cdn-studio.streamlabs.com/Streamlabs+Desktop+Setup.exe",
    "https://slobs-cdn.streamlabs.com/Streamlabs+Desktop+Setup.exe",
  ];
  const setup = path.join(OUT, "StreamlabsSetup.exe");
  let last = "no download URL responded with an installer";
  for (const url of urls) {
    try {
      log(`trying Streamlabs installer ${url}`);
      await download(url, setup, 180000);
      const { openSync, readSync, closeSync, statSync } = await import("node:fs");
      const fd = openSync(setup, "r");
      const head = Buffer.alloc(2);
      readSync(fd, head, 0, 2, 0);
      closeSync(fd);
      if (head.toString() !== "MZ" || statSync(setup).size < 1_000_000) throw new Error("download was not an installer");
      const inst = spawnSync(setup, ["/S"], { timeout: 180000, windowsHide: true });
      if (inst.status !== 0) throw new Error(`silent install exited ${inst.status}`);
      return { exe: setup, reason: "Silent install returned, but Streamlabs still has no unattended scene API. Build the scene by hand and re-run with --only streamlabs --attach." };
    } catch (e) {
      last = e.message;
    }
  }
  return { exe: null, reason: `Streamlabs could not be installed headlessly (${last}). Install it by hand and re-run with --only streamlabs --attach. Steps are in docs/benchmark.md.` };
}

function pidsMatching(pattern) {
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.Name -match '${pattern}' } | Select-Object -ExpandProperty ProcessId`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", script], { windowsHide: true, encoding: "utf8" });
  return String(r.stdout ?? "").split(/\s+/).map((s) => Number(s)).filter((n) => n > 0);
}

async function main() {
  if (flag("self-test")) {
    const r = spawnSync(process.execPath, ["--test", "tests/bench/rtmp.test.mjs", "tests/bench/summary.test.mjs"], { cwd: ROOT, stdio: "inherit" });
    process.exit(r.status ?? 1);
  }
  if (process.platform !== "win32") {
    console.error("This benchmark runs on Windows. The checks that do not need OBS are: node scripts/bench/run.mjs --self-test");
    process.exit(2);
  }
  const seconds = Math.max(30, Number(arg("seconds", "180")) || 180);
  const warmup = Math.max(0, Number(arg("warmup", "20")) || 20);
  const encoderName = arg("encoder", "x264") === "nvenc" ? "nvenc" : "x264";
  const studioEncoder = encoderName === "nvenc" ? "obs_nvenc_h264_tex" : "obs_x264";
  const only = new Set((arg("only", "obs,studio-overlay,studio-native,streamlabs") || "").split(",").map((s) => s.trim()).filter(Boolean));
  mkdirSync(OUT, { recursive: true });
  const rootsFile = path.join(OUT, "roots.json");
  const gpuFile = path.join(OUT, "gpu-roots.json");
  writePids(rootsFile, []);
  writePids(gpuFile, []);

  if (!existsSync(path.join(ROOT, "node_modules", "electron"))) {
    log("installing dependencies");
    npm(["ci"]);
  }
  log("engine bundle");
  runNode(path.join(ROOT, "scripts", "fetch-osn.mjs"));
  const ffmpeg = path.join(ROOT, "vendor", "obs-studio-node", "ffmpeg.exe");
  if (!existsSync(ffmpeg)) throw new Error("vendor ffmpeg.exe is missing after fetch-osn");

  const assetDir = path.join(OUT, "assets");
  log("generating the clip, image and GIF");
  const assets = await generateAssets(assetDir, ffmpeg);
  const obsExe = only.has("obs") ? await ensureObs(path.join(OUT, "cache")).catch((e) => {
    if (only.has("obs")) throw e;
    log(e.message);
    return null;
  }) : null;
  if (only.has("studio-overlay") || only.has("studio-native")) {
    log("building the studio session");
    await bundleStudio();
  }

  const rtmp = await startNullRtmp({ port: 0 }).catch(async (e) => {
    if (e.code !== "EADDRINUSE" && e.code !== "EACCES") throw e;
    return startNullRtmp({ port: 0 });
  });
  const site = await startAssetServer();
  const alertUrl = `http://127.0.0.1:${site.port}/alert.html`;
  log(`null RTMP ${rtmp.url}/${rtmp.key}`);
  log(`alert page ${alertUrl}`);

  let gpu = null;
  let adapter = "";
  const gpuFps = [];
  const spin = path.join(BENCH, "gpu-load", "spin.exe");
  const built = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(BENCH, "gpu-load", "build.ps1")], { cwd: ROOT, encoding: "utf8" });
  if (built.status === 0 && existsSync(spin)) {
    gpu = spawn(spin, [], { windowsHide: false, stdio: ["ignore", "pipe", "pipe"] });
    writePids(gpuFile, [gpu.pid]);
    let buf = "";
    gpu.stdout.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const fps = /^fps\s+([0-9.]+)/.exec(line);
        const name = /^adapter\s+(.+)/.exec(line);
        if (name) adapter = name[1];
        if (fps) gpuFps.push({ t: Date.now(), fps: Number(fps[1]) });
      }
    });
    log("D3D11 load started");
  } else {
    const edge = [path.join(process.env["PROGRAMFILES(X86)"] ?? "", "Microsoft", "Edge", "Application", "msedge.exe"), path.join(process.env.PROGRAMFILES ?? "", "Microsoft", "Edge", "Application", "msedge.exe")].find((p) => existsSync(p));
    if (edge) {
      const url = `http://127.0.0.1:${site.port}/webgl.html?report=${encodeURIComponent(`http://127.0.0.1:${site.port}/fps`)}`;
      gpu = spawn(edge, ["--user-data-dir=" + path.join(OUT, "edge-profile"), "--no-first-run", "--disable-gpu-vsync", "--disable-frame-rate-limit", url], { windowsHide: false, stdio: "ignore" });
      writePids(gpuFile, [gpu.pid]);
      adapter = "WebGL via Microsoft Edge (D3D spin.exe did not build)";
      gpuFps.push = site.gpuFps.push.bind(site.gpuFps);
      log("WebGL load started in Edge");
    } else log(`no GPU load: ${built.stderr || built.stdout || "MSVC and Edge are both missing"}`);
  }
  // The Edge fallback records into site.gpuFps. Read that array when D3D isn't running.
  const fpsOf = () => (gpu && adapter.startsWith("WebGL") ? site.gpuFps : gpuFps);

  const sampler = startSampler(rootsFile, gpuFile);
  log("measuring the load on its own");
  await sleep(8000);
  const base0 = Date.now();
  await sleep(20000);
  const base1 = Date.now();
  const baselineFps = median(fpsOf().filter((s) => s.t >= base0 && s.t <= base1).map((s) => s.fps));
  log(`load alone: ${baselineFps ?? "no"} fps (${adapter || "no adapter line"})`);

  const runs = [];
  const record = async (id, label, fn) => {
    log(`starting ${label}`);
    try {
      const got = await fn();
      runs.push({ id, label, ok: true, t0: got.t0, t1: got.t1, warmupMs: warmup * 1000, targetFps: 60, baselineFps, samples: got.samples, stats: got.stats, gpuFps: got.gpuFps });
      log(`${label} finished`);
    } catch (e) {
      runs.push({ id, label, ok: false, error: String(e.message ?? e).slice(0, 1500), t0: 0, t1: 0, warmupMs: 0, samples: [], stats: [], gpuFps: [], baselineFps });
      log(`${label} failed: ${e.message}`);
    }
    writePids(rootsFile, []);
    await sleep(8000);
  };

  if (only.has("obs")) {
    if (!obsExe) runs.push({ id: "obs", label: "OBS Studio", ok: false, error: "OBS was not downloaded", t0: 0, t1: 0, samples: [], stats: [], gpuFps: [] });
    else await record("obs", "OBS Studio", () => runObs({ exe: obsExe, rtmp, alertUrl, assets, seconds, warmup, encoder: encoderName, rootsFile, samples: sampler.samples, gpuFps: fpsOf() }));
  }
  if (only.has("studio-overlay")) {
    await record("studio-overlay", "Studio overlay path", () => runStudio({ mode: "overlay", seconds, warmup, encoder: studioEncoder, assets, rootsFile, samples: sampler.samples, gpuFps: fpsOf() }));
  }
  if (only.has("studio-native")) {
    await record("studio-native", "Studio native images and GIF", () => runStudio({ mode: "native", seconds, warmup, encoder: studioEncoder, assets, rootsFile, samples: sampler.samples, gpuFps: fpsOf() }));
  }
  if (only.has("streamlabs")) {
    if (flag("attach")) {
      log("waiting for a publish on the null RTMP server (start Streamlabs streaming now)");
      const before = rtmp.published();
      const until = Date.now() + 10 * 60 * 1000;
      while (rtmp.published() <= before && Date.now() < until) await sleep(1000);
      if (rtmp.published() <= before) {
        runs.push({ id: "streamlabs", label: "Streamlabs Desktop", ok: false, error: "No stream arrived on the null RTMP server.", t0: 0, t1: 0, samples: [], stats: [], gpuFps: [] });
      } else {
        const pids = pidsMatching("Streamlabs|obs64|obs-browser");
        writePids(rootsFile, pids);
        const t0 = Date.now();
        await sleep((warmup + seconds) * 1000);
        const t1 = Date.now();
        writePids(rootsFile, []);
        runs.push({ id: "streamlabs", label: "Streamlabs Desktop", ok: true, note: "Attached to a stream you started. Scene contents are whatever you built.", t0, t1, warmupMs: warmup * 1000, targetFps: 60, baselineFps, samples: sampler.samples.filter((s) => s.t >= t0 && s.t <= t1), stats: [], gpuFps: fpsOf().filter((s) => s.t >= t0 && s.t <= t1) });
      }
    } else {
      const sl = await tryStreamlabs();
      runs.push({ id: "streamlabs", label: "Streamlabs Desktop", ok: false, error: sl.reason, t0: 0, t1: 0, samples: [], stats: [], gpuFps: [], baselineFps });
    }
  }

  killTree(gpu?.pid);
  sampler.child.kill();
  await rtmp.close();
  await site.close();

  const rows = runs.map(summarizeRun);
  const md = toMarkdown(rows, {
    title: "WhosLive Studio engine benchmark",
    when: `${new Date().toISOString()} · ${os.cpus().length} logical cores · ${os.release()}`,
    encoder: encoderName === "nvenc" ? "NVENC CBR 6000 kbps" : "x264 veryfast CBR 6000 kbps",
    adapter: adapter || "no concurrent GPU load",
  });
  writeFileSync(path.join(OUT, "results.csv"), toCsv(rows));
  writeFileSync(path.join(OUT, "processes.csv"), processesCsv(rows));
  writeFileSync(path.join(OUT, "summary.md"), md);
  console.log("\n" + md);
  const required = rows.filter((r) => r.id !== "streamlabs");
  const failed = required.filter((r) => !r.ok);
  if (failed.length) {
    log(`${failed.map((r) => r.id).join(", ")} did not produce numbers`);
    process.exit(1);
  }
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

main().catch((e) => {
  console.error(e?.stack || e);
  process.exit(1);
});

// Builds the official WhosLive Stream Deck plugin and writes release/*.streamDeckPlugin (a zip). Source stays in
// stream-deck/; the packaged file is a build artifact and is not committed.
import { build } from "esbuild";
import { deflateRawSync } from "node:zlib";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN = path.join(ROOT, "stream-deck", "com.whoslive.streamdeck.sdPlugin");
const RELEASE = path.join(ROOT, "release");
const OUT = path.join(RELEASE, "com.whoslive.streamdeck.streamDeckPlugin");

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, acc);
    else acc.push(full);
  }
  return acc;
}

export function validatePlugin(dir = PLUGIN) {
  const problems = [];
  const manifestPath = path.join(dir, "manifest.json");
  if (!existsSync(manifestPath)) return ["missing manifest.json"];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.Author !== "WhosLive") problems.push("Author must be WhosLive");
  if (manifest.UUID !== "com.whoslive.streamdeck") problems.push("unexpected plugin UUID");
  if (manifest.Software?.MinimumVersion !== "7.1") problems.push("Software.MinimumVersion must be 7.1");
  const wanted = [
    "com.whoslive.streamdeck.switch-scene",
    "com.whoslive.streamdeck.toggle-mic",
    "com.whoslive.streamdeck.toggle-desktop",
    "com.whoslive.streamdeck.toggle-record",
    "com.whoslive.streamdeck.save-clip",
    "com.whoslive.streamdeck.open-recordings",
    "com.whoslive.streamdeck.start-stream",
    "com.whoslive.streamdeck.end-stream",
    "com.whoslive.streamdeck.toggle-live",
  ];
  const got = (manifest.Actions ?? []).map((a) => a.UUID);
  for (const id of wanted) if (!got.includes(id)) problems.push(`missing action ${id}`);
  for (const action of manifest.Actions ?? []) {
    if ((action.States ?? []).length > 1 && action.DisableAutomaticStates !== true) {
      problems.push(`${action.UUID} must set DisableAutomaticStates so the key mirrors Studio`);
    }
  }
  const files = walk(dir).map((f) => path.relative(dir, f).replaceAll("\\", "/"));
  for (const file of files) {
    if (!/\.(html|js|mjs|css|json)$/i.test(file)) continue;
    const text = readFileSync(path.join(dir, file), "utf8");
    if (/sdpi-components\.dev|https?:\/\/[^"' ]+cdn/i.test(text)) problems.push(`${file} loads an external CDN`);
  }
  const pi = path.join(dir, "ui", "switch-scene.html");
  if (!existsSync(pi)) problems.push("missing scene property inspector");
  else {
    const html = readFileSync(pi, "utf8");
    if (!html.includes("switch-scene.js") || html.includes("https://")) problems.push("property inspector must use local assets only");
  }
  if (!existsSync(path.join(dir, "ui", "switch-scene.js"))) problems.push("missing local property inspector script");
  if (!existsSync(path.join(dir, "imgs", "plugin", "marketplace.png"))) problems.push("missing marketplace icon");
  if (!existsSync(path.join(dir, manifest.CodePath || "bin/plugin.js"))) problems.push("plugin binary is not built");
  return problems;
}

async function bundle() {
  mkdirSync(path.join(PLUGIN, "bin"), { recursive: true });
  await build({
    entryPoints: [path.join(PLUGIN, "src", "plugin.js")],
    outfile: path.join(PLUGIN, "bin", "plugin.js"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    logLevel: "warning",
    banner: { js: '"use strict";' },
  });
}

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function dosTime(date = new Date()) {
  const time = ((date.getHours() & 31) << 11) | ((date.getMinutes() & 63) << 5) | Math.floor(date.getSeconds() / 2);
  const day = (((date.getFullYear() - 1980) & 127) << 9) | (((date.getMonth() + 1) & 15) << 5) | (date.getDate() & 31);
  return { time, day };
}

function zipEntries(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const { time, day } = dosTime();
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = entry.data;
    const compressed = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const localFull = Buffer.concat([local, name, compressed]);
    locals.push(localFull);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, name]));
    offset += localFull.length;
  }
  const centralDir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralDir, end]);
}

export function listZipNames(buf) {
  const names = [];
  let offset = 0;
  while (offset < buf.length - 4) {
    const sig = buf.readUInt32LE(offset);
    if (sig !== 0x02014b50) {
      offset++;
      continue;
    }
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    names.push(buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8"));
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

function zipPlugin() {
  mkdirSync(RELEASE, { recursive: true });
  rmSync(OUT, { force: true });
  const stage = path.join(RELEASE, "streamdeck-stage");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const dest = path.join(stage, "com.whoslive.streamdeck.sdPlugin");
  cpSync(PLUGIN, dest, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(PLUGIN, src).replaceAll("\\", "/");
      if (!rel) return true;
      return !/^(src|node_modules|logs)(\/|$)/.test(rel) && !rel.endsWith(".map") && rel !== ".gitignore";
    },
  });
  const entries = walk(dest).map((file) => ({
    name: path.relative(stage, file).replaceAll("\\", "/"),
    data: readFileSync(file),
  }));
  writeFileSync(OUT, zipEntries(entries));
  rmSync(stage, { recursive: true, force: true });
}

async function main() {
  const packOnly = process.argv.includes("--pack-only");
  if (!packOnly) {
    const icons = spawnSync(process.execPath, [path.join(ROOT, "scripts", "generate-streamdeck-icons.mjs")], { stdio: "inherit" });
    if (icons.status !== 0) process.exit(icons.status ?? 1);
    await bundle();
  }
  const problems = validatePlugin();
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  if (process.argv.includes("--validate-only")) {
    console.log("Stream Deck plugin is valid");
  } else {
    zipPlugin();
    const size = statSync(OUT).size;
    writeFileSync(path.join(RELEASE, "streamdeck-plugin.json"), JSON.stringify({ file: path.basename(OUT), bytes: size }, null, 2));
    console.log(`packed ${OUT} (${size} bytes)`);
  }
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  await main();
}

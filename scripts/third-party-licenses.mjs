// Writes LICENSES/THIRD-PARTY-NOTICES.txt and LICENSES/third-party/* from LICENSES/components.json (OBS's engine) and
// the npm packages esbuild bundles into dist/. Run it after changing OSN_VERSION or a bundled package, and commit the
// result: the installer ships LICENSES/ and the app's Help menu opens it.
//   node scripts/third-party-licenses.mjs           fetch every license file and write the notices
//   node scripts/third-party-licenses.mjs --check   no network: fail when the notices are missing or out of date
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.join(ROOT, "LICENSES");
const OUT = path.join(DIR, "third-party");
const NOTICES = path.join(DIR, "THIRD-PARTY-NOTICES.txt");
const manifest = JSON.parse(await readFile(path.join(DIR, "components.json"), "utf8"));

/** The engine version and checksum scripts/fetch-osn.mjs pins; the notices must describe that exact engine. */
async function pinnedEngine() {
  const src = await readFile(path.join(ROOT, "scripts/fetch-osn.mjs"), "utf8");
  const version = /OSN_VERSION = "([^"]+)"/.exec(src)?.[1];
  const sha256 = /OSN_SHA256 = "([^"]+)"/.exec(src)?.[1];
  return { version, sha256 };
}

/** The node_modules packages esbuild puts into dist/, from the same entry points as build.mjs. */
async function bundledPackages() {
  const common = { bundle: true, platform: "node", format: "cjs", target: "node22", external: ["electron"], write: false, metafile: true, logLevel: "silent", define: { __CHANNEL__: "{}" } };
  const entries = ["src/main.js", "src/engine/host.js", "src/preload.js", "src/picker-preload.js", "src/prompt-preload.js"].map((e) => path.join(ROOT, e));
  const names = new Set();
  for (const entry of entries) {
    const { metafile } = await build({ ...common, entryPoints: [entry], outfile: "out.cjs" });
    for (const input of Object.keys(metafile.inputs)) {
      const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
      if (m) names.add(m[1]);
    }
  }
  const out = [];
  for (const name of [...names].sort()) {
    const dir = path.join(ROOT, "node_modules", name);
    const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
    const file = (await readdir(dir)).find((f) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(f));
    out.push({ name, version: pkg.version, license: typeof pkg.license === "string" ? pkg.license : JSON.stringify(pkg.license ?? "UNKNOWN"), text: file ? await readFile(path.join(dir, file), "utf8") : null });
  }
  return out;
}

async function fetchText(url) {
  let res;
  for (let attempt = 0; attempt < 4; attempt++) {
    res = await fetch(url, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (res && (res.ok || res.status < 500)) break;
    await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
  }
  if (!res?.ok) throw new Error(`${res?.status ?? "no answer"} ${url}`);
  const body = await res.text();
  // googlesource serves raw files base64-encoded with ?format=TEXT.
  return url.includes("googlesource.com") ? Buffer.from(body, "base64").toString("utf8") : body;
}

async function licenseFromArchive(url, member) {
  const tmp = await mkdtemp(path.join(tmpdir(), "lic-"));
  try {
    const file = path.join(tmp, "a.tgz");
    const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    await writeFile(file, Buffer.from(await res.arrayBuffer()));
    execFileSync("tar", ["-xzf", file, "-C", tmp, member]);
    return await readFile(path.join(tmp, member), "utf8");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

const rule = (c = "=") => c.repeat(100);

function render(engine, components, npm) {
  const lines = [
    "WhosLive Studio: third-party software notices",
    rule(),
    "",
    "WhosLive Studio is free software: you can redistribute it and/or modify it under the terms of the GNU General",
    "Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option)",
    "any later version. See LICENSE next to this folder. The WhosLive name and logo are trademarks of WhosLive, Inc. and",
    "are not licensed under the GPL.",
    "",
    `The app includes OBS's engine (obs-studio-node ${engine.version}, built by Streamlabs from OBS Studio), FFmpeg and the`,
    "components below, each under its own license. The full license texts follow this list; GPL, LGPL, Apache and MPL",
    "texts are also in LICENSES/texts.",
    "",
    "Source code: every release on https://github.com/WhosLive0707/whoslive-studio-desktop/releases carries the source",
    `of WhosLive Studio for that build and engine-sources-${engine.version}.tar.gz, the complete source of OBS's engine,`,
    "FFmpeg, x264 and the other GPL, LGPL and MPL components listed here, at the exact versions shipped.",
    "",
    rule(),
    "Components of OBS's engine",
    rule(),
    "",
  ];
  for (const c of components) {
    lines.push(`${c.name} ${c.version}`, `  License: ${c.license}`, `  Used in: ${c.usedIn}`);
    if (c.git) lines.push(`  Source: ${c.git.replace(/\.git$/, "")} at ${c.ref}`);
    else if (c.archive) lines.push(`  Source: ${c.archive}`);
    else if (c.sourceNote) lines.push(`  Source: ${c.sourceNote}`);
    lines.push("");
  }
  lines.push("Not shipped with the app:", ...manifest.notBundled.map((n) => `  - ${n}`), "");
  lines.push(rule(), "Packages bundled into the app's own code (npm)", rule(), "");
  for (const p of npm) lines.push(`${p.name} ${p.version}  (${p.license})`);
  lines.push("", "Electron and Chromium: their licenses ship next to the app as LICENSE.electron.txt and LICENSES.chromium.html.", "");
  lines.push(rule(), "License texts", rule(), "");
  for (const c of components) lines.push(rule("-"), `${c.name} ${c.version} (${c.license})`, rule("-"), "", c.text.trim(), "");
  for (const p of npm) if (p.text) lines.push(rule("-"), `${p.name} ${p.version} (${p.license})`, rule("-"), "", p.text.trim(), "");
  return lines.join("\n");
}

const engine = await pinnedEngine();
if (engine.version !== manifest.engine.version || engine.sha256 !== manifest.engine.sha256) {
  console.error(`LICENSES/components.json describes obs-studio-node ${manifest.engine.version} but scripts/fetch-osn.mjs pins ${engine.version}.`);
  console.error("Update components.json for the new engine (versions, refs, licenses), then run this script without --check.");
  process.exit(1);
}

if (process.argv.includes("--check")) {
  const missing = ["LICENSE", "AGREEMENT.txt", "LICENSES/THIRD-PARTY-NOTICES.txt", "LICENSES/texts/GPL-2.0.txt", "LICENSES/texts/GPL-3.0.txt"].filter((f) => !existsSync(path.join(ROOT, f)));
  for (const c of manifest.components) if (!existsSync(path.join(OUT, `${c.id}.txt`)) && c.licenseUrls?.length !== 0) missing.push(`LICENSES/third-party/${c.id}.txt`);
  const notices = existsSync(NOTICES) ? await readFile(NOTICES, "utf8") : "";
  if (notices && !notices.includes(`obs-studio-node ${engine.version}`)) missing.push(`THIRD-PARTY-NOTICES.txt for engine ${engine.version}`);
  for (const p of await bundledPackages()) if (notices && !notices.includes(`${p.name} ${p.version} `)) missing.push(`notice for npm package ${p.name} ${p.version}`);
  if (missing.length) {
    console.error(`License files missing or out of date:\n  ${missing.join("\n  ")}\nRun: node scripts/third-party-licenses.mjs`);
    process.exit(1);
  }
  console.log(`License files are complete for obs-studio-node ${engine.version}.`);
  process.exit(0);
}

await mkdir(OUT, { recursive: true });
const failed = [];
const components = [];
for (const c of manifest.components) {
  const parts = [];
  try {
    // maxLines keeps only the license comment at the top of a source file (headers that carry their own notice).
    for (const url of c.licenseUrls ?? []) parts.push(c.maxLines ? (await fetchText(url)).split("\n").slice(0, c.maxLines).join("\n") : await fetchText(url));
    if (c.licenseFromArchive) parts.push(await licenseFromArchive(c.archive, c.licenseFromArchive));
  } catch (e) {
    failed.push(`${c.id}: ${e.message}`);
    continue;
  }
  const text = parts.length ? parts.join(`\n\n${rule("-")}\n\n`) : `No license file is published for ${c.name}. ${c.todo ?? ""}`.trim();
  await writeFile(path.join(OUT, `${c.id}.txt`), text + "\n");
  components.push({ ...c, text });
}
const npm = await bundledPackages();
for (const p of npm) if (p.text) await writeFile(path.join(OUT, `npm-${p.name.replace("/", "__")}.txt`), p.text);
if (failed.length) {
  console.error(`Could not fetch:\n  ${failed.join("\n  ")}`);
  process.exit(1);
}
await writeFile(NOTICES, render(engine, components, npm));
console.log(`Wrote ${path.relative(ROOT, NOTICES)}: ${components.length} engine components, ${npm.length} npm packages.`);
const todo = manifest.components.filter((c) => c.todo);
if (todo.length) console.log(`Open items:\n  ${todo.map((c) => `${c.id}: ${c.todo}`).join("\n  ")}`);

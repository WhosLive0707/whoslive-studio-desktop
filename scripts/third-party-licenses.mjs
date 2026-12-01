// Writes LICENSES/THIRD-PARTY-NOTICES.txt and LICENSES/third-party/* from LICENSES/components.json (OBS's engine,
// Electron's FFmpeg) and the npm packages esbuild bundles into dist/. Run it after changing OSN_VERSION, the engine's
// components or a bundled package, and commit the result: the installer ships LICENSES/ and the app's Help menu opens it.
//   node scripts/third-party-licenses.mjs           fetch every license file and write the notices
//   node scripts/third-party-licenses.mjs --check   no network: fail when the notices are missing or out of date, and,
//                                                   once vendor/obs-studio-node is fetched, when a shipped engine binary
//                                                   has no entry in components.json or a removed plugin is still there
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
const ENGINE = path.join(ROOT, "vendor/obs-studio-node");
const manifest = JSON.parse(await readFile(path.join(DIR, "components.json"), "utf8"));

/** What scripts/fetch-osn.mjs pins and removes; the notices must describe exactly that engine. */
async function pinnedEngine() {
  const src = await readFile(path.join(ROOT, "scripts/fetch-osn.mjs"), "utf8");
  const version = /OSN_VERSION = "([^"]+)"/.exec(src)?.[1];
  const sha256 = /OSN_SHA256 = "([^"]+)"/.exec(src)?.[1];
  const unused = [...(/UNUSED = \[([\s\S]*?)\];/.exec(src)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  return { version, sha256, unused };
}

/** The node_modules packages esbuild puts into dist/ (nested copies included), from the same entries as build.mjs. */
async function bundledPackages() {
  const common = { bundle: true, platform: "node", format: "cjs", target: "node22", external: ["electron"], write: false, metafile: true, logLevel: "silent", define: { __CHANNEL__: "{}" } };
  const entries = ["src/main.js", "src/engine/host.js", "src/preload.js", "src/picker-preload.js", "src/prompt-preload.js"].map((e) => path.join(ROOT, e));
  const dirs = new Set();
  for (const entry of entries) {
    const { metafile } = await build({ ...common, entryPoints: [entry], outfile: "out.cjs" });
    for (const input of Object.keys(metafile.inputs)) {
      // The innermost node_modules/<package> folder: electron-updater's own copy of semver is its own package.
      const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input.replaceAll("\\", "/"));
      if (m) dirs.add(m[1]);
    }
  }
  const out = new Map();
  for (const rel of [...dirs].sort()) {
    const dir = path.isAbsolute(rel) ? rel : path.join(ROOT, rel);
    const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
    const license = typeof pkg.license === "string" ? pkg.license : JSON.stringify(pkg.license ?? "UNKNOWN");
    const file = (await readdir(dir)).find((f) => /^(licen[cs]e|copying)([.-].*)?$/i.test(f));
    const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
    // A package that publishes no license file still carries its license in package.json; say so with its author.
    const text = file
      ? await readFile(path.join(dir, file), "utf8")
      : `${pkg.name} ${pkg.version} is licensed under ${license}${author ? `, copyright ${author}` : ""}. The package publishes no license file; see ${pkg.repository?.url ?? pkg.homepage ?? "its npm page"}.`;
    out.set(`${pkg.name}@${pkg.version}`, { name: pkg.name, version: pkg.version, license, text });
  }
  return [...out.values()];
}

async function fetchBuffer(url, timeout = 30_000) {
  let res;
  for (let attempt = 0; attempt < 4; attempt++) {
    res = await fetch(url, { signal: AbortSignal.timeout(timeout) }).catch(() => null);
    if (res && (res.ok || res.status < 500)) break;
    await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
  }
  if (!res?.ok) throw new Error(`${res?.status ?? "no answer"} ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function fetchText(url) {
  const body = (await fetchBuffer(url)).toString("utf8");
  // googlesource serves raw files base64-encoded with ?format=TEXT.
  return url.includes("googlesource.com") ? Buffer.from(body, "base64").toString("utf8") : body;
}

/** One file out of a .tar.gz or .zip download. */
async function fromArchive(url, member) {
  const tmp = await mkdtemp(path.join(tmpdir(), "lic-"));
  try {
    const file = path.join(tmp, path.basename(new URL(url).pathname));
    await writeFile(file, await fetchBuffer(url, 300_000));
    if (file.endsWith(".zip")) return execFileSync("unzip", ["-p", file, member]).toString("utf8");
    // Relative to its folder: Git for Windows' GNU tar reads "C:\..." in -f as a remote host "C".
    execFileSync("tar", ["-xzf", path.basename(file), member], { cwd: tmp });
    return await readFile(path.join(tmp, member), "utf8");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

const glob = (pattern) => new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`, "i");

/** Every .dll, .exe and .node in the fetched engine, relative to it. */
async function engineBinaries(dir = ENGINE, rel = "") {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await engineBinaries(path.join(dir, e.name), r)));
    else if (/\.(dll|exe|node)$/i.test(e.name)) out.push(r);
  }
  return out;
}

const rule = (c = "=") => c.repeat(100);

function render(engine, components, npm) {
  const lines = [
    "WhosLive Studio: third-party software notices",
    rule(),
    "",
    "WhosLive Studio is free software: you can redistribute it and/or modify it under the terms of the GNU General",
    "Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option)",
    "any later version. It is distributed WITHOUT ANY WARRANTY. The license is LICENSE.txt in the folder WhosLive Studio",
    "is installed in. The WhosLive name and logo are trademarks of WhosLive, Inc. and are not licensed under the GPL.",
    "",
    `The app includes OBS's engine (obs-studio-node ${engine.version}, built by Streamlabs from OBS Studio), FFmpeg and the`,
    "components below, each under its own license. Their license texts follow this list; the GPL, LGPL, Apache and MPL",
    "texts are also in LICENSES/texts. Chromium's own credits for the browser-source engine (CEF) are",
    "resources/obs-studio-node/CHROMIUM-CREDITS.html; Electron's are LICENSE.electron.txt and LICENSES.chromium.html.",
    "",
    "Source code: every release on https://github.com/WhosLive0707/whoslive-studio-desktop/releases carries the source",
    `of WhosLive Studio for that build and engine-sources-${engine.version}.tar.gz, the complete source of OBS's engine,`,
    "FFmpeg (the engine's, CEF's and Electron's), x264 and the other components marked \"source included\" below, at the",
    "exact versions shipped. Or write to support@whoslive.io.",
    "",
    rule(),
    "Components",
    rule(),
    "",
  ];
  for (const c of components) {
    lines.push(`${c.name} ${c.version}`, `  License: ${c.license}${c.licenseNote ? ` (${c.licenseNote})` : ""}`, `  Used in: ${c.usedIn}`);
    if (c.git) lines.push(`  Source: ${c.git.replace(/\.git$/, "")} at ${c.ref} (source included)`);
    else if (c.archive) lines.push(`  Source: ${c.archive} (source included)`);
    else if (c.inside) lines.push(`  Source: part of ${components.find((x) => x.id === c.inside)?.name ?? c.inside} (source included)`);
    if (c.creditsNote) lines.push(`  ${c.creditsNote}`);
    lines.push("");
  }
  lines.push(...manifest.notBundled.map((n) => `Not shipped: ${n}`), "");
  lines.push(rule(), "Packages bundled into the app's own code (npm)", rule(), "");
  for (const p of npm) lines.push(`${p.name} ${p.version}  (${p.license})`);
  lines.push("", rule(), "License texts", rule(), "");
  for (const c of components) lines.push(rule("-"), `${c.name} ${c.version} (${c.license})`, rule("-"), "", c.text.trim(), "");
  for (const p of npm) lines.push(rule("-"), `${p.name} ${p.version} (${p.license})`, rule("-"), "", p.text.trim(), "");
  return lines.join("\n");
}

const engine = await pinnedEngine();
if (engine.version !== manifest.engine.version || engine.sha256 !== manifest.engine.sha256) {
  console.error(`LICENSES/components.json describes obs-studio-node ${manifest.engine.version} but scripts/fetch-osn.mjs pins ${engine.version}.`);
  console.error("Update components.json for the new engine (versions, refs, licenses, files), then run this script without --check.");
  process.exit(1);
}

if (process.argv.includes("--check")) {
  const problems = ["LICENSE", "AGREEMENT.txt", "LICENSES/THIRD-PARTY-NOTICES.txt", "LICENSES/texts/GPL-2.0.txt", "LICENSES/texts/GPL-3.0.txt", "LICENSES/texts/LGPL-2.1.txt"]
    .filter((f) => !existsSync(path.join(ROOT, f)))
    .map((f) => `missing ${f}`);
  for (const c of manifest.components) if (!existsSync(path.join(OUT, `${c.id}.txt`))) problems.push(`missing LICENSES/third-party/${c.id}.txt`);
  const notices = existsSync(NOTICES) ? await readFile(NOTICES, "utf8") : "";
  if (notices && !notices.includes(`obs-studio-node ${engine.version}`)) problems.push(`THIRD-PARTY-NOTICES.txt is not for engine ${engine.version}`);
  for (const c of manifest.components) if (notices && !notices.includes(`${c.name} ${c.version}`)) problems.push(`THIRD-PARTY-NOTICES.txt lacks ${c.name} ${c.version}`);
  for (const p of await bundledPackages()) if (notices && !notices.includes(`${p.name} ${p.version} `)) problems.push(`THIRD-PARTY-NOTICES.txt lacks npm package ${p.name} ${p.version}`);
  if (existsSync(path.join(ENGINE, "obs64.exe"))) {
    const patterns = manifest.components.flatMap((c) => (c.files ?? []).map((f) => glob(f)));
    for (const bin of await engineBinaries()) if (!patterns.some((re) => re.test(bin))) problems.push(`engine binary with no entry in components.json: ${bin}`);
    for (const u of engine.unused) if (existsSync(path.join(ENGINE, u))) problems.push(`removed plugin still in the engine: ${u}`);
    if (!existsSync(path.join(ENGINE, "CHROMIUM-CREDITS.html"))) problems.push("missing vendor/obs-studio-node/CHROMIUM-CREDITS.html");
  }
  if (problems.length) {
    console.error(`License files are incomplete:\n  ${problems.join("\n  ")}\nFix components.json if needed, then run: node scripts/third-party-licenses.mjs`);
    process.exit(1);
  }
  console.log(`License files are complete for obs-studio-node ${engine.version}${existsSync(path.join(ENGINE, "obs64.exe")) ? ", and every engine binary is accounted for" : ""}.`);
  process.exit(0);
}

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
const failed = [];
const components = [];
for (const c of manifest.components) {
  const parts = [];
  try {
    // maxLines keeps only the license comment at the top of a source file (headers that carry their own notice).
    for (const url of c.licenseUrls ?? []) parts.push(c.maxLines ? (await fetchText(url)).split("\n").slice(0, c.maxLines).join("\n") : await fetchText(url));
    if (c.licenseFromArchive) parts.push(await fromArchive(c.archive, c.licenseFromArchive));
    if (c.licenseFromZip) parts.push(await fromArchive(c.licenseFromZip.url, c.licenseFromZip.member));
  } catch (e) {
    failed.push(`${c.id}: ${e.message}`);
    continue;
  }
  const text = parts.length ? parts.join(`\n\n${rule("-")}\n\n`) : `No license text is published for ${c.name}. ${c.todo ?? ""}`.trim();
  await writeFile(path.join(OUT, `${c.id}.txt`), text + "\n");
  components.push({ ...c, text });
}
const npm = await bundledPackages();
for (const p of npm) await writeFile(path.join(OUT, `npm-${p.name.replace("/", "__")}-${p.version}.txt`), p.text);
if (failed.length) {
  console.error(`Could not fetch:\n  ${failed.join("\n  ")}`);
  process.exit(1);
}
await writeFile(NOTICES, render(engine, components, npm));
console.log(`Wrote ${path.relative(ROOT, NOTICES)}: ${components.length} components, ${npm.length} npm packages.`);
const todo = manifest.components.filter((c) => c.todo);
if (todo.length) console.log(`Open items:\n  ${todo.map((c) => `${c.id}: ${c.todo}`).join("\n  ")}`);

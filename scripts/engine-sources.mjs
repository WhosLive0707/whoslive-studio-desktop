// Packs the complete source of every component marked source: true in LICENSES/components.json (obs-studio-node,
// Streamlabs' OBS Studio with its submodules, FFmpeg, x264, every library compiled into them, the obs-deps scripts and
// patches that built them, CEF's and Electron's FFmpeg) at the exact commits shipped, into
// sources/engine-sources-<version>.tar.gz. release.yml attaches it to every release, next to the installer: that is how
// the app gives its users the corresponding source the GPL, LGPL and MPL require. A bundle already built from the same
// components.json is kept, so CI can cache it and an upstream outage doesn't block a release.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(await readFile(path.join(ROOT, "LICENSES/components.json"), "utf8"));
const { version } = manifest.engine;
const name = `engine-sources-${version}`;
const out = path.join(ROOT, "sources", `${name}.tar.gz`);
const stamp = `${out}.manifest-sha256`;
const manifestSum = createHash("sha256").update(await readFile(path.join(ROOT, "LICENSES/components.json"))).digest("hex");
if (existsSync(out) && existsSync(stamp) && (await readFile(stamp, "utf8")).trim() === manifestSum) {
  console.log(`${path.relative(ROOT, out)} is up to date`);
  process.exit(0);
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "ignore", "inherit"] });

async function download(url, file) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(300_000) }).catch(() => null);
    if (res?.ok) return writeFile(file, Buffer.from(await res.arrayBuffer()));
    if (attempt === 3) throw new Error(`download failed: ${res?.status ?? "no answer"} ${url}`);
    await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
  }
}

/** Every .git folder (the repo) and .git file (each submodule's pointer) under dir: the bundle is plain source. */
async function removeGitMetadata(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.name === ".git") await rm(p, { recursive: true, force: true });
    else if (entry.isDirectory()) await removeGitMetadata(p);
  }
}

const work = await mkdtemp(path.join(tmpdir(), "engine-sources-"));
const top = path.join(work, name);
try {
  await mkdir(top, { recursive: true });
  const lines = [
    `Source code of OBS's engine as shipped in WhosLive Studio (obs-studio-node ${version}).`,
    "",
    manifest.engine.builtFrom,
    "",
    "Each folder is the complete source of one component at the commit or release the shipped binaries were built from:",
    "",
  ];
  for (const c of manifest.components.filter((x) => x.source || x.inside)) {
    const dir = path.join(top, c.id);
    if (c.git) {
      await mkdir(dir);
      git(dir, "init", "-q");
      git(dir, "remote", "add", "origin", c.git);
      git(dir, "fetch", "-q", "--depth", "1", "origin", c.ref);
      git(dir, "checkout", "-q", "FETCH_HEAD");
      if (c.recursive) git(dir, "submodule", "update", "-q", "--init", "--recursive", "--depth", "1");
      await removeGitMetadata(dir);
      lines.push(`${c.id}/  ${c.name} ${c.version} (${c.license}): ${c.git} at ${c.ref}${c.recursive ? ", with submodules" : ""}`);
    } else if (c.archive) {
      await mkdir(dir);
      await download(c.archive, path.join(dir, path.basename(new URL(c.archive).pathname)));
      lines.push(`${c.id}/  ${c.name} ${c.version} (${c.license}): ${c.archive}`);
    } else {
      lines.push(`(${c.name}, ${c.license}: part of ${c.inside}/)`);
    }
    if (c.patchesNote) lines.push(`    ${c.patchesNote}`);
  }
  lines.push("", "License texts: texts/. Full component list with licenses: components.json and THIRD-PARTY-NOTICES.txt.");
  await writeFile(path.join(top, "README.txt"), lines.join("\n") + "\n");
  await cp(path.join(ROOT, "LICENSES/components.json"), path.join(top, "components.json"));
  await cp(path.join(ROOT, "LICENSES/THIRD-PARTY-NOTICES.txt"), path.join(top, "THIRD-PARTY-NOTICES.txt"));
  await cp(path.join(ROOT, "LICENSES/texts"), path.join(top, "texts"), { recursive: true });
  await mkdir(path.dirname(out), { recursive: true });
  // A relative archive name, run from its folder: Git for Windows' GNU tar reads "D:\..." in -f as a remote host "D".
  execFileSync("tar", ["-czf", path.basename(out), "-C", work, name], { cwd: path.dirname(out), stdio: "inherit" });
  await writeFile(stamp, manifestSum);
  console.log(`${path.relative(ROOT, out)}: ${((await stat(out)).size / 1048576).toFixed(1)} MB`);
} finally {
  await rm(work, { recursive: true, force: true });
}

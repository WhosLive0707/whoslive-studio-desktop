// Signs the engine files a build signs as ours (engineFilesToSign) before electron-builder runs, and keeps the signed
// copies in .engine-signed/ (a CI cache keyed on the engine pin), so a build with the same engine reuses them instead of
// signing ~55 files one call at a time. A miss signs them in a few batched Azure calls. electron-builder.config.cjs then
// leaves every file listed in vendor/presigned.json alone. Run on Windows with the AZURE_* signing variables set.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { engineFilesToSign, hasSignature } = require("./unsigned-binaries.cjs");
const { azureSignOptions, PRESIGNED_LIST } = require("./azure-signing.cjs");

const ROOT = "vendor/obs-studio-node";
const CACHE = ".engine-signed";
const BATCH = 20;

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** True when the cached manifest signed exactly these files, each from the same unsigned original. */
export function reusable(manifest, current) {
  if (!manifest || !Array.isArray(manifest.files) || manifest.files.length !== current.length) return false;
  const byPath = new Map(manifest.files.map((f) => [f.path, f]));
  return current.every((c) => byPath.get(c.path)?.original === c.sha256);
}

/** PowerShell's single-quoted form of a value. */
export const quote = (v) => `'${String(v).replace(/'/g, "''")}'`;

/** The Invoke-TrustedSigning command for some files, with electron-builder's own parameters (windowsSignAzureManager). */
export function signCommand(files, options = azureSignOptions) {
  const params = {
    Endpoint: options.endpoint,
    CertificateProfileName: options.certificateProfileName,
    CodeSigningAccountName: options.codeSigningAccountName,
    TimestampRfc3161: "http://timestamp.acs.microsoft.com",
    TimestampDigest: "SHA256",
    FileDigest: "SHA256",
    Files: files.join(","),
  };
  return `Invoke-TrustedSigning ${Object.entries(params).map(([k, v]) => `-${k} ${quote(v)}`).join(" ")}`;
}

function powershell(command) {
  execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", command], { stdio: "inherit" });
}

function sign(files) {
  try {
    powershell("Install-PackageProvider -Name NuGet -MinimumVersion 2.8.5.201 -Force -Scope CurrentUser | Out-Null");
  } catch {
    // Already installed on GitHub's Windows images.
  }
  powershell("Install-Module -Name TrustedSigning -MinimumVersion 0.5.0 -Force -Repository PSGallery -Scope CurrentUser");
  for (let i = 0; i < files.length; i += BATCH) {
    powershell(`$ErrorActionPreference = 'Stop'; ${signCommand(files.slice(i, i + BATCH).map((f) => path.resolve(ROOT, f)))}`);
  }
  const missed = files.filter((f) => !hasSignature(path.join(ROOT, f)));
  if (missed.length) throw new Error(`still unsigned after signing: ${missed.join(", ")}`);
}

function main() {
  if (!existsSync(path.join(ROOT, "obs64.exe"))) throw new Error(`${ROOT} is missing; run scripts/fetch-osn.mjs first`);
  const files = engineFilesToSign(ROOT);
  const current = files.map((f) => ({ path: f, sha256: sha256(path.join(ROOT, f)) }));
  const manifestFile = path.join(CACHE, "manifest.json");
  const manifest = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, "utf8")) : null;
  const cached = reusable(manifest, current) && manifest.files.every((f) => existsSync(path.join(CACHE, "files", f.path)) && sha256(path.join(CACHE, "files", f.path)) === f.signed);

  if (cached) {
    for (const f of files) copyFileSync(path.join(CACHE, "files", f), path.join(ROOT, f));
    console.log(`Reused ${files.length} signed engine files from ${CACHE}.`);
  } else {
    sign(files);
    rmSync(CACHE, { recursive: true, force: true });
    const out = current.map((c) => {
      const to = path.join(CACHE, "files", c.path);
      mkdirSync(path.dirname(to), { recursive: true });
      copyFileSync(path.join(ROOT, c.path), to);
      return { path: c.path, original: c.sha256, signed: sha256(to) };
    });
    writeFileSync(manifestFile, JSON.stringify({ files: out }, null, 2));
    console.log(`Signed ${files.length} engine files and kept the signed copies in ${CACHE}.`);
  }
  writeFileSync(PRESIGNED_LIST, JSON.stringify(files, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

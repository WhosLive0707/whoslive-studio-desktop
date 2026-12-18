import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { reusable, signCommand, quote } from "../../scripts/presign-engine.mjs";

const require = createRequire(import.meta.url);
const { engineFilesToSign, presignedEngineFiles, signEntries } = require("../../scripts/unsigned-binaries.cjs");

function pe({ signed = false } = {}) {
  const b = Buffer.alloc(1024);
  b.write("MZ", 0, "latin1");
  b.writeUInt32LE(0x80, 0x3c);
  b.writeUInt32LE(0x00004550, 0x80);
  b.writeUInt16LE(0x20b, 0x80 + 24);
  if (signed) b.writeUInt32LE(0x100, 0x80 + 24 + 112 + 4 * 8 + 4);
  return b;
}

function engineFolder() {
  const dir = mkdtempSync(path.join(tmpdir(), "wl-presign-"));
  mkdirSync(path.join(dir, "obs-plugins", "64bit"), { recursive: true });
  mkdirSync(path.join(dir, "data", "obs-plugins", "win-capture"), { recursive: true });
  writeFileSync(path.join(dir, "obs64.exe"), pe());
  writeFileSync(path.join(dir, "obs-ffmpeg-mux.exe"), pe({ signed: true }));
  writeFileSync(path.join(dir, "obs.dll"), pe());
  writeFileSync(path.join(dir, "obs_studio_client.node"), pe());
  writeFileSync(path.join(dir, "obs-plugins", "64bit", "d3dcompiler_47.dll"), pe({ signed: true }));
  writeFileSync(path.join(dir, "data", "obs-plugins", "win-capture", "inject-helper64.exe"), pe({ signed: true }));
  writeFileSync(path.join(dir, "data", "obs-plugins", "win-capture", "get-graphics-offsets32.exe"), pe({ signed: true }));
  writeFileSync(path.join(dir, "index.js"), "module.exports = {};\n");
  return dir;
}

test("the engine files signed as ours: unsigned libraries and every program but OBS's game-capture helpers", () => {
  assert.deepEqual(engineFilesToSign(engineFolder()), ["obs-ffmpeg-mux.exe", "obs.dll", "obs64.exe", "obs_studio_client.node"]);
});

test("only listed files that now carry a signature count as presigned", () => {
  const dir = engineFolder();
  const list = path.join(dir, "presigned.json");
  assert.deepEqual(presignedEngineFiles(dir, list), []);
  writeFileSync(list, JSON.stringify(["obs-ffmpeg-mux.exe", "obs.dll", "gone.dll"]));
  assert.deepEqual(presignedEngineFiles(dir, list), ["obs-ffmpeg-mux.exe"]);
});

test("presigned files become electron-builder exclusions in both separators", () => {
  assert.deepEqual(signEntries("obs-studio-node", ["obs-plugins/64bit/obs-x264.dll"]).map((e) => `!${e}`), [
    "!obs-studio-node/obs-plugins/64bit/obs-x264.dll",
    "!obs-studio-node\\obs-plugins\\64bit\\obs-x264.dll",
  ]);
});

test("cached signed copies are reused only for the same files from the same originals", () => {
  const manifest = { files: [{ path: "a.dll", original: "1", signed: "s1" }, { path: "b.exe", original: "2", signed: "s2" }] };
  assert.equal(reusable(manifest, [{ path: "a.dll", sha256: "1" }, { path: "b.exe", sha256: "2" }]), true);
  assert.equal(reusable(manifest, [{ path: "a.dll", sha256: "1" }, { path: "b.exe", sha256: "changed" }]), false);
  assert.equal(reusable(manifest, [{ path: "a.dll", sha256: "1" }]), false);
  assert.equal(reusable(manifest, [{ path: "a.dll", sha256: "1" }, { path: "c.exe", sha256: "2" }]), false);
  assert.equal(reusable(null, []), false);
});

test("the signing command quotes every value for PowerShell and lists the files together", () => {
  assert.equal(quote("it's"), "'it''s'");
  const cmd = signCommand(["C:\\a\\x.dll", "C:\\a\\y.exe"], { endpoint: "https://e", certificateProfileName: "P", codeSigningAccountName: "A" });
  assert.match(cmd, /^Invoke-TrustedSigning -Endpoint 'https:\/\/e' -CertificateProfileName 'P' -CodeSigningAccountName 'A' /);
  assert.match(cmd, / -Files 'C:\\a\\x\.dll,C:\\a\\y\.exe'$/);
});

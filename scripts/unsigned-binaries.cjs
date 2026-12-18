// The engine files that come without a signature: most of obs-studio-node's DLLs, its .node, CEF and the encoders.
// Windows' Smart App Control (App Control) blocks unsigned files it doesn't know, and which one it blocks changes from
// one start to the next. On one creator's PC it blocked obs-browser.dll (no overlays), then a file OBS needs to start at
// all ("The app's engine couldn't start"), then win-capture.dll (no display, window or game capture). A file signed by
// a trusted publisher is let through. electron-builder.config.cjs signs exactly these as ours; files that came signed
// (OBS's game-capture helpers, Microsoft's DLLs) keep their maker's signature.
const fs = require("fs");
const path = require("path");

/** Windows programs and libraries: what Windows checks a signature on before it runs or loads one. */
const BINARY = /\.(dll|exe|node)$/i;

/** "signed" or "unsigned" for a Windows program or library (by the certificate table in its header), null for any
 *  other file. */
function signature(file) {
  const fd = fs.openSync(file, "r");
  try {
    const read = (at, n) => {
      const b = Buffer.alloc(n);
      return fs.readSync(fd, b, 0, n, at) === n ? b : null;
    };
    const dos = read(0, 64);
    if (!dos || dos.readUInt16LE(0) !== 0x5a4d) return null;
    const pe = dos.readUInt32LE(0x3c);
    const head = read(pe, 24 + 2);
    if (!head || head.readUInt32LE(0) !== 0x00004550) return null;
    // The security directory (the fifth data directory) of a 64-bit (0x20b) or 32-bit optional header.
    const dirs = pe + 24 + (head.readUInt16LE(24) === 0x20b ? 112 : 96);
    const security = read(dirs + 4 * 8, 8);
    return security && security.readUInt32LE(4) > 0 ? "signed" : "unsigned";
  } finally {
    fs.closeSync(fd);
  }
}

/** True when the file is a Windows program or library that carries a signature. */
function hasSignature(file) {
  return signature(file) === "signed";
}

/** Paths (relative to root, forward slashes) of the programs and libraries under root, optionally only those whose
 *  signature state matches. */
function binaries(root, state) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && BINARY.test(e.name) && (state ? signature(full) === state : signature(full) !== null)) {
        out.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out.sort();
}

/** Paths (relative to root, forward slashes) of the programs and libraries under root that carry no signature. */
function unsignedBinaries(root) {
  return binaries(root, "unsigned");
}

/** OBS's game-capture helpers keep OBS's own signature (electron-builder.config.cjs explains why). */
const OBS_SIGNED_HELPERS = ["inject-helper32.exe", "inject-helper64.exe", "get-graphics-offsets32.exe", "get-graphics-offsets64.exe"];

/** The engine files a build signs as ours: its unsigned libraries, and every program but OBS's game-capture helpers. */
function engineFilesToSign(root) {
  const libraries = unsignedBinaries(root).filter((f) => !/\.exe$/i.test(f));
  const programs = binaries(root).filter((f) => /\.exe$/i.test(f) && !OBS_SIGNED_HELPERS.includes(path.posix.basename(f)));
  return [...new Set([...libraries, ...programs])].sort();
}

/** The engine files scripts/presign-engine.mjs already signed (listed in `list`), that still carry a signature. */
function presignedEngineFiles(root, list) {
  if (!fs.existsSync(list)) return [];
  const files = JSON.parse(fs.readFileSync(list, "utf8"));
  return files.filter((f) => fs.existsSync(path.join(root, f)) && hasSignature(path.join(root, f)));
}

/**
 * electron-builder's signExts entries for those files: electron-builder signs a copied file when its path ends with
 * an entry, and compares paths as the OS writes them, so each file is named in both separators.
 */
function signEntries(prefix, files) {
  return files.flatMap((f) => [`${prefix}/${f}`, `${prefix}\\${f.split("/").join("\\")}`]);
}

/** Signing rules for the root DLLs from the same Electron version the app packages. */
function electronSigningEntries(root, platform = process.platform) {
  // npm ci installs the package, not the binary. Do not let a Windows build silently sign zero DLLs on a cold runner.
  if (platform === "win32" && !fs.existsSync(path.join(root, "electron.exe"))) {
    throw new Error("Electron’s Windows binaries are missing. Run npm run dist to fetch them before signing.");
  }
  return unsignedBinaries(root).filter((f) => !f.includes("/") && /\.dll$/i.test(f));
}

module.exports = {
  OBS_SIGNED_HELPERS,
  hasSignature,
  unsignedBinaries,
  engineFilesToSign,
  presignedEngineFiles,
  signEntries,
  electronSigningEntries,
};

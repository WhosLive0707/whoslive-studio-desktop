// One config for both channels (channels.json), picked by WL_CHANNEL like build.mjs.
// Prod keeps 0.1.1's appId and GitHub "latest" feed, so installed copies update in place. Dev is its own app whose
// feed is the fixed "dev" pre-release, so both can be installed side by side.
const channels = require("./channels.json");

const fs = require("fs");

const key = process.env.WL_CHANNEL === "prod" ? "prod" : "dev";
// OBS's engine (obs-studio-node, fetched by scripts/fetch-osn.mjs) goes next to the app, outside the asar: it is a
// native module with its own executables. Builds without it are the browser-engine app they always were.
const withEngine = fs.existsSync("vendor/obs-studio-node/obs64.exe");
// The engine's libraries that came unsigned (scripts/unsigned-binaries.cjs): signed as ours, or Windows' Smart App
// Control may block one and the engine doesn't start, or starts without capture or overlays. Its programs (.exe) are
// signed as ours anyway, except the game-capture helpers below.
const { OBS_SIGNED_HELPERS, unsignedBinaries, presignedEngineFiles, signEntries, electronSigningEntries } = require("./scripts/unsigned-binaries.cjs");
const { azureSignOptions, PRESIGNED_LIST } = require("./scripts/azure-signing.cjs");
const engineLibraries = withEngine ? signEntries("obs-studio-node", unsignedBinaries("vendor/obs-studio-node").filter((f) => !/\.exe$/i.test(f))) : [];
// CI signs the engine before this runs, once per engine version (scripts/presign-engine.mjs): those files aren't signed again.
const presigned = withEngine ? signEntries("obs-studio-node", presignedEngineFiles("vendor/obs-studio-node", PRESIGNED_LIST)).map((e) => `!${e}`) : [];
// npm's predist step downloads the pinned Electron runtime before electron-builder loads this config. The packager
// matches the unsigned DLLs that live next to the app by their bare name.
const electronLibraries = electronSigningEntries("node_modules/electron/dist");
const ch = channels[key];
const owner = "WhosLive0707";
const repo = "whoslive-studio-desktop";

module.exports = {
  appId: ch.appId,
  productName: ch.productName,
  directories: { output: "release", buildResources: "assets" },
  files: ["dist/**/*", "package.json"],
  // The app's license, the installer's license page and every third-party notice ship next to WhosLive Studio.exe
  // (LICENSES/: THIRD-PARTY-NOTICES.txt, the license texts, components.json). Electron adds LICENSE.electron.txt and
  // LICENSES.chromium.html itself.
  extraFiles: [{ from: "LICENSE", to: "LICENSE.txt" }, "AGREEMENT.txt", { from: "LICENSES", to: "LICENSES" }],
  ...(withEngine ? { extraResources: [{ from: "vendor/obs-studio-node", to: "obs-studio-node", filter: ["**/*", "!**/*.pdb"] }] } : {}),
  extraMetadata: { name: ch.name, productName: ch.productName },
  win: {
    target: [{ target: "nsis", arch: ["x64"] }],
    icon: "assets/icon.png",
    // OBS's game-capture helpers keep OBS's own signature. They inject into games, and antivirus trusts them by OBS's
    // signature and hashes; re-signed as ours they look like a new, unknown injector (Norton flagged it). Everything
    // else that is an .exe is signed as ours, and so is every library (engine or Electron) that came unsigned.
    signExts: [...engineLibraries, ...electronLibraries, ...presigned, ...OBS_SIGNED_HELPERS.map((f) => `!${f}`)],
    // Signed with Azure Artifact Signing; electron-builder reads AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET from the environment.
    azureSignOptions,
  },
  // "always": a fresh install or reinstall puts the desktop shortcut back, even if it was lost before.
  // include: closes only what runs from this install folder, OBS's engine included (assets/installer.nsh).
  nsis: { artifactName: ch.artifact, license: "AGREEMENT.txt", createDesktopShortcut: "always", include: "assets/installer.nsh" },
  // The official app can't be run as plain Node or with a debugger (Electron fuses, set before signing). Beta keeps
  // them: diagnosing a creator's PC needs DevTools there.
  ...(key === "prod" ? { electronFuses: { runAsNode: false, enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: false } } : {}),
  detectUpdateChannel: false,
  publish:
    key === "prod"
      ? { provider: "github", owner, repo, releaseType: "release" }
      : { provider: "generic", url: `https://github.com/${owner}/${repo}/releases/download/dev` },
};

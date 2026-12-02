// One config for both channels (channels.json), picked by WL_CHANNEL like build.mjs.
// Prod keeps 0.1.1's appId and GitHub "latest" feed, so installed copies update in place. Dev is its own app whose
// feed is the fixed "dev" pre-release, so both can be installed side by side.
const channels = require("./channels.json");

const fs = require("fs");

const key = process.env.WL_CHANNEL === "prod" ? "prod" : "dev";
// OBS's engine (obs-studio-node, fetched by scripts/fetch-osn.mjs) goes next to the app, outside the asar: it is a
// native module with its own executables. Builds without it are the browser-engine app they always were.
const withEngine = fs.existsSync("vendor/obs-studio-node/obs64.exe");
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
    // else that is an .exe is signed as ours.
    signExts: ["!inject-helper32.exe", "!inject-helper64.exe", "!get-graphics-offsets32.exe", "!get-graphics-offsets64.exe"],
    // Signed with Azure Artifact Signing; electron-builder reads AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET from the environment.
    azureSignOptions: {
      publisherName: "WhosLive Inc.",
      endpoint: "https://eus.codesigning.azure.net",
      codeSigningAccountName: "whoslivesigning",
      certificateProfileName: "WhosLiveStudio",
    },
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

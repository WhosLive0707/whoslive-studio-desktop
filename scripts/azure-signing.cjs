// The Azure Artifact Signing account both electron-builder (electron-builder.config.cjs) and scripts/presign-engine.mjs sign with.
const azureSignOptions = {
  publisherName: "WhosLive Inc.",
  endpoint: "https://eus.codesigning.azure.net",
  codeSigningAccountName: "whoslivesigning",
  certificateProfileName: "WhosLiveStudio",
};

/** The engine files presign-engine.mjs signed, outside vendor/obs-studio-node so it isn't packaged. */
const PRESIGNED_LIST = "vendor/presigned.json";

module.exports = { azureSignOptions, PRESIGNED_LIST };

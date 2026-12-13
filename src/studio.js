import { CHANNEL } from "./channel.js";

export const DEFAULT_STUDIO_URL = CHANNEL.studioUrl;
export const MENU_ACTIONS = { "obs-import": "Import scenes from OBS…" };

// WhosLive's production Studio: every web release reaches the app with no reinstall.
const PROD_URL = "https://whoslive.io/studio";
const BETA_URL = "https://beta.whoslive.io/studio";

export const STUDIO_CHOICES = [
  { id: "prod", label: "WhosLive Studio", url: PROD_URL },
  { id: "beta", label: "Beta (beta.whoslive.io)", url: BETA_URL },
];

/**
 * Addresses older versions saved that no longer point at a real Studio: 0.1.1 opened Lovable's copy by default, its
 * menu opened the sites' landing pages, and up to 0.1.11 the app opened beta. A saved one moves to its Studio.
 */
const MOVED = {
  "https://beta.whoslive.io/studio": DEFAULT_STUDIO_URL,
  "https://beta.whoslive.io/": DEFAULT_STUDIO_URL,
  "https://www.whoslive.io/studio": DEFAULT_STUDIO_URL,
  "https://whoslive-studio.lovable.app/studio": DEFAULT_STUDIO_URL,
  "https://whoslivebeta.lovable.app/studio": DEFAULT_STUDIO_URL,
  "https://studio.whoslive.io/studio": DEFAULT_STUDIO_URL,
  "https://studio.whoslive.io/": DEFAULT_STUDIO_URL,
  // The old dev Studio (frozen): each app opens its own Studio instead (the Beta app: beta).
  "https://dev-studio.whoslive.io/studio": DEFAULT_STUDIO_URL,
  "https://dev-studio.whoslive.io/": DEFAULT_STUDIO_URL,
};

/** WhosLive's own addresses, trusted wherever Studio moves between them (whoslive.io takes over after the merge). */
const WHOSLIVE_ORIGINS = ["https://beta.whoslive.io", "https://whoslive.io", "https://www.whoslive.io", "https://whoslivebeta.lovable.app"];
export const movedStudioUrl = (url) => MOVED[url] ?? url;

export function cleanStudioUrl(raw) {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLocalHost(u.hostname))) return null;
    return u.toString();
  } catch {
    return null;
  }
}

const isLocalHost = (host) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";

export function originOf(url) {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
}

export function trustedOrigins(current) {
  const out = new Set();
  for (const u of [current, ...STUDIO_CHOICES.map((c) => c.url), ...WHOSLIVE_ORIGINS]) {
    const o = originOf(u);
    if (o) out.add(o);
  }
  return out;
}

export const isBlank = (url) => url === "" || url === "about:blank";

export function openTarget(url, trusted) {
  if (isBlank(url)) return "app";
  const o = originOf(url);
  if (!o) return "deny";
  return trusted.has(o) ? "app" : "browser";
}

export function chromeIdentity(original) {
  return original
    .replace(/\s?Electron\/[\d.]+/i, "")
    .replace(/\s?WhosLive(?:[\s-]?Studio)?\/[\d.]+/i, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

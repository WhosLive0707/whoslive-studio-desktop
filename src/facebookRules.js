// What the app's Facebook reader (facebook.js) accepts: which addresses it opens, which pages mean "sign in", and the
// comments it passes on. No Electron here, so tests can load it.

export const isHost = (host, re) => typeof host === "string" && re.test(host);
export const FACEBOOK = /(^|\.)facebook\.com$/i;
/** Facebook's sign-in can pass through Meta's account pages. */
export const SIGN_IN_HOSTS = /(^|\.)(facebook\.com|meta\.com)$/i;

export function hostOf(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" ? u.hostname : "";
  } catch {
    return "";
  }
}

/** The video's id in a facebook.com address ("/{owner}/videos/{id}/", "/watch/live/?v={id}", "/watch/?v={id}"), or "". */
export function videoIdOf(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return "";
  }
  const m = /\/videos\/(?:[^/]+\/)?(\d{1,25})\/?$/.exec(u.pathname);
  if (m) return m[1];
  const v = u.searchParams.get("v") ?? "";
  return /^\d{1,25}$/.test(v) && /^\/(?:watch(?:\/live)?\/?|video\.php)$/.test(u.pathname) ? v : "";
}

/** A live's page Studio may have the app read: https, a facebook.com host, a video's address. Else null. */
export function cleanFacebookUrl(raw) {
  if (typeof raw !== "string" || raw.length > 600) return null;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port || !isHost(u.hostname, FACEBOOK)) return null;
  u.hash = "";
  const url = u.toString();
  return videoIdOf(url) ? url : null;
}

/** One comment from the hidden page, checked: { id, video, name, text } (id and video digits or ""). Else null. */
export function cleanComment(c) {
  if (!c || typeof c !== "object") return null;
  const str = (v, n) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");
  const digits = (v) => (typeof v === "string" && /^\d{1,25}$/.test(v) ? v : "");
  const name = str(c.name, 80);
  const text = str(c.text, 600);
  if (!name || !text) return null;
  return { id: digits(c.id), video: digits(c.video), name, text };
}

/** Pages where Facebook wants the streamer to sign in (again) or confirm it's them: not signed in yet. */
export const isSignInPage = (url) => {
  try {
    const u = new URL(url);
    return isHost(u.hostname, SIGN_IN_HOSTS) && /^\/(?:login|checkpoint|two_step_verification|two_factor|recover|confirmemail|auth_platform|device-based)/i.test(u.pathname);
  } catch {
    return false;
  }
};

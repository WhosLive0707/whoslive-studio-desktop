// Studio's page couldn't be opened (no answer, or the site said 404 or 5xx, say while a new version is being
// published). The app never sits on that: it keeps checking on its own and puts Studio back the moment the site
// answers. A stream keeps going the whole time (the engine streams, not the page). Pure, so it's tested without Electron.

/** How long to wait before check number `attempt` (0 first): 2 s, 4 s, 8 s, then every 15 s. */
export function retryDelay(attempt) {
  const n = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  return Math.min(15_000, 2_000 * 2 ** Math.min(n, 3));
}

/** The site answered with a page Studio can use (anything below 400; a redirect has already been followed). */
export const studioAnswered = (status) => Number.isFinite(status) && status > 0 && status < 400;

/** What the problem page is told: the address, why (0 = no answer), and whether a stream is still going. */
export function problemQuery(code, url, live) {
  return { url: String(url ?? ""), code: String(Number.isFinite(code) ? code : 0), live: live ? "1" : "0", auto: "1" };
}

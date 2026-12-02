/**
 * The browser's sign-in hand-back, <scheme>://auth?h=<handoff>&g=<grant> (whoslive.io's /auth/desktop with app=<scheme>):
 * { handoffId, grant } when the link is exactly that for this app's scheme, null otherwise.
 */
export function parseSignInReturn(link, scheme) {
  if (typeof link !== "string" || typeof scheme !== "string" || link.length > 512) return null;
  let u;
  try {
    u = new URL(link);
  } catch {
    return null;
  }
  if (u.protocol !== `${scheme}:` || u.hostname !== "auth") return null;
  const handoffId = u.searchParams.get("h") ?? "";
  const grant = u.searchParams.get("g") ?? "";
  if (!/^[A-Za-z0-9_-]{22,64}$/.test(handoffId) || !/^[A-Za-z0-9_.-]{1,200}$/.test(grant)) return null;
  return { handoffId, grant };
}

/** The hand-back link among a second launch's arguments (Windows passes it as one of them). */
export const signInLink = (argv, scheme) =>
  (argv ?? []).find((a) => typeof a === "string" && a.toLowerCase().startsWith(`${scheme}:`)) ?? null;

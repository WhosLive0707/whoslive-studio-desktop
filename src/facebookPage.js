/**
 * Reading a Facebook live's comments off its page, the way the streamer sees them there: who wrote each one and what
 * it says. Facebook's own connection (Studio's Connect Facebook) leaves out the names of people commenting on a personal
 * profile's live; the page shows them. Runs inside the app's hidden Facebook window (facebook-preload.js), never in
 * Studio. Pure DOM reading: nothing is clicked, typed or sent to Facebook.
 *
 * Facebook names each comment's element (or its parent) with base64 of "comment:{video}_{comment}", which gives the
 * comment's own id: the same number Facebook's connection gives Studio after the "_". A comment with no such id still
 * counts when Facebook labels it as one ("Comment by …"), keyed by its name and words.
 */

const ARTICLE = '[role="article"]';
const LABELLED = /^(?:comment|reply) by /i;
const DIGITS = /^\d{1,25}$/;

/** { video, comment } from an element id that is base64 of "comment:{video}_{comment}", else null. */
export function commentIdsOf(elementId, decode = globalThis.atob) {
  if (typeof elementId !== "string" || !elementId || elementId.length > 200 || !/^[A-Za-z0-9+/=_-]+$/.test(elementId)) return null;
  let s;
  try {
    s = decode(elementId.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
  const m = /^comment:(\d{1,25})_(\d{1,25})$/.exec(s);
  return m ? { video: m[1], comment: m[2] } : null;
}

/** The comment id in one of its own links (…?comment_id=… or reply_comment_id=…), else "". */
export function commentIdInLink(href) {
  if (typeof href !== "string" || href.length > 2000) return "";
  try {
    const u = new URL(href);
    const c = u.searchParams.get("reply_comment_id") || u.searchParams.get("comment_id") || "";
    return DIGITS.test(c) ? c : "";
  } catch {
    return "";
  }
}

const tidy = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

const BLOCKS = new Set(["DIV", "P", "BR", "LI"]);

/** Its words as shown, with emoji pictures by their alt text and a space between lines; buttons inside it ("See more")
 *  are left out. */
function wordsOf(node) {
  let out = "";
  for (const n of node.childNodes) {
    if (n.nodeType === 3) out += n.nodeValue;
    else if (n.nodeType === 1) {
      if (n.tagName === "IMG") out += n.getAttribute("alt") || "";
      else if (n.getAttribute("role") === "button") continue;
      else out += BLOCKS.has(n.tagName) ? ` ${wordsOf(n)} ` : wordsOf(n);
    }
  }
  return out;
}

function idsOf(article) {
  const own = commentIdsOf(article.id) || commentIdsOf(article.parentElement?.id);
  if (own) return own;
  for (const a of article.querySelectorAll('a[href*="comment_id="]')) {
    const comment = commentIdInLink(a.href);
    if (comment) return { video: "", comment };
  }
  return null;
}

/** The part of the article that is this comment (its name and words), not the replies under it. */
const headOf = (article) => article.children[1]?.children[0] ?? article;

function nameOf(article) {
  const head = headOf(article);
  const span = head.querySelector('span[dir="auto"]');
  let name = span ? tidy(wordsOf(span)) : "";
  if (!name) {
    const link = head.querySelector('a[role="link"]') ?? article.querySelector('a[role="link"]');
    name = link ? tidy(link.textContent) : "";
  }
  return name;
}

function messageOf(article, name) {
  const head = headOf(article);
  const spans = [...head.querySelectorAll('span[dir="auto"]')];
  let text = spans.length > 1 ? tidy(wordsOf(spans[spans.length - 1])) : "";
  if (!text || text === name) {
    // The words' own blocks (one per paragraph), innermost only.
    const blocks = [...head.querySelectorAll('div[dir="auto"]')].filter((d) => !d.querySelector('div[dir="auto"]'));
    text = tidy(blocks.map(wordsOf).join(" "));
  }
  // The name has its own element, so words that start with it are the comment's own ("Eve says hi").
  return text === name ? "" : text;
}

/**
 * Comments on the page not reported yet: [{ id, video, name, text }] (id and video are "" when Facebook gave none).
 * `sent` remembers what was reported (kept to the newest few thousand). A comment Facebook hasn't filled in yet is left
 * for the next read.
 */
export function readComments(doc, sent, max = 50) {
  const out = [];
  for (const article of doc.querySelectorAll(ARTICLE)) {
    const ids = idsOf(article);
    if (!ids && !LABELLED.test(article.getAttribute("aria-label") || "")) continue;
    const name = nameOf(article);
    const text = name ? messageOf(article, name) : "";
    if (!name || !text) continue;
    const key = ids ? `c:${ids.comment}` : `t:${name}\n${text}`;
    if (sent.has(key)) continue;
    sent.add(key);
    out.push({ id: ids?.comment ?? "", video: ids?.video ?? "", name: name.slice(0, 80), text: text.slice(0, 600) });
    if (out.length >= max) break;
  }
  if (sent.size > 5000) {
    const keep = [...sent].slice(-2000);
    sent.clear();
    for (const k of keep) sent.add(k);
  }
  return out;
}

/** How many comment elements the page has now: the reader's heartbeat (a count only, never what they say). */
export const commentCount = (doc) => doc.querySelectorAll(ARTICLE).length;

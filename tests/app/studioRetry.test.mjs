// Studio's page couldn't open (404, 5xx, no answer): the app never sits on the problem page. It keeps checking on its
// own and puts Studio back once the site answers, and says when a stream is still going.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { problemQuery, retryDelay, studioAnswered } from "../../src/studioRetry.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(path.resolve(here, "../..", p), "utf8");

test("checks again after 2 s, 4 s, 8 s, then every 15 s", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 10, 1000].map(retryDelay), [2000, 4000, 8000, 15000, 15000, 15000, 15000]);
  assert.equal(retryDelay(-1), 2000);
  assert.equal(retryDelay(Number.NaN), 2000);
  assert.equal(retryDelay(undefined), 2000);
});

test("only a page Studio can use counts as back", () => {
  assert.equal(studioAnswered(200), true);
  assert.equal(studioAnswered(304), true);
  for (const s of [404, 403, 500, 502, 503, 0, -1, Number.NaN, undefined]) assert.equal(studioAnswered(s), false, String(s));
});

test("the problem page is told the address, why, whether a stream is still going, and that it retries", () => {
  assert.deepEqual(problemQuery(404, "https://beta.whoslive.io/studio", true), { url: "https://beta.whoslive.io/studio", code: "404", live: "1", auto: "1" });
  assert.deepEqual(problemQuery(0, "https://whoslive.io/studio", false), { url: "https://whoslive.io/studio", code: "0", live: "0", auto: "1" });
  assert.equal(problemQuery(Number.NaN, null, false).code, "0");
});

/** The body of the function or handler that starts at `needle`. */
function block(source, needle) {
  const at = source.indexOf(needle);
  assert.ok(at >= 0, `missing ${needle}`);
  let depth = 0;
  for (let i = source.indexOf("{", at); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(at, i + 1);
  }
  throw new Error(`unclosed ${needle}`);
}

test("the app logs the problem, keeps checking, and opens Studio once it answers", () => {
  const main = read("src/main.js");
  const show = block(main, "function showProblem(");
  assert.match(show, /appLog\("studio-unavailable", \{ code, live, attempt: studioRetry\.attempt \}\)/);
  assert.match(show, /problemQuery\(code, url, live\)/);
  assert.match(show, /retryStudioLater\(\)/);
  const retry = block(main, "async function retryStudio(");
  assert.match(retry, /if \(!onProblemPage\(\)\) return;/, "Try again or another address already took over");
  assert.match(retry, /net\.fetch\(/);
  assert.match(retry, /AbortSignal\.timeout\(10_000\)/);
  assert.match(retry, /if \(!studioAnswered\(status\)\) return retryStudioLater\(\);/);
  assert.match(retry, /appLog\("studio-back"/);
  assert.match(retry, /win\.loadURL\(url\)/);
  const nav = block(main, 'wc.on("did-navigate"');
  assert.match(nav, /if \(status >= 400\) showProblem\(status, studioUrl\(\)\);/);
  assert.match(nav, /else studioOpened\(\);/, "a good page stops the checks and resets the wait");
  assert.match(block(main, "function studioOpened("), /studioRetry\.attempt = 0/);
});

test("the problem page says it retries, and that a stream is still live", () => {
  const html = read("src/pages/offline.html");
  assert.match(html, /<p id="live" class="live" hidden>Your stream is still live\.<\/p>/);
  assert.match(html, /<p id="auto" hidden>Trying again on its own\. Studio comes back as soon as it answers\.<\/p>/);
  const js = read("src/pages/offline.js");
  assert.match(js, /if \(q\.get\("auto"\) === "1"\) document\.getElementById\("auto"\)\.hidden = false;/);
  assert.match(js, /if \(q\.get\("live"\) === "1"\) document\.getElementById\("live"\)\.hidden = false;/);
});

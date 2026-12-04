// Closing or quitting while a stream is live has to ask first. Keep streaming is the default, and Escape stays on it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closeConfirmed, closeDecision, LIVE_CLOSE_DIALOG } from "../../src/closeGuard.js";

const mainPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/main.js");

test("ask only while live, until the streamer confirms or an update is restarting", () => {
  assert.equal(closeDecision({ live: false, confirmed: false, restarting: false }), "allow");
  assert.equal(closeDecision({ live: true, confirmed: false, restarting: false }), "ask");
  assert.equal(closeDecision({ live: true, confirmed: true, restarting: false }), "allow");
  assert.equal(closeDecision({ live: true, confirmed: false, restarting: true }), "allow");
  assert.equal(closeDecision({ live: true, confirmed: true, restarting: true }), "allow");
  assert.equal(closeDecision({ live: false, confirmed: false, restarting: true }), "allow");
});

test("Keep streaming is the default and what Escape does", () => {
  assert.equal(LIVE_CLOSE_DIALOG.type, "warning");
  assert.deepEqual(LIVE_CLOSE_DIALOG.buttons, ["Keep streaming", "End stream and close"]);
  assert.equal(LIVE_CLOSE_DIALOG.defaultId, 0);
  assert.equal(LIVE_CLOSE_DIALOG.cancelId, 0);
  assert.equal(LIVE_CLOSE_DIALOG.noLink, true);
  assert.equal(LIVE_CLOSE_DIALOG.title, "WhosLive Studio");
  assert.equal(LIVE_CLOSE_DIALOG.message, "You're live");
  assert.equal(LIVE_CLOSE_DIALOG.detail, "Closing Studio ends your stream on every platform.");
  assert.equal(LIVE_CLOSE_DIALOG.buttons[LIVE_CLOSE_DIALOG.defaultId], "Keep streaming");
  assert.equal(LIVE_CLOSE_DIALOG.buttons[LIVE_CLOSE_DIALOG.cancelId], "Keep streaming");
  assert.equal(closeConfirmed(0), false);
  assert.equal(closeConfirmed(1), true);
  assert.equal(closeConfirmed(undefined), false);
});

/** The body of the handler registered with `needle`, braces and strings respected. */
function handlerBody(source, needle) {
  const at = source.indexOf(needle);
  assert.ok(at >= 0, `missing ${needle}`);
  const open = source.indexOf("{", at);
  let depth = 0;
  let quote = null;
  let escape = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    const n = source[i + 1];
    if (lineComment) {
      if (c === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (c === "*" && n === "/") {
        blockComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (escape) {
        escape = false;
        continue;
      }
      if (c === "\\") {
        escape = true;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "/" && n === "/") {
      lineComment = true;
      i++;
      continue;
    }
    if (c === "/" && n === "*") {
      blockComment = true;
      i++;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`unclosed handler for ${needle}`);
}

test("the window close handler asks while the engine is streaming and does not close until confirmed", () => {
  const source = readFileSync(mainPath, "utf8");
  const body = handlerBody(source, 'win.on("close"');
  assert.match(body, /closeDecision\(\{\s*live:\s*!!engine\?\.streaming,\s*confirmed:\s*closeOk,\s*restarting:\s*!!updates\?\.restarting\s*\}\)\s*===\s*"ask"/);
  assert.match(body, /e\.preventDefault\(\)/);
  assert.match(body, /engine\?\.streaming/);
  assert.match(body, /if \(asking/);
  assert.match(body, /LIVE_CLOSE_DIALOG/);
  assert.match(body, /closeOk = true/);
  assert.match(body, /win\.close\(\)/);
  assert.match(body, /isMinimized\(\)/);
  const session = handlerBody(source, 'win.on("session-end"');
  assert.equal(session.includes("preventDefault"), false);
  assert.match(session, /sessionEnding = true/);
});

test("quit while live asks the same way, and shutdown is not that path", () => {
  const source = readFileSync(mainPath, "utf8");
  const body = handlerBody(source, 'app.on("before-quit"');
  assert.match(body, /closeDecision\(\{\s*live:\s*!!engine\?\.streaming,\s*confirmed:\s*closeOk,\s*restarting:\s*!!updates\?\.restarting\s*\}\)\s*===\s*"ask"/);
  assert.match(body, /e\.preventDefault\(\)/);
  assert.match(body, /engine\?\.streaming/);
  assert.match(body, /if \(asking\) return/);
  assert.match(body, /LIVE_CLOSE_DIALOG/);
  assert.match(body, /closeOk = true/);
  assert.match(body, /app\.quit\(\)/);
  assert.match(body, /!sessionEnding && closeDecision/);
  assert.equal(source.includes('app.on("session-end"'), false);
});

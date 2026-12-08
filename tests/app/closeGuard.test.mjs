// Closing or quitting while a stream is live has to ask first. Keep streaming is the default, and Escape stays on it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closeConfirmed, closeDecision, LIVE_CLOSE_DIALOG, OUTPUT_CLOSE_DIALOG, outputCloseDecision } from "../../src/closeGuard.js";

const mainPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/main.js");
const outputPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/outputWindow.js");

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

// The TikTok output window: TikTok LIVE Studio captures it, so closing it freezes TikTok. Its X asks; the app doesn't.
test("the TikTok window's X asks until confirmed; the app closing it never asks", () => {
  assert.equal(outputCloseDecision({ confirmed: false, byApp: false }), "ask");
  assert.equal(outputCloseDecision({ confirmed: true, byApp: false }), "allow");
  assert.equal(outputCloseDecision({ confirmed: false, byApp: true }), "allow");
  assert.equal(outputCloseDecision({ confirmed: true, byApp: true }), "allow");
  assert.equal(OUTPUT_CLOSE_DIALOG.type, "warning");
  assert.deepEqual(OUTPUT_CLOSE_DIALOG.buttons, ["Keep it open", "Close anyway"]);
  assert.equal(OUTPUT_CLOSE_DIALOG.buttons[OUTPUT_CLOSE_DIALOG.defaultId], "Keep it open");
  assert.equal(OUTPUT_CLOSE_DIALOG.buttons[OUTPUT_CLOSE_DIALOG.cancelId], "Keep it open", "Escape keeps it open");
  assert.equal(OUTPUT_CLOSE_DIALOG.noLink, true);
  assert.equal(OUTPUT_CLOSE_DIALOG.title, "WhosLive Output (TikTok)");
  assert.equal(OUTPUT_CLOSE_DIALOG.message, "This freezes your TikTok stream");
  assert.equal(OUTPUT_CLOSE_DIALOG.buttons[1], "Close anyway");
  assert.equal(closeConfirmed(1), true, "the second button closes");
  assert.equal(closeConfirmed(0), false);
});

test("the TikTok window has no minimize button, comes back if minimized, and its X asks first", () => {
  const source = readFileSync(outputPath, "utf8");
  assert.match(source, /minimizable:\s*false/);
  assert.match(source, /w\.on\("minimize", \(\) => setImmediate\(\(\) => unminimize\(w\)\)\);/);
  const close = handlerBody(source, 'w.on("close"');
  assert.match(close, /outputCloseDecision\(\{\s*confirmed,\s*byApp:\s*this\.appCloses\.has\(w\)\s*\}\)\s*===\s*"allow"\)\s*return/);
  assert.match(close, /e\.preventDefault\(\)/);
  assert.match(close, /if \(asking\) return/);
  assert.match(close, /dialog\s*\.showMessageBox\(w, OUTPUT_CLOSE_DIALOG\)/);
  assert.match(close, /closeConfirmed\(response\)/);
  assert.match(close, /confirmed = true/);
  assert.match(close, /w\.close\(\)/);
  // Shutdown and logoff never wait on the question; Studio closing it (close()) doesn't ask either.
  assert.match(source, /w\.on\("session-end", \(\) => this\.appCloses\.add\(w\)\)/);
  const appClose = handlerBody(source, "  close() {");
  assert.ok(appClose.indexOf("this.appCloses.add(this.win)") >= 0 && appClose.indexOf("this.appCloses.add(this.win)") < appClose.indexOf("this.win.close()"), "marked before it closes");
  assert.match(handlerBody(source, "  letClose() {"), /this\.appCloses\.add\(this\.win\)/);
});

test("quitting for real lets the TikTok window close without asking; asking to quit while live doesn't", () => {
  const body = handlerBody(readFileSync(mainPath, "utf8"), 'app.on("before-quit"');
  const asked = body.indexOf("LIVE_CLOSE_DIALOG");
  const let_ = body.indexOf("output.letClose()");
  assert.ok(asked >= 0 && let_ > asked, "after the live question's branch, which returns");
  assert.ok(let_ < body.indexOf("engineDown = true"), "before the engine stops");
});

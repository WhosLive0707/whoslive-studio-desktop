// The Studio window on Windows loses its title bar, caption buttons, drag, and resize when Electron is asked for a
// transparent BrowserWindow (it treats that as frameless). These options are the framed window prod ships.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const mainPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/main.js");

const CONTROLS = ["resizable", "minimizable", "maximizable", "closable"];

/** Why these options would not be a normal framed window. Empty means they are. */
export function frameProblems(opts) {
  const problems = [];
  if (opts.transparent === true) problems.push("transparent");
  if (opts.frame === false) problems.push("frameless");
  // "default" is Electron's normal title bar. Anything else (hidden, hiddenInset, customButtonsOnHover) removes it.
  if (opts.titleBarStyle !== undefined && opts.titleBarStyle !== "default") problems.push("hidden-title-bar");
  for (const key of CONTROLS) {
    if (opts[key] === false) problems.push(`${key} off`);
  }
  for (const key of ["transparent", "frame", ...CONTROLS]) {
    if (opts[key] !== undefined && typeof opts[key] !== "boolean") problems.push(`${key} is not a boolean`);
  }
  if (opts.titleBarStyle !== undefined && typeof opts.titleBarStyle !== "string") problems.push("titleBarStyle is not a string");
  return problems;
}

function extractObjectLiteral(source, openBrace) {
  let depth = 0;
  let quote = null;
  let escape = false;
  let lineComment = false;
  let blockComment = false;
  let templateExpr = 0;
  for (let i = openBrace; i < source.length; i++) {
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
    if (quote === "`" && templateExpr > 0) {
      if (c === "{") templateExpr++;
      else if (c === "}") templateExpr--;
      else if (c === "\\") i++;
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
      if (quote === "`" && c === "$" && n === "{") {
        templateExpr = 1;
        i++;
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
      if (depth === 0) return source.slice(openBrace, i + 1);
    }
  }
  throw new Error("The main window options object is not closed");
}

/** The object passed to the Studio window's BrowserWindow, evaluated as it is on `platform`. */
export function mainWindowOptions(source, platform) {
  const fnAt = source.search(/function createWindow\s*\(/);
  assert.ok(fnAt >= 0, "createWindow() is missing from src/main.js");
  const nextFn = source.indexOf("\nfunction ", fnAt + 1);
  const body = source.slice(fnAt, nextFn === -1 ? source.length : nextFn);
  const callAt = body.search(/win\s*=\s*new BrowserWindow\s*\(/);
  assert.ok(callAt >= 0, "createWindow() does not construct the main window with new BrowserWindow()");
  const paren = body.indexOf("(", callAt);
  let i = paren + 1;
  while (/\s/.test(body[i])) i++;
  let literal;
  if (body[i] === "{") {
    literal = extractObjectLiteral(body, i);
  } else {
    const name = /^[A-Za-z_$][\w$]*/.exec(body.slice(i));
    assert.ok(name, "the main window options are not an object literal");
    const decl = source.search(new RegExp(`(?:const|let|var)\\s+${name[0]}\\s*=\\s*\\{`));
    assert.ok(decl >= 0, `cannot find the object ${name[0]} passed to the main window`);
    literal = extractObjectLiteral(source, source.indexOf("{", decl));
  }
  const env = {
    b: { x: 0, y: 0, width: 1600, height: 950 },
    ICON: "icon.png",
    DIST: "/dist",
    path,
    process: { platform },
    settings: { bounds: { x: 0, y: 0, width: 1600, height: 950 }, maximized: false },
  };
  const sandbox = new Proxy(env, {
    has(target, prop) {
      if (prop in target) return true;
      if (typeof prop === "string" && prop in globalThis) return false;
      return true;
    },
    get(target, prop) {
      if (prop === Symbol.unscopables) return undefined;
      if (prop in target) return target[prop];
      if (typeof prop === "string" && prop in globalThis) return globalThis[prop];
      return undefined;
    },
  });
  return new Function("sandbox", `with (sandbox) { return (${literal}); }`)(sandbox);
}

function assertFramed(opts, where) {
  const problems = frameProblems(opts);
  assert.deepEqual(problems, [], `${where}: ${problems.join(", ")}`);
}

test("the Studio main window stays framed, resizable, and closable", () => {
  const source = readFileSync(mainPath, "utf8");
  for (const platform of ["win32", "darwin", "linux"]) {
    const opts = mainWindowOptions(source, platform);
    assertFramed(opts, platform);
    assert.equal(opts.backgroundColor, "#070b12", `${platform}: the window stays opaque`);
  }
});

test("a transparent, frameless, or hidden-title window fails this guard", () => {
  const source = readFileSync(mainPath, "utf8");
  const inject = (prop) => source.replace(/win\s*=\s*new BrowserWindow\s*\(\s*\{/, (m) => `${m} ${prop},`);
  const cases = [
    ["transparent: true", "transparent"],
    ["frame: false", "frameless"],
    ['titleBarStyle: "hidden"', "hidden-title-bar"],
    ['titleBarStyle: "hiddenInset"', "hidden-title-bar"],
    ['titleBarStyle: "customButtonsOnHover"', "hidden-title-bar"],
    ["resizable: false", "resizable off"],
    ["minimizable: false", "minimizable off"],
    ["maximizable: false", "maximizable off"],
    ["closable: false", "closable off"],
  ];
  for (const [prop, problem] of cases) {
    const opts = mainWindowOptions(inject(prop), "win32");
    assert.ok(frameProblems(opts).includes(problem), `${prop} should be rejected, got ${frameProblems(opts).join(", ") || "nothing"}`);
  }
});

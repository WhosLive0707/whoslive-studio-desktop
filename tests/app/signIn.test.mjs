import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSignInReturn, signInLink } from "../../src/signIn.js";

const H = "AbCdEfGhIjKlMnOpQrStUv";
const G = "3f6c1c2e-1b7a-4e0e-9a51-2d0b8f7c9e11.Zm9vYmFyYmF6cXV4cXV1eHh4eHh4eHh4eHh4eHh4eHh4eA";

test("the hand-back for this app's scheme gives the handoff and grant", () => {
  assert.deepEqual(parseSignInReturn(`whoslive-studio-beta://auth?h=${H}&g=${encodeURIComponent(G)}`, "whoslive-studio-beta"), {
    handoffId: H,
    grant: G,
  });
});

test("another scheme, another path, or malformed values give nothing", () => {
  const ok = `whoslive-studio://auth?h=${H}&g=${G}`;
  assert.equal(parseSignInReturn(ok, "whoslive-studio-beta"), null);
  assert.equal(parseSignInReturn(`whoslive-studio://other?h=${H}&g=${G}`, "whoslive-studio"), null);
  assert.equal(parseSignInReturn(`whoslive-studio://auth?h=short&g=${G}`, "whoslive-studio"), null);
  assert.equal(parseSignInReturn(`whoslive-studio://auth?h=${H}&g=<script>`, "whoslive-studio"), null);
  assert.equal(parseSignInReturn(`whoslive-studio://auth?h=${H}`, "whoslive-studio"), null);
  assert.equal(parseSignInReturn(`https://whoslive.io/auth?h=${H}&g=${G}`, "whoslive-studio"), null);
  assert.equal(parseSignInReturn(`whoslive-studio://auth?h=${H}&g=${"a".repeat(600)}`, "whoslive-studio"), null);
  assert.equal(parseSignInReturn(null, "whoslive-studio"), null);
});

test("the link is found among a second launch's arguments", () => {
  const link = `whoslive-studio://auth?h=${H}&g=${G}`;
  assert.equal(signInLink(["C:\\app\\WhosLive Studio.exe", "--allow-file-access-from-files", link], "whoslive-studio"), link);
  assert.equal(signInLink(["C:\\app\\WhosLive Studio.exe"], "whoslive-studio"), null);
});

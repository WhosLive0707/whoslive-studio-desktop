import { test } from "node:test";
import assert from "node:assert/strict";
import { amfDecodeAll, amfEncode } from "../../src/engine/amf0.js";

test("a connect command round-trips: name, transaction, object", () => {
  const b = amfEncode("connect", 1, { app: "live", type: "nonprivate", flashVer: "FMLE/3.0 (compatible; FMSc/1.0)", tcUrl: "rtmp://127.0.0.1:5000/live" });
  assert.deepEqual(amfDecodeAll(b), ["connect", 1, { app: "live", type: "nonprivate", flashVer: "FMLE/3.0 (compatible; FMSc/1.0)", tcUrl: "rtmp://127.0.0.1:5000/live" }]);
});

test("null, undefined, booleans and nested objects", () => {
  assert.deepEqual(amfDecodeAll(amfEncode("_result", 4, null, 1, undefined, true, { a: { b: false } })), ["_result", 4, null, 1, undefined, true, { a: { b: false } }]);
});

test("onMetaData's ECMA array and a strict array are read", () => {
  // "@setDataFrame", "onMetaData", ECMA array { width: 1920, height: 1080 }
  const ecma = Buffer.concat([
    Buffer.from([0x08, 0, 0, 0, 2]),
    Buffer.from([0, 5]), Buffer.from("width"), amfEncode(1920),
    Buffer.from([0, 6]), Buffer.from("height"), amfEncode(1080),
    Buffer.from([0, 0, 9]),
  ]);
  const strict = Buffer.concat([Buffer.from([0x0a, 0, 0, 0, 2]), amfEncode(1, "two")]);
  assert.deepEqual(amfDecodeAll(Buffer.concat([amfEncode("@setDataFrame", "onMetaData"), ecma, strict])), ["@setDataFrame", "onMetaData", { width: 1920, height: 1080 }, [1, "two"]]);
});

test("broken or hostile values are refused, never read past the message", () => {
  assert.throws(() => amfDecodeAll(Buffer.from([0x02, 0, 10, 0x41])), /runs past/);
  assert.throws(() => amfDecodeAll(Buffer.from([0x00, 1, 2])), /runs past/);
  assert.throws(() => amfDecodeAll(Buffer.from([0x11])), /isn't supported/);
  assert.throws(() => amfDecodeAll(Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff])), /too long/);
  // 40 objects deep.
  const deep = Buffer.concat([...Array(40)].flatMap(() => [Buffer.from([0x03, 0, 1]), Buffer.from("x")]));
  assert.throws(() => amfDecodeAll(deep), /too deep|runs past/);
  // A key named __proto__ never changes an object's prototype.
  const proto = Buffer.concat([Buffer.from([0x03, 0, 9]), Buffer.from("__proto__"), amfEncode({ polluted: true }), Buffer.from([0, 0, 9])]);
  const [obj] = amfDecodeAll(proto);
  assert.equal(Object.getPrototypeOf(obj), Object.prototype);
  assert.equal(obj.polluted, undefined);
});

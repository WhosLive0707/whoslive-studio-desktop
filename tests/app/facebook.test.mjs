// Facebook viewer names: what the app's Facebook reader opens, what counts as Facebook asking to sign in, the comments
// it passes on, and the comment ids it reads off the page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanComment, cleanFacebookUrl, isSignInPage, videoIdOf } from "../../src/facebookRules.js";
import { commentIdInLink, commentIdsOf } from "../../src/facebookPage.js";

test("a live's facebook.com video address is accepted, nothing else", () => {
  assert.equal(cleanFacebookUrl("https://www.facebook.com/100001234567890/videos/987654321012345/"), "https://www.facebook.com/100001234567890/videos/987654321012345/");
  assert.equal(cleanFacebookUrl("https://www.facebook.com/whoslive/videos/my-live/987654321012345"), "https://www.facebook.com/whoslive/videos/my-live/987654321012345");
  assert.equal(cleanFacebookUrl("https://www.facebook.com/watch/live/?v=987654321012345#x"), "https://www.facebook.com/watch/live/?v=987654321012345");
  assert.equal(cleanFacebookUrl("https://m.facebook.com/watch/?v=987654321012345"), "https://m.facebook.com/watch/?v=987654321012345");
  assert.equal(cleanFacebookUrl("http://www.facebook.com/x/videos/987654321012345/"), null);
  assert.equal(cleanFacebookUrl("https://www.facebook.com.evil.example/x/videos/987654321012345/"), null);
  assert.equal(cleanFacebookUrl("https://evilfacebook.com/x/videos/987654321012345/"), null);
  assert.equal(cleanFacebookUrl("https://user:pw@www.facebook.com/x/videos/987654321012345/"), null);
  assert.equal(cleanFacebookUrl("https://www.facebook.com:8443/x/videos/987654321012345/"), null);
  assert.equal(cleanFacebookUrl("https://www.facebook.com/settings"), null);
  assert.equal(cleanFacebookUrl("https://www.facebook.com/watch/?v=abc"), null);
  assert.equal(cleanFacebookUrl("javascript:alert(1)"), null);
  assert.equal(cleanFacebookUrl(`https://www.facebook.com/x/videos/${"1".repeat(700)}/`), null);
  assert.equal(cleanFacebookUrl(null), null);
});

test("the video's id comes from its address", () => {
  assert.equal(videoIdOf("https://www.facebook.com/100001234567890/videos/987654321012345/"), "987654321012345");
  assert.equal(videoIdOf("https://www.facebook.com/watch/live/?v=42"), "42");
  assert.equal(videoIdOf("https://www.facebook.com/video.php?v=42"), "42");
  assert.equal(videoIdOf("https://www.facebook.com/profile.php?v=42"), "");
  assert.equal(videoIdOf("not a link"), "");
});

test("Facebook's sign-in and confirm-it's-you pages mean not signed in", () => {
  assert.equal(isSignInPage("https://www.facebook.com/login/?next=https%3A%2F%2Fwww.facebook.com%2F"), true);
  assert.equal(isSignInPage("https://www.facebook.com/checkpoint/1501092823525282/"), true);
  assert.equal(isSignInPage("https://www.facebook.com/two_step_verification/two_factor/"), true);
  assert.equal(isSignInPage("https://www.facebook.com/"), false);
  assert.equal(isSignInPage("https://www.facebook.com/100001234567890/videos/987654321012345/"), false);
  assert.equal(isSignInPage("https://example.com/login"), false);
});

test("comments pass on checked: name and words required, ids digits only, sizes capped", () => {
  assert.deepEqual(cleanComment({ id: "123", video: "987", name: "  Ana  Lopez ", text: "hello\n there" }), { id: "123", video: "987", name: "Ana Lopez", text: "hello there" });
  assert.deepEqual(cleanComment({ id: "12a", video: 9, name: "Ana", text: "hi" }), { id: "", video: "", name: "Ana", text: "hi" });
  assert.equal(cleanComment({ name: "Ana", text: "  " }), null);
  assert.equal(cleanComment({ name: "", text: "hi" }), null);
  assert.equal(cleanComment(null), null);
  const long = cleanComment({ name: "n".repeat(200), text: "t".repeat(2000) });
  assert.equal(long.name.length, 80);
  assert.equal(long.text.length, 600);
  assert.equal("avatar" in cleanComment({ name: "Ana", text: "hi", avatar: "https://x.fbcdn.net/a.jpg" }), false);
});

test("a comment's ids come from Facebook's element id (base64 of comment:{video}_{comment})", () => {
  const id = Buffer.from("comment:987654321012345_1122334455667788").toString("base64");
  assert.deepEqual(commentIdsOf(id), { video: "987654321012345", comment: "1122334455667788" });
  assert.deepEqual(commentIdsOf(id.replace(/\+/g, "-").replace(/\//g, "_")), { video: "987654321012345", comment: "1122334455667788" });
  assert.equal(commentIdsOf(Buffer.from("feedback:987_1").toString("base64")), null);
  assert.equal(commentIdsOf("client:12345"), null);
  assert.equal(commentIdsOf("mount_0_0_Ab"), null);
  assert.equal(commentIdsOf(""), null);
  assert.equal(commentIdsOf(undefined), null);
});

test("or from the comment's own link", () => {
  assert.equal(commentIdInLink("https://www.facebook.com/x/videos/987/?comment_id=1122"), "1122");
  assert.equal(commentIdInLink("https://www.facebook.com/x/videos/987/?comment_id=1122&reply_comment_id=3344"), "3344");
  assert.equal(commentIdInLink("https://www.facebook.com/x/videos/987/?comment_id=abc"), "");
  assert.equal(commentIdInLink("nope"), "");
});

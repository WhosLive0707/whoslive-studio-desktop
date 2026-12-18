// The app's hidden Facebook window (src/facebook.js): reads the live's comments off its page every second and hands new
// ones to the app, with a count every few seconds so the app knows the page is still there. Facebook's own scripts never
// see this (contextIsolation) and nothing here clicks, types or posts on Facebook.
import { ipcRenderer } from "electron";
import { commentCount, readComments } from "./facebookPage.js";

const READ_MS = 1000;
const BEAT_MS = 5000;
const sent = new Set();

setInterval(() => {
  try {
    const items = readComments(document, sent);
    if (items.length) ipcRenderer.send("fb:reader", { type: "comments", items });
  } catch {
    /* the page is between loads: the next read tries again */
  }
}, READ_MS);

setInterval(() => {
  let articles = 0;
  try {
    articles = commentCount(document);
  } catch {
    /* counted as none */
  }
  ipcRenderer.send("fb:reader", { type: "beat", articles });
}, BEAT_MS);

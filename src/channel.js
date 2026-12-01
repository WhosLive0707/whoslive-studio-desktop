// Which build this is (channels.json), set by build.mjs from WL_CHANNEL: a main build opens prod, a develop build dev.
/* global __CHANNEL__ */
export const CHANNEL = __CHANNEL__;
/** The official app (main builds): no DevTools or debugger. Beta keeps them for diagnosing problems on a creator's PC. */
export const OFFICIAL = CHANNEL.appId === "io.whoslive.studio";

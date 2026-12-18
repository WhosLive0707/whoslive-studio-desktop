# whoslive-studio-desktop
WhosLive Studio for Windows installer downloads
Windows installer for WhosLive Studio. Download WhosLive-Studio-Setup.exe below, run it, and Studio installs and opens.

New: the app updates itself. It checks for new versions and downloads them in the background. A notice in the title bar shows the download (`Downloading update vX.Y.Z… NN%`) and, when it is ready, Restart now or Later. Later still installs the update the next time you quit. Restart stays disabled while a stream is live. Help > Check for updates… checks now.

Until the app is code-signed, Windows may show "Windows protected your PC". Click More info, then Run anyway.

## Two apps, one per branch

| Branch | App | Opens | Download |
|---|---|---|---|
| `main` | WhosLive Studio | whoslive.io/studio | [WhosLive-Studio-Setup.exe](https://github.com/WhosLive0707/whoslive-studio-desktop/releases/latest/download/WhosLive-Studio-Setup.exe) |
| `develop` | WhosLive Studio Beta (not the official app) | beta.whoslive.io/studio | [WhosLive-Studio-Beta-Setup.exe](https://github.com/WhosLive0707/whoslive-studio-desktop/releases/download/dev/WhosLive-Studio-Beta-Setup.exe) |

The two install side by side. The app is a shell around the web Studio, so a Studio deploy reaches it without a new installer; only changes under `src/` need one.

## Remembered screen shares

A browser asks which screen to share every time Studio opens. The app remembers each Studio screen share's pick (the
screen or window, its name, and whether system sound came along) in its settings and shares the same one again by
itself the next time Studio opens: no chooser. A window that was closed, or a name that now matches several windows,
isn't guessed: Studio shows that share's "Share again" instead. `src/captureMemory.js`; the bridge is `capture.next`
and `capture.restore` in `src/preload.js`.

## Talk key

Studio registers the agent's talk key with the app (`shortcuts.register` in `src/preload.js`) so it works while a game
has focus. A key another app already holds isn't taken from it, and a page's keys are let go when it reloads or closes.

## Facebook viewer names

Facebook's own connection (Studio's Connect Facebook) leaves out who is commenting on a personal profile's live, so
Studio showed "Facebook user". The app can read the names off the live's page instead, the way the streamer sees them:

- Once: Studio's Connections has the streamer sign in to Facebook in a window of the app (`facebook.signIn()`). It's
  Facebook's own sign-in page; the app never sees the password and keeps the sign-in in its own storage
  (`persist:facebook`), apart from Studio's pages and browser sources. `facebook.signOut()` removes it.
- While live: Studio passes the live's facebook.com address to `facebook.watch(url)`. The app opens it in a hidden,
  muted window of that sign-in and reads each comment's name and words every second (`src/facebookPage.js`). Studio
  gets them as `comments` events and a `state` event every 5 s (`reading`, with a count only). Facebook's pages stay on
  facebook.com, get no camera, microphone or other access, and nothing is clicked, typed or posted on Facebook.
- The reading stops at `facebook.stop()`, or when Studio's page reloads or closes. Facebook signing the app out shows up
  as the `signed-out` state.

Facebook's terms allow reading its pages by automated means only with its permission, and Facebook can change its
pages at any time; when it does, names fall back to what Facebook's connection gives until `src/facebookPage.js` is
updated. `src/facebook.js` (windows), `src/facebookRules.js` (what it accepts), `src/facebook-preload.js` (the reader).

## Building

```
npm ci
npm start                          # dev app against beta, on this computer
WL_CHANNEL=prod npm start          # prod app
WL_CHANNEL=prod npm run dist       # Windows installer into release/
```

## Releasing

`.github/workflows/release.yml` builds on Windows on every push to `main` or `develop`.

- `main`: every push publishes a new release as GitHub's latest, which is the download link and the update feed of every installed copy. It is `v<version>` from `package.json`, or one patch past the newest release when that version is taken, so no bump is needed to ship; bump `version` to start a new minor or major.
- `develop`: builds `<version>-dev.<run>` and replaces the files on the `dev` pre-release, which is the dev app's download link and update feed.

Prod keeps the appId `io.whoslive.studio` that 0.1.1 shipped with: change it and updates install a second copy instead of replacing the first.

Every release attaches `engine-sources-<version>.tar.gz` and ships `LICENSE.txt`, `AGREEMENT.txt` and `LICENSES/`
next to the app. The build fails when they are missing or describe a different engine: see "License" in
`docs/native-engine.md`.

## License

GPL-3.0-or-later (`LICENSE`); the bundled third-party components keep their own licenses (`LICENSES/`). The WhosLive
name and logo are trademarks of WhosLive, Inc. and are not licensed under the GPL. Keep this app thin: product logic
belongs in Studio on whoslive.io, because everything here ships under the GPL.

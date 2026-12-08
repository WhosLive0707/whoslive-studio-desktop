// The page the engine shows for Studio's overlays (overlayFeed.js serves it on this PC). Kept as plain HTML and script
// with no build step: it only starts Studio's own compositor (and its 3D avatar and effects) and passes them what Studio
// sends.
export const OVERLAY_HTML = String.raw`<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex">
<title>WhosLive Studio overlay</title>
<style>
html,body{margin:0;padding:0;background:transparent;overflow:hidden}
canvas{position:fixed;left:0;top:0;width:100vw;height:100vh}
</style>
</head>
<body>
<canvas id="c"></canvas>
<script>
// Studio's overlays on the app's OBS engine stream. The engine shows this page as a see-through browser source (like a
// StreamElements overlay in OBS). It runs Studio's own compositor script (passed on by the app from Studio's site) and
// draws one plane of Studio's layers from what Studio sends the app: widgets and pictures from Studio's messages,
// videos and phone cameras over a connection to Studio on this PC, and the 3D avatar and effects by running Studio's
// own scripts for them here. Everything comes from the app on this PC.
(function () {
  var q = new URLSearchParams(location.search);
  var num = function (k, d, lo, hi) { var n = Math.round(Number(q.get(k))); return isFinite(n) && n >= lo && n <= hi ? n : d; };
  var W = num("w", 1920, 16, 7680), H = num("h", 1080, 16, 4320), FPS = num("fps", 30, 1, 60);
  // cap: the stream's fps, written by the app. Drawing faster than the stream never shows up on the platforms.
  var CAP = num("cap", FPS, 1, 60), RATE = Math.min(FPS, CAP);
  var key = q.get("key") || "", plane = String(num("plane", 0, 0, 64)), worker = q.get("worker") || "";
  // The vertical picture's planes take Studio's vertical scene.
  var vertical = q.get("canvas") === "v";
  var page = (vertical ? "v" : "m") + plane;
  var SCRIPT = /^\/assets\/[\w.-]+\.js$/;
  // Studio's compositor script, as the app passes it on from Studio's site.
  if (!/^[0-9a-f]{32}$/.test(key) || !SCRIPT.test(worker)) return;
  var cv = document.getElementById("c");
  cv.width = W;
  cv.height = H;
  var off = cv.transferControlToOffscreen();
  var wk = new Worker(new URL(worker, location.href).href, { type: "module" });
  wk.postMessage({ type: "initCanvas", canvas: off, fps: RATE }, [off]);
  var ws = null;
  var send = function (m) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

  var fromB64 = function (s) {
    var bin = atob(s), u = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u.buffer;
  };
  var unwire = function (v) {
    if (Array.isArray(v)) return v.map(unwire);
    if (v && typeof v === "object") {
      if (typeof v.$b64 === "string") return fromB64(v.$b64);
      var o = {};
      for (var k in v) o[k] = unwire(v[k]);
      return o;
    }
    return v;
  };
  var bmp = function (p) {
    return p && p.png ? createImageBitmap(new Blob([p.png], { type: "image/png" })).catch(function () { return null; }) : Promise.resolve(null);
  };
  var pics = function (o) {
    var out = {}, list = [];
    return Promise.all(Object.keys(o || {}).map(function (k) {
      return bmp(o[k]).then(function (b) { if (b) { out[k] = b; list.push(b); } });
    })).then(function () { return { map: out, list: list }; });
  };

  // Videos and phone cameras: Studio sends their pictures over a connection on this PC; each one feeds the compositor
  // as the Studio source it is.
  var pc = null;
  var feeds = {};
  var stopFeed = function (id) {
    var f = feeds[id];
    if (!f) return;
    delete feeds[id];
    f.stop = true;
    try { f.reader.cancel(); } catch (e) {}
    wk.postMessage({ type: "removeSource", id: id });
  };
  var feed = function (id, track) {
    stopFeed(id);
    if (typeof MediaStreamTrackProcessor !== "function") return;
    var ch = new MessageChannel();
    var reader = new MediaStreamTrackProcessor({ track: track }).readable.getReader();
    var f = { reader: reader, stop: false };
    feeds[id] = f;
    wk.postMessage({ type: "source", id: id, port: ch.port1 }, [ch.port1]);
    var pump = function () {
      reader.read().then(function (r) {
        if (r.done || f.stop) { if (r.value) r.value.close(); return; }
        try { ch.port2.postMessage(r.value, [r.value]); } catch (e) { r.value.close(); }
        pump();
      }, function () {});
    };
    pump();
  };
  var rtc = function (m) {
    if (!m.sdp || m.sdp.type !== "offer") return null;
    if (pc) try { pc.close(); } catch (e) {}
    for (var id in feeds) stopFeed(id);
    var streams = m.streams || {};
    pc = new RTCPeerConnection({ iceServers: [] });
    var mine = pc;
    pc.ontrack = function (e) {
      var s = e.streams && e.streams[0];
      var id = s && streams[s.id];
      if (id && mine === pc) feed(id, e.track);
    };
    return pc.setRemoteDescription(m.sdp)
      .then(function () { return pc.createAnswer(); })
      .then(function (a) { return pc.setLocalDescription(a); })
      .then(function () {
        // Everything is on this PC: wait for the local candidates, then answer once.
        return new Promise(function (res) {
          if (mine.iceGatheringState === "complete") return res();
          mine.addEventListener("icegatheringstatechange", function () { if (mine.iceGatheringState === "complete") res(); });
          setTimeout(res, 2000);
        });
      })
      .then(function () { if (mine === pc) send({ type: "rtc", from: page, sdp: { type: mine.localDescription.type, sdp: mine.localDescription.sdp } }); })
      .catch(function () {});
  };

  // The 3D avatar and the 3D effects: Studio's own scripts for them run here, told what Studio tells its own.
  var aux = {};
  var stopAux = function (kind) {
    var a = aux[kind];
    if (!a) return;
    delete aux[kind];
    try { a.w.postMessage({ type: "stop" }); } catch (e) {}
    setTimeout(function () { try { a.w.terminate(); } catch (e) {} }, 500);
    if (kind === "avatar3d") {
      wk.postMessage({ type: "removeSource", id: "@avatar3d" });
      wk.postMessage({ type: "avatar3d", on: false });
    } else {
      wk.postMessage({ type: "removeSource", id: "@fx3d-back" });
      wk.postMessage({ type: "removeSource", id: "@fx3d-front" });
    }
  };
  var startAux = function (kind, m) {
    stopAux(kind);
    if (!SCRIPT.test(m.worker || "")) return;
    var w = new Worker(new URL(m.worker, location.href).href, { type: "module" });
    aux[kind] = { w: w };
    if (kind === "avatar3d") {
      var ch = new MessageChannel();
      var size = num2(m.width, 512);
      w.postMessage({ type: "init", port: ch.port2, width: size, height: num2(m.height, size) }, [ch.port2]);
      wk.postMessage({ type: "source", id: "@avatar3d", port: ch.port1 }, [ch.port1]);
      wk.postMessage({ type: "avatar3d", on: true });
    } else {
      var b = new MessageChannel(), f = new MessageChannel();
      w.postMessage({ type: "init", back: b.port2, front: f.port2, width: num2(m.width, W), height: num2(m.height, H) }, [b.port2, f.port2]);
      wk.postMessage({ type: "source", id: "@fx3d-back", port: b.port1 }, [b.port1]);
      wk.postMessage({ type: "source", id: "@fx3d-front", port: f.port1 }, [f.port1]);
    }
    w.postMessage({ type: "stream", ms: 4, periodMs: 1000 / RATE, fps: RATE });
  };
  var num2 = function (v, d) { var n = Math.round(Number(v)); return isFinite(n) && n >= 16 && n <= 7680 ? n : d; };
  var onAux = function (m) {
    var kind = m.kind === "effects3d" ? "effects3d" : m.kind === "avatar3d" ? "avatar3d" : null;
    var msg = m.msg || {};
    if (!kind || typeof msg.type !== "string") return;
    if (msg.type === "start") return startAux(kind, msg);
    if (msg.type === "stop") return stopAux(kind);
    if (aux[kind]) aux[kind].w.postMessage(msg);
  };

  // A plane that isn't moving (no video, GIF, 3D, stickers, themed frame, sound-scaled layer, or a chat/alert
  // that just changed) is drawn at 2 fps, and never faster than the stream when it is moving. The compositor
  // already understands renderMode: hubOnly ticks at 1 fps. OBS is asked, separately, to sample this page at the
  // same pace (the app's setOverlayPace). Messages are still delivered, so a still plane keeps the same picture.
  var busyUntil = 0, gifs = {}, agentOn = false, themeOn = false, stickersOn = false;
  var auxKinds = {}, planeLayers = [], planeTop = false, planeTracks = [], planeFx = false, layers = [], paced = RATE, sawPlane = false;
  var layerList = function (scene) { return scene && Array.isArray(scene.layers) ? scene.layers : []; };
  var planeHas = function (sourceId) {
    var want = {};
    for (var i = 0; i < planeLayers.length; i++) want[planeLayers[i]] = 1;
    for (var j = 0; j < layers.length; j++) if (layers[j] && want[layers[j].id] && layers[j].sourceId === sourceId) return true;
    return false;
  };
  var note = function (m) {
    if (m.type === "planes" || m.type === "vplanes") {
      if ((m.type === "vplanes") !== vertical) return;
      var p = (m.planes || {})[plane] || { layers: [], top: false };
      planeLayers = p.layers || [];
      planeTop = !!p.top;
      planeTracks = p.tracks || [];
      planeFx = !!p.fxBack;
      sawPlane = true;
    } else if (m.type === "scene" && !vertical) layers = layerList(m.scene);
    else if (m.type === "vscene" && vertical) layers = layerList(m.scene);
    else if (m.type === "image" && m.id) gifs[m.id] = /gif|webp/i.test(m.mime || "");
    else if (m.type === "removeSource") delete gifs[m.id];
    else if (m.type === "alert" && (planeHas("@alertbox") || !layers.length)) busyUntil = Math.max(busyUntil, performance.now() + 8000);
    else if ((m.type === "chat" && (planeHas("@chat") || !layers.length)) || m.type === "agentLevel" || m.type === "avatarPose" || m.type === "banner") busyUntil = Math.max(busyUntil, performance.now() + 3000);
    else if (m.type === "agent") agentOn = !!(m.view && m.view.on);
    else if (m.type === "theme") themeOn = !!(m.theme && m.theme.id && m.theme.id !== "default");
    else if (m.type === "stickers") stickersOn = Array.isArray(m.arts) && m.arts.length > 0;
    else if (m.type === "aux" && m.msg) {
      var k = m.kind === "effects3d" ? "effects3d" : m.kind === "avatar3d" ? "avatar3d" : "";
      if (k && m.msg.type === "start") auxKinds[k] = 1;
      else if (k && m.msg.type === "stop") delete auxKinds[k];
    }
  };
  var planeBusy = function () {
    if (!sawPlane) return true;
    if (planeTracks.length || planeFx || auxKinds.avatar3d || auxKinds.effects3d) return true;
    if (planeTop && (agentOn || themeOn || stickersOn)) return true;
    var want = {};
    for (var i = 0; i < planeLayers.length; i++) want[planeLayers[i]] = 1;
    for (var j = 0; j < layers.length; j++) {
      var l = layers[j];
      if (!l || !want[l.id]) continue;
      if (l.sourceId && gifs[l.sourceId]) return true;
      if (l.props && l.props.sound && l.props.sound.on) return true;
    }
    return performance.now() < busyUntil;
  };
  var consider = function () {
    var fps = planeBusy() ? RATE : Math.min(2, RATE);
    if (fps === paced) return;
    paced = fps;
    try { wk.postMessage({ type: "renderMode", hubOnly: fps < RATE }); } catch (e) {}
    send({ type: "pace", page: page, fps: fps });
  };
  setInterval(consider, 500);
  var handle = function (m) {
    note(m);
    consider();
    switch (m.type) {
      case "planes":
      case "vplanes": {
        if ((m.type === "vplanes") !== vertical) return null;
        var p = (m.planes || {})[plane] || { layers: [], top: false };
        var tracks = p.tracks || [];
        for (var id in feeds) if (tracks.indexOf(id) < 0) stopFeed(id);
        wk.postMessage({ type: "plane", layers: p.layers || [], top: !!p.top, fxBack: p.fxBack });
        return null;
      }
      case "scene":
        if (!vertical) wk.postMessage(m);
        return null;
      case "vscene":
        if (vertical) wk.postMessage({ type: "scene", scene: m.scene, fade: false });
        return null;
      case "rtc":
        // Not in the chain: the pictures keep coming while the connection is made.
        if (m.to === page) rtc(m);
        return null;
      case "aux":
        onAux(m);
        return null;
      case "source":
        return bmp(m.bitmap).then(function (b) { if (b) wk.postMessage({ type: "source", id: m.id, bitmap: b }, [b]); });
      case "image":
        if (m.data instanceof ArrayBuffer) wk.postMessage({ type: "image", id: m.id, data: m.data, mime: m.mime }, [m.data]);
        return null;
      case "chatIcons":
        return pics(m.icons).then(function (r) { wk.postMessage({ type: "chatIcons", icons: r.map }, r.list); });
      case "chatEmotes":
        return pics(m.emotes).then(function (r) { wk.postMessage({ type: "chatEmotes", emotes: r.map, drop: m.drop || [] }, r.list); });
      case "stickers":
        return Promise.all((m.arts || []).map(bmp)).then(function (bs) {
          var arts = bs.filter(Boolean);
          wk.postMessage({ type: "stickers", spot: m.spot, arts: arts }, arts);
        });
      default:
        wk.postMessage(m);
        return null;
    }
  };
  // In order: a picture that's still being decoded holds back what comes after it.
  var chain = Promise.resolve();
  var connect = function () {
    ws = new WebSocket("ws://" + location.host + "/feed?key=" + key + "&page=" + page);
    ws.onopen = function () { send({ type: "hello", page: page }); consider(); };
    ws.onmessage = function (e) {
      var m;
      try { m = unwire(JSON.parse(e.data)); } catch (err) { return; }
      if (!m || typeof m.type !== "string") return;
      chain = chain.then(function () { return handle(m); }).catch(function () {});
    };
    ws.onclose = function () { setTimeout(connect, 1000); };
  };
  connect();
})();
</script>
</body>
</html>
`;

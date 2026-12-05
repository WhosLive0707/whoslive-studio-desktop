// Which part of an app a Windows process is, from its exe name and command line.
export function classifyProc(name, cmd = "") {
  const n = String(name ?? "").toLowerCase();
  const c = String(cmd ?? "");
  if (n.includes("ffmpeg")) return "ffmpeg";
  if (/--type=renderer/.test(c)) return n.includes("electron") ? "electron-renderer" : "cef-renderer";
  if (/--type=gpu-process/.test(c)) return "gpu-process";
  if (/--type=utility/.test(c)) return "utility";
  if (n.includes("obs-browser")) return "cef-renderer";
  if (n.includes("obs64") || n === "obs") return "obs64";
  if (n.includes("streamlabs")) return "streamlabs";
  if (n.includes("electron") || n.includes("whoslive")) return "electron-main";
  return n.replace(/\.exe$/, "") || "other";
}

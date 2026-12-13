// Files the scene plays: a looping 1080p60 clip, a still image, and an animated GIF.
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let err = "";
    child.stderr?.on("data", (d) => {
      err = (err + d).slice(-1500);
    });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} exited ${code}: ${err}`))));
  });
}

export async function generateAssets(dir, ffmpeg) {
  await mkdir(dir, { recursive: true });
  const motion = path.join(dir, "motion.mp4");
  const logo = path.join(dir, "logo.png");
  const gif = path.join(dir, "spark.gif");
  await run(ffmpeg, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=60", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "8", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", motion]);
  await run(ffmpeg, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=380x180:rate=1", "-frames:v", "1", logo]);
  await run(ffmpeg, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=240x240:rate=12", "-t", "2", "-vf", "split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse", "-loop", "0", gif]);
  return { motion, logo, gif };
}

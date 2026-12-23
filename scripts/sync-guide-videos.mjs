#!/usr/bin/env node
/**
 * Copy Accounti guide-videos into Handshake SaaS public folder and refresh slides.json.
 *
 *   npm run guide:sync
 *
 * Default destination: ../handshake-saas/spa/public/videos/accounti
 * Override with HANDSHAKE_SPA=… or --handshake=…
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const clipsPath = path.join(root, "e2e/guide-clips.json");
const guideDir = path.join(root, "guide-videos");
const hostingPath = path.join(root, "guide-video-hosting.json");

const handshakeFlag = process.argv.find((arg) => arg.startsWith("--handshake="));
const handshakeSpa = path.resolve(
  handshakeFlag?.slice("--handshake=".length) ||
    process.env.HANDSHAKE_SPA ||
    path.join(root, "../handshake-saas/spa"),
);

const videosDest = path.join(handshakeSpa, "public/videos/accounti");
const slidesDest = path.join(handshakeSpa, "src/config/accounti/slides.json");

if (!fs.existsSync(guideDir)) {
  console.error(`No guide-videos/ yet. Run: npm run test:e2e:guide`);
  process.exit(1);
}

const clips = JSON.parse(fs.readFileSync(clipsPath, "utf8"));
const hosting = fs.existsSync(hostingPath) ? JSON.parse(fs.readFileSync(hostingPath, "utf8")) : { mode: "youtube" };
if (!["youtube", "cloudfront"].includes(hosting.mode)) {
  throw new Error(`Unknown clip hosting mode "${hosting.mode}" in ${hostingPath}`);
}
const ordered = Object.entries(clips);
const slides = [];
let copied = 0;
let available = 0;

fs.mkdirSync(path.dirname(slidesDest), { recursive: true });

for (const [title, clip] of ordered) {
  const destFile = `${clip.id}.webm`;
  const src = path.join(guideDir, destFile);
  if (fs.existsSync(src)) {
    available += 1;
    if (hosting.mode === "cloudfront") {
      fs.mkdirSync(videosDest, { recursive: true });
      fs.copyFileSync(src, path.join(videosDest, destFile));
      copied += 1;
    }
  } else {
    console.warn(`[sync] missing ${destFile} — slide listed; record with test:e2e:guide (${title})`);
  }
  if (hosting.mode === "youtube" && !clip.youtubeUrl) {
    console.warn(`[sync] no YouTube URL for ${clip.id}; YouTube mode does not fall back to CloudFront`);
  }
  slides.push({
    id: clip.id,
    product: "accounti",
    description: clip.description,
    hostingMode: hosting.mode,
    ...(hosting.mode === "youtube" && clip.youtubeUrl ? { youtubeUrl: clip.youtubeUrl } : {}),
    ...(hosting.mode === "cloudfront" ? { videoPath: `/videos/accounti/${destFile}` } : {}),
    kind: "video",
  });
}

fs.writeFileSync(slidesDest, `${JSON.stringify(slides, null, 2)}\n`);

const manifestSrc = path.join(guideDir, "manifest.json");
if (hosting.mode === "cloudfront" && copied && fs.existsSync(manifestSrc)) {
  fs.copyFileSync(manifestSrc, path.join(videosDest, "manifest.json"));
}

console.log(`[sync] ${hosting.mode} mode: found ${available} local clip(s); staged ${copied} CloudFront clip(s)`);
console.log(`[sync] wrote ${slides.length} slide(s) → ${slidesDest}`);
const hasConfiguredYoutube = ordered.some(([, clip]) => Boolean(clip.youtubeUrl));
if (!available && !(hosting.mode === "youtube" && hasConfiguredYoutube)) {
  console.error("[sync] no local clips found; record movies with npm run test:e2e:guide first");
  process.exit(1);
}

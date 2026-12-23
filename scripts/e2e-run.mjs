#!/usr/bin/env node
/**
 * Local e2e runner for Accounti.
 *
 * Examples:
 *   npm run test:e2e
 *   npm run test:e2e:headed
 *   npm run test:e2e:headed -- --slow
 *   npm run test:e2e:headed -- --slower
 *   npm run test:e2e:guide
 *   npm run test:e2e:guide -- --headless   # record movies without a window
 *   npm run test:e2e:guide -- --embed-intro # include the centered test-title intro
 *   npm run test:e2e:guide -- --output-subfolder with-intro
 *
 * --slow  → headed, maximized, slowMo 800ms (2×), on-screen toasts
 * --slower → headed, maximized, slowMo 1200ms (3×), on-screen toasts
 * --guide  → narrated slow run + publish each test video to guide-videos/
 * Servers start on the normal local ports (3060/3061) unless E2E_* env vars override them.
 * Existing `npm run dev` is reused when already up. Demo auth + POST /auth/e2e/reset keep
 * the dedicated /autotest tenant clean without deploying.
 */
import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const raw = process.argv.slice(2);
const slower = raw.includes("--slower");
const slow = raw.includes("--slow");
const guide = raw.includes("--guide") || process.env.npm_lifecycle_event === "test:e2e:guide";
const headlessGuide = raw.includes("--headless");
const embedIntro = raw.includes("--embed-intro");
const outputFlagIndex = raw.findIndex(
  (arg) => arg === "--output-subfolder" || arg.startsWith("--output-subfolder="),
);
let outputSubfolder;
if (outputFlagIndex !== -1) {
  const flag = raw[outputFlagIndex];
  outputSubfolder =
    flag === "--output-subfolder" ? raw[outputFlagIndex + 1] : flag.slice("--output-subfolder=".length);
  if (!outputSubfolder || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(outputSubfolder)) {
    throw new Error("--output-subfolder requires a single folder name using letters, numbers, '.', '_' or '-'.");
  }
  if (!guide) throw new Error("--output-subfolder can only be used with --guide.");
}
const consumedOutputArgs = new Set(
  outputFlagIndex === -1
    ? []
    : raw[outputFlagIndex] === "--output-subfolder"
      ? [outputFlagIndex, outputFlagIndex + 1]
      : [outputFlagIndex],
);
const headedFlag =
  (!headlessGuide && (raw.includes("--headed") || process.env.npm_lifecycle_event === "test:e2e:headed")) ||
  (guide && !headlessGuide);
const passthrough = raw.filter(
  (arg, index) =>
    !consumedOutputArgs.has(index) &&
    arg !== "--slower" &&
    arg !== "--slow" &&
    arg !== "--headed" &&
    arg !== "--guide" &&
    arg !== "--headless" &&
    arg !== "--embed-intro",
);

const home = process.env.HOME || "";
const localDeps = path.join(home, ".local/playwright-deps");
const libDirs = [
  path.join(localDeps, "usr/lib/x86_64-linux-gnu"),
  path.join(localDeps, "lib/x86_64-linux-gnu"),
].filter(Boolean);

const env = { ...process.env };
env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS || "1";
if (libDirs.length) {
  env.LD_LIBRARY_PATH = [...libDirs, env.LD_LIBRARY_PATH || ""].filter(Boolean).join(":");
}

/** Match guide movies to the Windows/laptop logical display (Chrome CSS pixels). */
function applyGuideViewport(target) {
  if (target.E2E_VIEWPORT_WIDTH && target.E2E_VIEWPORT_HEIGHT) return;
  try {
    const json = execFileSync(process.execPath, [path.join(here, "detect-viewport.mjs"), "--json"], {
      encoding: "utf8",
      timeout: 20_000,
    }).trim();
    const parsed = JSON.parse(json);
    target.E2E_VIEWPORT_WIDTH = String(parsed.width);
    target.E2E_VIEWPORT_HEIGHT = String(parsed.height);
    console.log(`[guide] display ${parsed.width}×${parsed.height} (${parsed.source || "detected"})`);
  } catch (err) {
    console.warn(`[guide] could not detect display; using defaults 1536×864 (${err instanceof Error ? err.message : err})`);
    target.E2E_VIEWPORT_WIDTH = target.E2E_VIEWPORT_WIDTH || "1536";
    target.E2E_VIEWPORT_HEIGHT = target.E2E_VIEWPORT_HEIGHT || "864";
  }
}

const narrate = slower || slow || guide;
if (headedFlag || narrate) env.HEADED = "1";
if (headlessGuide) env.HEADED = "0";
if (guide) {
  env.E2E_GUIDE = "1";
  applyGuideViewport(env);
}
env.E2E_EMBED_INTRO = embedIntro ? "1" : "0";
env.E2E_GUIDE_OUTPUT_SUBFOLDER = outputSubfolder || "";
if (narrate) {
  env.E2E_NARRATE = "1";
  if (slower) {
    env.SLOWER = "1";
    env.SLOW_MO = env.SLOW_MO || "1200";
  } else {
    env.SLOW = "1";
    env.SLOW_MO = env.SLOW_MO || (guide ? "600" : "800");
  }
}

const args = ["playwright", "test", "-c", "e2e/playwright.config.ts", ...passthrough];
const child = spawn("npx", args, { cwd: root, env, stdio: "inherit" });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});

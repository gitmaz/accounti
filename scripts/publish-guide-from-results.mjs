#!/usr/bin/env node
/**
 * Rebuild guide-videos/ from the latest Playwright test-results/ folders
 * (useful when you already recorded headed/guide runs and only need to rename).
 *
 *   node scripts/publish-guide-from-results.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const clips = JSON.parse(fs.readFileSync(path.join(root, "e2e/guide-clips.json"), "utf8"));
const resultsDir = path.join(root, "test-results");
const outDir = path.join(root, "guide-videos");

function slug(title) {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

/** Extra folder-name needles when Playwright truncates long titles. */
const FOLDER_ALIASES = {
  "bookkeeper-sign-in": [
    "bookkeeper-signs-in"
  ],
  "invoice-post-pay": [
    "create-invoice-post"
  ],
  "bill-two-step-approval": [
    "bill-needs-two-step"
  ],
  "journal-approve-post": [
    "journal-balances"
  ],
  "add-contact-abn": [
    "bookkeeper-adds-a-contact"
  ],
  "settings-fields": [
    "admin-renames-a",
    "field-and-saves-settings"
  ],
  "add-person": [
    "admin-adds-a-person",
    "person-can-sign-in"
  ],
  "role-limits": [
    "approver-and-auditor"
  ],
  "search-and-reports": [
    "search-finds-a-posted"
  ]
};

if (!fs.existsSync(resultsDir)) {
  console.error("No test-results/. Run npm run test:e2e:guide first.");
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
const dirs = fs.readdirSync(resultsDir).filter((name) => fs.statSync(path.join(resultsDir, name)).isDirectory());
const published = [];

for (const [title, clip] of Object.entries(clips)) {
  const needle = slug(title);
  const parts = needle.split("-").filter(Boolean);
  const match = dirs.find((name) => {
    const compact = name
      .toLowerCase()
      .replace(/^workflows-/, "")
      .replace(/-chromium$/, "")
      .replace(/--[a-f0-9]+-/g, "-");
    if (compact.includes(needle.slice(0, 36))) return true;
    const list = FOLDER_ALIASES[clip.id] || [];
    if (list.some((alias) => compact.includes(alias))) return true;
    const head = parts.slice(0, 5);
    return head.length >= 3 && head.every((part) => compact.includes(part));
  });
  if (!match) {
    console.warn(`[publish] no test-results folder for ${clip.id}`);
    continue;
  }
  const video = path.join(resultsDir, match, "video.webm");
  if (!fs.existsSync(video)) {
    console.warn(`[publish] no video.webm in ${match}`);
    continue;
  }
  const file = `${clip.id}.webm`;
  fs.copyFileSync(video, path.join(outDir, file));
  published.push({ id: clip.id, title, description: clip.description, file });
  console.log(`[publish] ${file} ← ${match}`);
}

const order = Object.values(clips).map((row) => row.id);
const byId = new Map();
for (const [title, clip] of Object.entries(clips)) {
  const file = `${clip.id}.webm`;
  if (fs.existsSync(path.join(outDir, file))) {
    byId.set(clip.id, { id: clip.id, title, description: clip.description, file });
  }
}
for (const row of published) byId.set(row.id, row);
const all = [...byId.values()].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
fs.writeFileSync(
  path.join(outDir, "manifest.json"),
  `${JSON.stringify({ product: "accounti", generatedAt: new Date().toISOString(), clips: all }, null, 2)}\n`,
);
console.log(`[publish] ${published.length} new / ${all.length} total clip(s) → ${outDir}`);
if (!all.length) process.exit(1);

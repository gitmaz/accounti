import fs from "node:fs";
import path from "node:path";
import type {
  FullConfig,
  FullResult,
  Reporter,
  TestCase,
  TestResult,
} from "@playwright/test/reporter";
import { clipForTitle } from "./guide-clips";

/**
 * When E2E_GUIDE=1, copy each test's Playwright video to guide-videos/<id>.webm
 * (or the requested subfolder) and write a manifest alongside the videos.
 */
class GuideReporter implements Reporter {
  private root = "";
  private outDir = "";
  private clips: Array<{ id: string; title: string; description: string; file: string }> = [];

  onBegin(config: FullConfig) {
    // Playwright rootDir is the testDir (e2e/); guide movies live at the repo root.
    this.root = path.resolve(config.rootDir || __dirname, "..");
    this.outDir = path.join(
      this.root,
      "guide-videos",
      process.env.E2E_GUIDE_OUTPUT_SUBFOLDER || "",
    );
    if (process.env.E2E_GUIDE !== "1") return;
    fs.mkdirSync(this.outDir, { recursive: true });
  }

  onTestEnd(test: TestCase, result: TestResult) {
    if (process.env.E2E_GUIDE !== "1") return;
    if (result.status !== "passed" && result.status !== "failed") return;
    const title = test.title;
    const clip = clipForTitle(title);
    if (!clip) {
      console.warn(`[guide] no clip id for test: ${title}`);
      return;
    }
    const video = result.attachments.find((row) => row.name === "video" && row.path);
    if (!video?.path || !fs.existsSync(video.path)) {
      console.warn(`[guide] no video for ${clip.id} (${title})`);
      return;
    }
    const file = `${clip.id}.webm`;
    const dest = path.join(this.outDir, file);
    fs.copyFileSync(video.path, dest);
    this.clips = this.clips.filter((row) => row.id !== clip.id);
    this.clips.push({
      id: clip.id,
      title,
      description: clip.description,
      file,
    });
    console.log(`[guide] wrote ${file}`);
  }

  async onEnd(_result: FullResult) {
    if (process.env.E2E_GUIDE !== "1") return;
    const allClips = JSON.parse(fs.readFileSync(path.join(__dirname, "guide-clips.json"), "utf8")) as Record<
      string,
      { id: string; description: string }
    >;
    const order = Object.values(allClips).map((row) => row.id);
    const byId = new Map<string, { id: string; title: string; description: string; file: string }>();
    for (const [title, clip] of Object.entries(allClips)) {
      const file = `${clip.id}.webm`;
      if (fs.existsSync(path.join(this.outDir, file))) {
        byId.set(clip.id, { id: clip.id, title, description: clip.description, file });
      }
    }
    for (const row of this.clips) byId.set(row.id, row);
    const clips = [...byId.values()].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    const manifest = {
      product: "accounti",
      generatedAt: new Date().toISOString(),
      clips,
    };
    fs.writeFileSync(path.join(this.outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`[guide] manifest: ${clips.length} clip(s) → ${this.outDir}`);
  }
}

export default GuideReporter;

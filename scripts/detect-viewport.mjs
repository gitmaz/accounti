#!/usr/bin/env node
/**
 * Detect the host display size for guide-video capture.
 * On WSL, reads the Windows primary screen via PowerShell.
 * Prints WIDTH HEIGHT, or exits non-zero.
 */
import { execFileSync } from "node:child_process";

function fromEnv() {
  const w = Number(process.env.E2E_VIEWPORT_WIDTH || 0);
  const h = Number(process.env.E2E_VIEWPORT_HEIGHT || 0);
  if (w >= 800 && h >= 600) return { width: w, height: h, source: "env" };
  return null;
}

function fromWindows() {
  try {
    const ps = `
Add-Type -AssemblyName System.Windows.Forms
$s = [System.Windows.Forms.Screen]::PrimaryScreen
Write-Output ($s.Bounds.Width.ToString() + ' ' + $s.Bounds.Height.ToString())
`;
    const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], {
      encoding: "utf8",
      timeout: 15_000,
    })
      .replace(/\r/g, "")
      .trim()
      .split(/\s+/)
      .map(Number);
    const [width, height] = out;
    if (width >= 800 && height >= 600) return { width, height, source: "windows-primary" };
  } catch {
    /* not on Windows/WSL or PowerShell blocked */
  }
  return null;
}

const detected = fromEnv() || fromWindows();
if (!detected) {
  console.error("Could not detect display size. Set E2E_VIEWPORT_WIDTH and E2E_VIEWPORT_HEIGHT.");
  process.exit(1);
}
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(detected));
} else {
  console.log(`${detected.width} ${detected.height}`);
}

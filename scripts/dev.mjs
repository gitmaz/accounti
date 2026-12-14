/**
 * Fully local Accounti stack (no AWS):
 *   - Accounti API on :3061 (JSON under accounti/data/store.json)
 *   - Vite SPA on :3060
 *
 * Frees those ports if something is already listening, then starts fresh.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = path.join(root, "data");
const storeFile = process.env.STORE_FILE || path.join(dataDir, "store.json");
const spaPort = Number(process.env.SPA_PORT || 3060);
const apiPort = Number(process.env.API_PORT || process.env.PORT || 3061);

fs.mkdirSync(dataDir, { recursive: true });

const localEnv = {
  ...process.env,
  DEMO_AUTH: process.env.DEMO_AUTH || "1",
  STORE: "memory",
  STORE_FILE: storeFile,
  STAGE: process.env.STAGE || "",
};

const children = [];

function pidsOnPort(port) {
  const pids = new Set();
  try {
    const out = execFileSync("ss", ["-tlnp", `sport = :${port}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const match of out.matchAll(/pid=(\d+)/g)) pids.add(Number(match[1]));
  } catch {
    /* ignore */
  }
  if (!pids.size) {
    try {
      const out = execFileSync("lsof", ["-t", `-iTCP:${port}`, "-sTCP:LISTEN"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const line of out.trim().split(/\s+/)) {
        const pid = Number(line);
        if (pid) pids.add(pid);
      }
    } catch {
      /* ignore */
    }
  }
  return [...pids];
}

function freePort(port) {
  const pids = pidsOnPort(port);
  if (!pids.length) return;
  console.log(`[dev] port ${port} in use by pid ${pids.join(", ")} — killing`);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* ignore */
    }
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && pidsOnPort(port).length) {
    try {
      execFileSync("sleep", ["0.1"], { stdio: "ignore" });
    } catch {
      /* ignore */
    }
  }
  for (const pid of pidsOnPort(port)) {
    try {
      process.kill(pid, "SIGKILL");
      console.log(`[dev] port ${port}: force-killed pid ${pid}`);
    } catch {
      /* ignore */
    }
  }
}

function start(label, command, args, options = {}) {
  console.log(`[dev] starting ${label}: ${command} ${args.join(" ")}`);
  const child = spawn(command, args, {
    stdio: "inherit",
    cwd: options.cwd || root,
    env: { ...localEnv, ...(options.env || {}) },
    shell: options.shell || false,
  });
  child.on("exit", (code, signal) => {
    if (signal) console.log(`[dev] ${label} stopped (${signal})`);
    else if (code) console.error(`[dev] ${label} exited ${code}`);
  });
  children.push(child);
  return child;
}

function stop() {
  for (const child of children) {
    try {
      child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

freePort(spaPort);
freePort(apiPort);

start("accounti-api", "npx", ["tsx", "server/local.ts"], {
  env: { PORT: String(apiPort) },
});
start("accounti-spa", "npm", ["--prefix", "spa", "run", "dev"], {
  env: { PORT: String(spaPort) },
});

console.log(`[dev] Accounti SPA http://localhost:${spaPort}  API http://localhost:${apiPort}`);
console.log(`[dev] Store file ${storeFile}`);

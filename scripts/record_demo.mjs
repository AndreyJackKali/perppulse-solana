#!/usr/bin/env node
/**
 * PerpPulse Headless Chromium UI Verifier & Reproducible 60-90s Demo Video Pipeline
 *
 * Zero npm dependencies (uses Node 22 built-in HTTP + WebSocket + Chromium CDP + edge-tts + ffmpeg).
 *
 * Usage:
 *   # 1. Verify UI in headless Chromium (0 console errors, 0 layout overflow) & save PNG screenshots:
 *   node scripts/record_demo.mjs --verify-only --out-dir ../run150_perppulse_prep/screenshots
 *
 *   # 2. Full broadcast-grade 1280x720 demo.mp4 with edge-tts voiceover (run post-launch Dec 1 13:30Z):
 *   node scripts/record_demo.mjs --render-video --out ./demo.mp4 --out-dir ./demo_assets
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");
const NARRATION_PATH = resolve(__dirname, "demo_narration.json");

function parseArgs(argv) {
  const args = {
    verifyOnly: argv.includes("--verify-only"),
    renderVideo: argv.includes("--render-video"),
    outDir: resolve(PROJECT_ROOT, "demo_assets"),
    outVideo: resolve(PROJECT_ROOT, "demo.mp4"),
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out-dir" && argv[i + 1]) args.outDir = resolve(process.cwd(), argv[i + 1]);
    if (argv[i] === "--out" && argv[i + 1]) args.outVideo = resolve(process.cwd(), argv[i + 1]);
  }
  return args;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const cleanUrl = (req.url || "/").split("?")[0];
    const rel = cleanUrl === "/" ? "/ui/index.html" : cleanUrl;
    const fullPath = resolve(PROJECT_ROOT, "." + rel);
    if (!fullPath.startsWith(PROJECT_ROOT) || !existsSync(fullPath)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[extname(fullPath)] || "application/octet-stream" });
    res.end(readFileSync(fullPath));
  });
  return new Promise((resolveServer) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolveServer({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function findChromiumBin() {
  for (const bin of ["chromium-browser", "chromium", "google-chrome"]) {
    try {
      const p = execFileSync("which", [bin], { encoding: "utf8" }).trim();
      if (p) return p;
    } catch {
      // keep trying
    }
  }
  throw new Error("No Chromium binary found in PATH");
}

async function launchChromiumCdp(width, height) {
  const bin = findChromiumBin();
  const userDataDir = `/tmp/perppulse-cdp-${process.pid}-${Date.now()}`;
  mkdirSync(userDataDir, { recursive: true });

  const proc = spawn(
    bin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      `--window-size=${width},${height}`,
      "--hide-scrollbars",
      "about:blank",
    ],
    {
      env: { ...process.env, HOME: "/tmp", XDG_CONFIG_HOME: "/tmp", XDG_CACHE_HOME: "/tmp" },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  const wsUrl = await new Promise((resolveWs, rejectWs) => {
    let stderrBuf = "";
    const timer = setTimeout(
      () => rejectWs(new Error("Timed out waiting for Chromium CDP endpoint:\n" + stderrBuf)),
      15000
    );
    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolveWs(m[1]);
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      rejectWs(new Error(`Chromium exited early with code ${code}:\n${stderrBuf}`));
    });
  });

  // Fetch page target WebSocket URL from /json/list
  const parsed = new URL(wsUrl);
  const targetsRes = await fetch(`http://${parsed.host}/json/list`);
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === "page") || targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error("No page target found in Chromium CDP /json/list");
  }

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res, { once: true });
    ws.addEventListener("error", rej, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();

  ws.addEventListener("message", (evt) => {
    const msg = JSON.parse(typeof evt.data === "string" ? evt.data : evt.data.toString());
    if (msg.id && pending.has(msg.id)) {
      const { resolve: r, reject: j } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) j(new Error(msg.error.message || JSON.stringify(msg.error)));
      else r(msg.result);
    } else if (msg.method && listeners.has(msg.method)) {
      for (const fn of listeners.get(msg.method)) fn(msg.params);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolveCmd, rejectCmd) => {
      const id = nextId++;
      pending.set(id, { resolve: resolveCmd, reject: rejectCmd });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const on = (event, fn) => {
    if (!listeners.has(event)) listeners.set(event, []);
    listeners.get(event).push(fn);
  };

  const close = () => {
    try {
      ws.close();
    } catch {}
    try {
      proc.kill("SIGTERM");
    } catch {}
  };

  return { send, on, close };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runAction(cdp, action) {
  if (action.type === "wait") {
    await sleep(action.ms || 250);
    return;
  }
  if (action.type === "click") {
    await cdp.send("Runtime.evaluate", {
      expression: `(() => { const el = document.querySelector(${JSON.stringify(action.selector)}); if (!el) throw new Error("Missing selector: ${action.selector}"); el.click(); return true; })()`,
      awaitPromise: true,
    });
    return;
  }
  if (action.type === "setRange") {
    await cdp.send("Runtime.evaluate", {
      expression: `(() => { const el = document.querySelector(${JSON.stringify(action.selector)}); if (!el) throw new Error("Missing selector: ${action.selector}"); el.value = ${JSON.stringify(action.value)}; el.dispatchEvent(new Event("input", { bubbles: true })); return el.value; })()`,
      awaitPromise: true,
    });
  }
}

function renderMp4(narration, scenePngs, outDir, outVideo) {
  const segmentFiles = [];
  const audioDir = resolve(outDir, "audio");
  const segDir = resolve(outDir, "segments");
  mkdirSync(audioDir, { recursive: true });
  mkdirSync(segDir, { recursive: true });

  for (let i = 0; i < narration.scenes.length; i++) {
    const sc = narration.scenes[i];
    const mp3Path = resolve(audioDir, `${sc.id}.mp3`);
    const segPath = resolve(segDir, `${sc.id}.mp4`);

    const ttsArgs = ["--voice", narration.voice, "--text", sc.narration, "--write-media", mp3Path];
    if (narration.rate && narration.rate !== "+0%") ttsArgs.splice(2, 0, `--rate=${narration.rate}`);
    execFileSync("edge-tts", ttsArgs, { stdio: "inherit" });

    const durStr = execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        mp3Path,
      ],
      { encoding: "utf8" }
    ).trim();
    const dur = Math.max(3, Number(durStr) + 0.45);

    execFileSync(
      "nice",
      [
        "-n",
        "19",
        "ffmpeg",
        "-y",
        "-threads",
        "2",
        "-loop",
        "1",
        "-i",
        scenePngs[i],
        "-i",
        mp3Path,
        "-t",
        dur.toFixed(2),
        "-vf",
        `scale=${narration.resolution.width}:${narration.resolution.height}:force_original_aspect_ratio=decrease,pad=${narration.resolution.width}:${narration.resolution.height}:(ow-iw)/2:(oh-ih)/2:color=#060911,fade=t=in:st=0:d=0.35,fade=t=out:st=${(dur - 0.35).toFixed(2)}:d=0.35`,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-shortest",
        segPath,
      ],
      { stdio: "inherit" }
    );
    segmentFiles.push(segPath);
  }

  const concatList = resolve(segDir, "concat.txt");
  writeFileSync(
    concatList,
    segmentFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n") + "\n"
  );

  execFileSync(
    "nice",
    [
      "-n",
      "19",
      "ffmpeg",
      "-y",
      "-threads",
      "2",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatList,
      "-c",
      "copy",
      "-movflags",
      "+faststart",
      outVideo,
    ],
    { stdio: "inherit" }
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const narration = JSON.parse(readFileSync(NARRATION_PATH, "utf8"));
  const { width, height } = narration.resolution;
  mkdirSync(args.outDir, { recursive: true });

  const { server, baseUrl } = await startStaticServer();
  const cdp = await launchChromiumCdp(width, height);

  const consoleErrors = [];
  const pageErrors = [];
  const sceneResults = [];
  const scenePngs = [];

  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    cdp.on("Runtime.consoleAPICalled", (evt) => {
      if (evt.type === "error") {
        consoleErrors.push(evt.args.map((a) => a.value || a.description).join(" "));
      }
    });
    cdp.on("Runtime.exceptionThrown", (evt) => {
      pageErrors.push(evt.exceptionDetails?.text || JSON.stringify(evt));
    });
    cdp.on("Log.entryAdded", (evt) => {
      if (evt.entry?.level === "error") {
        consoleErrors.push(`${evt.entry.source}: ${evt.entry.text}`);
      }
    });

    await cdp.send("Page.navigate", { url: `${baseUrl}/ui/index.html` });
    await sleep(1400);

    // Check layout metrics at 1280x720
    const metricsRes = await cdp.send("Runtime.evaluate", {
      expression: `JSON.stringify({
        title: document.title,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        scrollHeight: document.documentElement.scrollHeight,
        kpiSol: document.getElementById("kpi-sol")?.textContent,
        kpiBtc: document.getElementById("kpi-btc")?.textContent,
        kpiDevnet: document.getElementById("kpi-devnet")?.textContent,
        marketsRendered: document.querySelectorAll("#markets .mkt").length,
        feedsRendered: document.querySelectorAll("#feeds-body tr").length
      })`,
      returnByValue: true,
    });
    const layoutMetrics = JSON.parse(metricsRes.result.value);

    // Run each demo scene & capture PNG
    for (const sc of narration.scenes) {
      if (sc.scrollSelector) {
        await cdp.send("Runtime.evaluate", {
          expression: `(() => { const el = document.querySelector(${JSON.stringify(sc.scrollSelector)}); if (el) el.scrollIntoView({ behavior: "instant", block: "start" }); window.scrollBy(0, -14); })()`,
        });
        await sleep(200);
      }
      for (const act of sc.actions || []) {
        await runAction(cdp, act);
      }
      await sleep(250);
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
      const pngPath = resolve(args.outDir, `${sc.id}.png`);
      writeFileSync(pngPath, Buffer.from(shot.data, "base64"));
      scenePngs.push(pngPath);
      sceneResults.push({ id: sc.id, title: sc.title, pngPath });
    }

    // Verify interactive Ed25519 VersionedTx v0 status after scene 04
    const txCheck = await cdp.send("Runtime.evaluate", {
      expression: `JSON.stringify({
        walletAddr: document.getElementById("wallet-addr")?.textContent,
        walletBal: document.getElementById("wallet-bal")?.textContent,
        signStatus: document.getElementById("sign-status")?.textContent,
        pythBadge: document.getElementById("pyth-outcome-badge")?.textContent,
        filteredRows: document.querySelectorAll("#feeds-body tr").length
      })`,
      returnByValue: true,
    });
    const interactiveState = JSON.parse(txCheck.result.value);

    // Also capture a 1440x900 full-top desktop hero shot
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Runtime.evaluate", { expression: `window.scrollTo(0, 0);` });
    await sleep(250);
    const desktopMetricsRes = await cdp.send("Runtime.evaluate", {
      expression: `JSON.stringify({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth
      })`,
      returnByValue: true,
    });
    const desktopOverflow = JSON.parse(desktopMetricsRes.result.value);
    const heroShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    const heroPng = resolve(args.outDir, "00_desktop_1440x900_hero.png");
    writeFileSync(heroPng, Buffer.from(heroShot.data, "base64"));

    if (args.renderVideo && !args.verifyOnly) {
      renderMp4(narration, scenePngs, args.outDir, args.outVideo);
    }

    const report = {
      ok:
        consoleErrors.length === 0 &&
        pageErrors.length === 0 &&
        layoutMetrics.scrollWidth <= layoutMetrics.clientWidth &&
        desktopOverflow.scrollWidth <= desktopOverflow.clientWidth,
      consoleErrors,
      pageErrors,
      layout1280x720: layoutMetrics,
      layout1440x900: desktopOverflow,
      interactiveState,
      screenshots: [heroPng, ...scenePngs],
      videoRendered: args.renderVideo && !args.verifyOnly ? args.outVideo : null,
    };

    writeFileSync(resolve(args.outDir, "verify_report.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } finally {
    cdp.close();
    await new Promise((r) => server.close(r));
  }
}

main().catch((err) => {
  console.error("record_demo error:", err);
  process.exit(1);
});

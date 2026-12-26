// sim/ui/liveServer.ts — Zero-dependency HTTP + SSE Live Cameras Dashboard
// matching the multi-worker grid UI (1..N toggles, Open all, Close all, Big, Close).

import { createServer, type Server, type ServerResponse } from "node:http";
import type { CameraFrame } from "../visuals/renderer.ts";

export interface LiveCameraServer {
  url: string;
  port: number;
  pushFrame(frame: CameraFrame): void;
  updateProgress(done: number, total: number, ratePerMin: number): void;
  close(): Promise<void>;
}

function buildDashboardHtml(workerCount: number, totalRuns: number): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Screeps Sim Lab — Live Cameras</title>
<style>
  :root {
    --bg: #0b0f14;
    --card: #121821;
    --border: #232d3b;
    --text: #e2e8f0;
    --muted: #8b9bb0;
    --blue: #38bdf8;
    --red: #ef4444;
    --green: #22c55e;
    --amber: #f59e0b;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;
    background: var(--bg); color: var(--text);
  }
  header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 12px 18px; border-bottom: 1px solid var(--border); background: #0e131a;
    position: sticky; top: 0; z-index: 10;
  }
  .brand { display: flex; align-items: baseline; gap: 12px; }
  .brand h1 { margin: 0; font-size: 16px; font-weight: 700; }
  .stats { font-size: 13px; color: var(--muted); }
  .controls { display: flex; gap: 6px; flex-wrap: wrap; }
  button {
    background: #18202c; color: var(--text); border: 1px solid var(--border);
    border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer;
  }
  button:hover { background: #222e3f; }
  button.active { border-color: var(--blue); color: var(--blue); }
  .grid {
    display: grid; grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
    gap: 12px; padding: 14px;
  }
  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: 10px;
    overflow: hidden; display: flex; flex-direction: column;
  }
  .card.hidden { display: none; }
  .card.big {
    position: fixed; inset: 24px; z-index: 50; max-width: 920px; margin: auto;
    box-shadow: 0 24px 80px rgba(0,0,0,0.8);
  }
  .card-head {
    display: flex; justify-content: space-between; gap: 8px;
    padding: 10px 12px 6px; align-items: flex-start;
  }
  .card-title { font-size: 13px; font-weight: 700; line-height: 1.3; }
  .card-title .c-blue { color: var(--blue); }
  .card-title .c-red { color: var(--red); }
  .card-title .c-green { color: var(--green); }
  .card-sub { font-size: 11px; color: var(--muted); margin-top: 2px; }
  .card-actions { display: flex; gap: 4px; flex-shrink: 0; }
  .canvas-wrap { padding: 4px 12px; flex: 1; display: flex; justify-content: center; align-items: center; }
  canvas { width: 100%; height: auto; aspect-ratio: 1 / 1; border-radius: 6px; background: #1c242f; image-rendering: pixelated; }
  .card.big canvas { max-height: calc(100vh - 160px); width: auto; }
  .card-foot { padding: 6px 12px 10px; font-size: 12px; color: var(--muted); font-family: ui-monospace, monospace; }
</style>
</head>
<body>
<header>
  <div class="brand">
    <h1>Live cameras</h1>
    <span class="stats" id="progressText">0 of ${totalRuns} fights done, 0 per minute</span>
  </div>
  <div class="controls" id="workerControls"></div>
</header>
<div class="grid" id="grid"></div>
<script>
const WORKER_COUNT = ${workerCount};
const state = { frames: {}, visible: {}, big: null };
const grid = document.getElementById("grid");
const controls = document.getElementById("workerControls");
const progressText = document.getElementById("progressText");

function esc(s) {
  return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
}

function colorizeTitle(text) {
  return esc(text)
    .replace(/you are BLUE/g, '<span class="c-blue">you are BLUE</span>')
    .replace(/\\bred\\b/g, '<span class="c-red">red</span>')
    .replace(/with ([A-Za-z0-9_]+)/g, 'with <span class="c-green">$1</span>');
}

function ownerColor(o) {
  if (o === "blue") return "#38bdf8";
  if (o === "green") return "#22c55e";
  if (o === "Source Keeper") return "#f97316";
  if (o === "red" || o === "Invader") return "#ef4444";
  return "#94a3b8";
}

function initCards() {
  for (let i = 1; i <= WORKER_COUNT; i++) {
    state.visible[i] = true;
    const btn = document.createElement("button");
    btn.textContent = String(i);
    btn.className = "active";
    btn.id = "wbtn-" + i;
    btn.onclick = () => {
      state.visible[i] = !state.visible[i];
      syncVisibility();
    };
    controls.appendChild(btn);

    const card = document.createElement("div");
    card.className = "card";
    card.id = "card-" + i;
    card.innerHTML = \`
      <div class="card-head">
        <div>
          <div class="card-title" id="title-\${i}">Worker \${i}: waiting for scenario...</div>
          <div class="card-sub" id="sub-\${i}">Idle</div>
        </div>
        <div class="card-actions">
          <button onclick="toggleBig(\${i})">Big</button>
          <button onclick="closeCard(\${i})">Close</button>
        </div>
      </div>
      <div class="canvas-wrap"><canvas id="canvas-\${i}" width="500" height="500"></canvas></div>
      <div class="card-foot" id="foot-\${i}">Tick 0 | awaiting frames</div>
    \`;
    grid.appendChild(card);
  }
  const openAll = document.createElement("button");
  openAll.textContent = "Open all";
  openAll.onclick = () => { for (let i = 1; i <= WORKER_COUNT; i++) state.visible[i] = true; syncVisibility(); };
  const closeAll = document.createElement("button");
  closeAll.textContent = "Close all";
  closeAll.onclick = () => { for (let i = 1; i <= WORKER_COUNT; i++) state.visible[i] = false; state.big = null; syncVisibility(); };
  controls.appendChild(openAll);
  controls.appendChild(closeAll);
}

window.toggleBig = (i) => {
  state.big = state.big === i ? null : i;
  syncVisibility();
};
window.closeCard = (i) => {
  state.visible[i] = false;
  if (state.big === i) state.big = null;
  syncVisibility();
};

function syncVisibility() {
  for (let i = 1; i <= WORKER_COUNT; i++) {
    const card = document.getElementById("card-" + i);
    const btn = document.getElementById("wbtn-" + i);
    card.classList.toggle("hidden", !state.visible[i]);
    card.classList.toggle("big", state.big === i);
    btn.classList.toggle("active", Boolean(state.visible[i]));
  }
}

function drawFrame(frame) {
  const id = frame.workerId;
  const title = document.getElementById("title-" + id);
  const sub = document.getElementById("sub-" + id);
  const foot = document.getElementById("foot-" + id);
  const canvas = document.getElementById("canvas-" + id);
  if (!canvas) return;

  title.innerHTML = colorizeTitle(frame.title);
  sub.textContent = frame.subtitle;
  foot.textContent = frame.statusText;

  const ctx = canvas.getContext("2d");
  const ts = 10;
  ctx.fillStyle = "#1c242f";
  ctx.fillRect(0, 0, 500, 500);

  for (let y = 0; y < 50; y++) {
    for (let x = 0; x < 50; x++) {
      const ch = frame.terrainEncoded.charCodeAt(y * 50 + x) - 48;
      if (ch & 1) { ctx.fillStyle = "#0c1015"; ctx.fillRect(x * ts, y * ts, ts, ts); }
      else if (ch & 2) { ctx.fillStyle = "#233329"; ctx.fillRect(x * ts, y * ts, ts, ts); }
    }
  }
  for (const s of frame.sources || []) {
    ctx.fillStyle = "#f59e0b";
    ctx.beginPath(); ctx.arc((s.x + 0.5) * ts, (s.y + 0.5) * ts, 4, 0, Math.PI * 2); ctx.fill();
  }
  for (const s of frame.structures || []) {
    const px = s.x * ts, py = s.y * ts, col = ownerColor(s.o);
    if (s.t === "road") { ctx.fillStyle = "rgba(71,85,105,0.45)"; ctx.fillRect(px + 2, py + 2, 6, 6); }
    else if (s.t === "constructedWall") { ctx.fillStyle = "#334155"; ctx.fillRect(px, py, ts, ts); }
    else if (s.t === "rampart") { ctx.fillStyle = col + "33"; ctx.fillRect(px, py, ts, ts); ctx.strokeStyle = col; ctx.strokeRect(px + 0.5, py + 0.5, ts - 1, ts - 1); }
    else if (s.t === "spawn") { ctx.fillStyle = col; ctx.beginPath(); ctx.arc(px + 5, py + 5, 4.5, 0, Math.PI * 2); ctx.fill(); ctx.strokeStyle = "#fff"; ctx.stroke(); }
    else if (s.t === "tower" || s.t === "storage" || s.t === "terminal") { ctx.fillStyle = col; ctx.fillRect(px + 1, py + 1, 8, 8); }
    else { ctx.fillStyle = col; ctx.beginPath(); ctx.arc(px + 5, py + 5, 2.8, 0, Math.PI * 2); ctx.fill(); }
  }
  for (const b of frame.beams || []) {
    ctx.strokeStyle = b.kind.includes("heal") ? "#4ade80" : b.kind.includes("repair") ? "#fbbf24" : "#f87171";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo((b.fromX + 0.5) * ts, (b.fromY + 0.5) * ts);
    ctx.lineTo((b.toX + 0.5) * ts, (b.toY + 0.5) * ts);
    ctx.stroke();
  }
  ctx.font = "bold 7px monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const c of frame.creeps || []) {
    const cx = (c.x + 0.5) * ts, cy = (c.y + 0.5) * ts;
    ctx.fillStyle = ownerColor(c.o);
    ctx.beginPath(); ctx.arc(cx, cy, 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "#fff"; ctx.lineWidth = 0.8; ctx.stroke();
    ctx.fillStyle = "#0f172a";
    ctx.fillText(c.lbl, cx, cy + 0.5);
  }
}

initCards();
const es = new EventSource("/api/events");
es.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.type === "frame") drawFrame(msg.frame);
  else if (msg.type === "progress") {
    progressText.textContent = \`\${msg.done} of \${msg.total} fights done, \${msg.ratePerMin} per minute\`;
  }
};
</script>
</body>
</html>`;
}

export async function startLiveCameraServer(opts: {
  port?: number;
  host?: string;
  workerCount: number;
  totalRuns: number;
}): Promise<LiveCameraServer> {
  const host = opts.host ?? "127.0.0.1";
  const latestFrames = new Map<number, CameraFrame>();
  let progress = { done: 0, total: opts.totalRuns, ratePerMin: 0 };
  const clients = new Set<ServerResponse>();
  const html = buildDashboardHtml(opts.workerCount, opts.totalRuns);

  const broadcast = (payload: Record<string, any>) => {
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of clients) {
      try {
        res.write(data);
      } catch {
        clients.delete(res);
      }
    }
  };

  const server: Server = createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (urlPath === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    if (urlPath === "/api/state") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          progress,
          workerCount: opts.workerCount,
          frames: Object.fromEntries(latestFrames.entries()),
        }),
      );
      return;
    }
    if (urlPath === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.flushHeaders?.();
      clients.add(res);
      res.write(`data: ${JSON.stringify({ type: "progress", ...progress })}\n\n`);
      for (const frame of latestFrames.values()) {
        res.write(`data: ${JSON.stringify({ type: "frame", frame })}\n\n`);
      }
      req.on("close", () => clients.delete(res));
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });

  await new Promise<void>((resolve) => {
    server.listen(opts.port ?? 4321, host, () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : opts.port ?? 4321;

  return {
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    pushFrame(frame: CameraFrame) {
      latestFrames.set(frame.workerId, frame);
      broadcast({ type: "frame", frame });
    },
    updateProgress(done: number, total: number, ratePerMin: number) {
      progress = { done, total, ratePerMin };
      broadcast({ type: "progress", ...progress });
    },
    close() {
      for (const res of clients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      clients.clear();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

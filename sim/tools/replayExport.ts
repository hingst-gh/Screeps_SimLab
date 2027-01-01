// sim/tools/replayExport.ts — Exports a recorded replay (.jsonl or .jsonl.gz) into one
// self-contained HTML file using sim/ui/replay.html with zero external requests.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { loadReplayFile } from "../runner/recorder.ts";

export interface ReplayExportOptions {
  outDir?: string;
  outPath?: string;
  title?: string;
}

export interface ReplayExportResult {
  inputPath: string;
  outPath: string;
  title: string;
  bytesWritten: number;
  ticksRecorded: number;
  rooms: string[];
  scenarioName: string;
  encoding: "gzip-base64";
}

const EMBED_PLACEHOLDER = "<!-- __SIMLAB_EMBEDDED_REPLAY__ -->";
const TEMPLATE_PATH = fileURLToPath(new URL("../ui/replay.html", import.meta.url));

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeJsonForScript(json: string): string {
  return json
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function deriveStem(fileName: string): string {
  if (fileName.toLowerCase().endsWith(".jsonl.gz")) return fileName.slice(0, -9);
  if (fileName.toLowerCase().endsWith(".jsonl")) return fileName.slice(0, -6);
  if (fileName.toLowerCase().endsWith(".gz")) return fileName.slice(0, -3);
  const ext = extname(fileName);
  return ext ? fileName.slice(0, -ext.length) : fileName;
}

function resolveOutPath(absInput: string, opts: ReplayExportOptions): string {
  const stem = deriveStem(basename(absInput)) || "replay";
  if (opts.outPath) {
    const absOut = resolve(opts.outPath);
    if (existsSync(absOut) && statSync(absOut).isDirectory()) {
      return join(absOut, `${stem}.html`);
    }
    return absOut;
  }
  if (opts.outDir) {
    const absTarget = resolve(opts.outDir);
    if ((!existsSync(absTarget) || !statSync(absTarget).isDirectory()) && /\.html?$/i.test(absTarget)) {
      return absTarget;
    }
    return join(absTarget, `${stem}.html`);
  }
  throw new Error("Replay export requires --out <DIR|FILE.html>.");
}

export function exportReplayHtml(replayPath: string, opts: ReplayExportOptions): ReplayExportResult {
  const absInput = resolve(replayPath);
  if (!existsSync(absInput) || !statSync(absInput).isFile()) {
    throw new Error(`Replay file not found: ${absInput}`);
  }
  const absOut = resolveOutPath(absInput, opts);

  // Validate replay structure before embedding.
  const loaded = loadReplayFile(absInput);

  // Re-pack into a single clean gzip member so Chromium DecompressionStream always succeeds.
  const rawBytes = readFileSync(absInput);
  const isGzip = rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b;
  const plainBytes = isGzip ? gunzipSync(rawBytes) : rawBytes;
  const gzipBytes = gzipSync(plainBytes, { level: 9 });
  const gzipBase64 = gzipBytes.toString("base64");

  const template = readFileSync(TEMPLATE_PATH, "utf8");
  if (!template.includes(EMBED_PLACEHOLDER)) {
    throw new Error(`Replay viewer template is missing placeholder '${EMBED_PLACEHOLDER}'`);
  }

  const scenarioName = loaded.header.scenario || "replay";
  const variant = loaded.header.variantLabel ? ` (${loaded.header.variantLabel})` : "";
  const title = opts.title ?? `Sim Lab Replay — ${scenarioName}${variant}`;

  const payload = {
    encoding: "gzip-base64" as const,
    fileName: basename(absInput),
    data: gzipBase64,
  };
  const safeJson = escapeJsonForScript(JSON.stringify(payload));
  const embedTag = `<script id="embeddedReplay" type="application/json">${safeJson}</script>`;

  // Always use replacer functions so `$` sequences inside titles or data cannot expand.
  const safeTitle = escapeHtml(title);
  const html = template
    .replace(/<title>[\s\S]*?<\/title>/, () => `<title>${safeTitle}</title>`)
    .replace(EMBED_PLACEHOLDER, () => embedTag);

  const outParent = dirname(absOut);
  if (!existsSync(outParent)) mkdirSync(outParent, { recursive: true });
  writeFileSync(absOut, html, "utf8");

  return {
    inputPath: absInput,
    outPath: absOut,
    title,
    bytesWritten: Buffer.byteLength(html, "utf8"),
    ticksRecorded: loaded.frames.length,
    rooms: Array.isArray(loaded.header.rooms) ? [...loaded.header.rooms] : [],
    scenarioName,
    encoding: "gzip-base64",
  };
}

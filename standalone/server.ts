// Pixel Agents standalone server — Bun HTTP + WebSocket, no VS Code required.
// Serves dist/webview/ and replicates the extension's external agent scanning.
import { serve } from "bun";
import type { ServerWebSocket } from "bun";
import fs from "fs";
import path from "path";
import os from "os";
import { PNG } from "pngjs";

import {
  EXTERNAL_SCAN_INTERVAL_MS, EXTERNAL_ACTIVE_THRESHOLD_MS,
  EXTERNAL_STALE_TIMEOUT_MS, EXTERNAL_STALE_CHECK_INTERVAL_MS,
  FILE_WATCHER_POLL_INTERVAL_MS,
  PNG_ALPHA_THRESHOLD, WALL_PIECE_WIDTH, WALL_PIECE_HEIGHT,
  WALL_GRID_COLS, WALL_BITMASK_COUNT, FLOOR_PATTERN_COUNT, FLOOR_TILE_SIZE,
  CHARACTER_DIRECTIONS, CHAR_FRAME_W, CHAR_FRAME_H, CHAR_FRAMES_PER_ROW, CHAR_COUNT,
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore — resolved at Bun runtime
} from "../src/constants.js";
import {
  cancelWaitingTimer, cancelPermissionTimer,
  startWaitingTimer, startPermissionTimer, clearAgentActivity,
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore
} from "../src/timerManager.js";
import {
  processTranscriptLine, PERMISSION_EXEMPT_TOOLS,
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore
} from "../src/transcriptParser.js";
import { readLayoutFromFile, writeLayoutToFile,
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore
} from "../src/layoutPersistence.js";

const PORT = 3247;
const DIST_DIR = path.join(import.meta.dir, "../dist/webview");
const PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");
const ASSETS_ROOT = path.join(import.meta.dir, "..");

// ── Agent state ────────────────────────────────────────────────────────────

interface AgentState {
  id: number;
  terminalRef: null;
  projectDir: string;
  jsonlFile: string;
  fileOffset: number;
  lineBuffer: string;
  activeToolIds: Set<string>;
  activeToolStatuses: Map<string, string>;
  activeToolNames: Map<string, string>;
  activeSubagentToolIds: Map<string, Set<string>>;
  activeSubagentToolNames: Map<string, Map<string, string>>;
  isWaiting: boolean;
  permissionSent: boolean;
  hadToolsInTurn: boolean;
  isExternal: true;
  isTmux: false;
  tmuxSessionName: null;
  tmuxWindowName: null;
  lastDataTimestamp: number;
}

const agents = new Map<number, AgentState>();
const fileWatchers = new Map<number, fs.FSWatcher>();
const pollingTimers = new Map<number, ReturnType<typeof setInterval>>();
const waitingTimers = new Map<number, ReturnType<typeof setTimeout>>();
const permissionTimers = new Map<number, ReturnType<typeof setTimeout>>();
const nextAgentId = { current: 1 };

// ── Broadcaster ────────────────────────────────────────────────────────────

const clients = new Set<ServerWebSocket<unknown>>();

function broadcast(msg: unknown): void {
  const data = JSON.stringify(msg);
  for (const ws of clients) ws.send(data);
}

// Shim satisfies vscode.Webview at runtime (Bun strips types)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const webviewShim: any = { postMessage: broadcast };

// ── File watching ──────────────────────────────────────────────────────────

function startFileWatching(agentId: number, filePath: string): void {
  try {
    const watcher = fs.watch(filePath, () => readNewLines(agentId));
    fileWatchers.set(agentId, watcher);
  } catch { /* fs.watch can fail — polling backup covers it */ }

  const interval = setInterval(() => {
    if (!agents.has(agentId)) { clearInterval(interval); return; }
    readNewLines(agentId);
  }, FILE_WATCHER_POLL_INTERVAL_MS);
  pollingTimers.set(agentId, interval);
}

function readNewLines(agentId: number): void {
  const agent = agents.get(agentId);
  if (!agent) return;
  try {
    const stat = fs.statSync(agent.jsonlFile);
    if (stat.size <= agent.fileOffset) return;

    const buf = Buffer.alloc(stat.size - agent.fileOffset);
    const fd = fs.openSync(agent.jsonlFile, "r");
    fs.readSync(fd, buf, 0, buf.length, agent.fileOffset);
    fs.closeSync(fd);
    agent.fileOffset = stat.size;

    const text = agent.lineBuffer + buf.toString("utf-8");
    const lines = text.split("\n");
    agent.lineBuffer = lines.pop() || "";

    const hasLines = lines.some((l: string) => l.trim());
    if (hasLines) {
      agent.lastDataTimestamp = Date.now();
      cancelWaitingTimer(agentId, waitingTimers);
      cancelPermissionTimer(agentId, permissionTimers);
      if (agent.permissionSent) {
        agent.permissionSent = false;
        broadcast({ type: "agentToolPermissionClear", id: agentId });
      }
    }
    for (const line of lines) {
      if (!line.trim()) continue;
      processTranscriptLine(agentId, line, agents, waitingTimers, permissionTimers, webviewShim);
    }
  } catch { /* ignore read errors */ }
}

// ── External agent scanning ────────────────────────────────────────────────

function isFileTracked(filePath: string): boolean {
  for (const a of agents.values()) if (a.jsonlFile === filePath) return true;
  return false;
}

function scanProjectDir(projectDir: string): void {
  let files: string[];
  try {
    files = fs.readdirSync(projectDir)
      .filter((f: string) => f.endsWith(".jsonl"))
      .map((f: string) => path.join(projectDir, f));
  } catch { return; }

  const now = Date.now();
  for (const file of files) {
    if (isFileTracked(file)) continue;
    try {
      const stat = fs.statSync(file);
      if (now - stat.mtimeMs > EXTERNAL_ACTIVE_THRESHOLD_MS) continue;
    } catch { continue; }

    const id = nextAgentId.current++;
    const agent: AgentState = {
      id, terminalRef: null, projectDir, jsonlFile: file,
      fileOffset: 0, lineBuffer: "",
      activeToolIds: new Set(), activeToolStatuses: new Map(),
      activeToolNames: new Map(), activeSubagentToolIds: new Map(),
      activeSubagentToolNames: new Map(),
      isWaiting: false, permissionSent: false, hadToolsInTurn: false,
      isExternal: true, isTmux: false, tmuxSessionName: null, tmuxWindowName: null,
      lastDataTimestamp: now,
    };
    agents.set(id, agent);
    console.log(`[standalone] agent ${id}: ${path.basename(file)}`);
    broadcast({ type: "agentCreated", id, isExternal: true });
    startFileWatching(id, file);
    readNewLines(id);
  }
}

function startScanning(): ReturnType<typeof setInterval> {
  return setInterval(() => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }); }
    catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) scanProjectDir(path.join(PROJECTS_DIR, e.name));
    }
  }, EXTERNAL_SCAN_INTERVAL_MS);
}

function startStaleCheck(): ReturnType<typeof setInterval> {
  return setInterval(() => {
    const now = Date.now();
    for (const [id, agent] of agents) {
      let mtime = 0;
      let exists = false;
      try { mtime = fs.statSync(agent.jsonlFile).mtimeMs; exists = true; } catch { /* deleted */ }
      if (!exists || (now - mtime > EXTERNAL_STALE_TIMEOUT_MS && now - agent.lastDataTimestamp > EXTERNAL_STALE_TIMEOUT_MS)) {
        removeAgent(id);
      }
    }
  }, EXTERNAL_STALE_CHECK_INTERVAL_MS);
}

function removeAgent(id: number): void {
  fileWatchers.get(id)?.close(); fileWatchers.delete(id);
  const pt = pollingTimers.get(id); if (pt) clearInterval(pt); pollingTimers.delete(id);
  cancelWaitingTimer(id, waitingTimers);
  cancelPermissionTimer(id, permissionTimers);
  const agent = agents.get(id);
  if (agent) clearAgentActivity(agent, id, permissionTimers, webviewShim);
  agents.delete(id);
  broadcast({ type: "agentClosed", id });
  console.log(`[standalone] removed stale agent ${id}`);
}

// ── Asset loading ──────────────────────────────────────────────────────────

function pngToSprite(buf: Buffer, w: number, h: number): string[][] {
  const png = PNG.sync.read(buf);
  const sprite: string[][] = [];
  for (let y = 0; y < h; y++) {
    const row: string[] = [];
    for (let x = 0; x < w; x++) {
      const i = (y * png.width + x) * 4;
      if (png.data[i + 3] < PNG_ALPHA_THRESHOLD) { row.push(""); continue; }
      row.push(`#${png.data[i].toString(16).padStart(2, "0")}${png.data[i + 1].toString(16).padStart(2, "0")}${png.data[i + 2].toString(16).padStart(2, "0")}`.toUpperCase());
    }
    sprite.push(row);
  }
  return sprite;
}

async function loadAssets() {
  const catalogPath = path.join(ASSETS_ROOT, "assets", "furniture", "furniture-catalog.json");
  let catalog: unknown[] = [], sprites: Record<string, string[][]> = {};
  if (fs.existsSync(catalogPath)) {
    const data = JSON.parse(fs.readFileSync(catalogPath, "utf-8"));
    catalog = data.assets || [];
    for (const asset of catalog as Array<{ id: string; file: string; width: number; height: number }>) {
      const p = path.join(ASSETS_ROOT, asset.file.startsWith("assets/") ? asset.file : `assets/${asset.file}`);
      if (fs.existsSync(p)) sprites[asset.id] = pngToSprite(fs.readFileSync(p), asset.width, asset.height);
    }
  }

  let wallSprites: string[][][] = [];
  const wallPath = path.join(ASSETS_ROOT, "assets", "walls.png");
  if (fs.existsSync(wallPath)) {
    const png = PNG.sync.read(fs.readFileSync(wallPath));
    for (let m = 0; m < WALL_BITMASK_COUNT; m++) {
      const ox = (m % WALL_GRID_COLS) * WALL_PIECE_WIDTH, oy = Math.floor(m / WALL_GRID_COLS) * WALL_PIECE_HEIGHT;
      const s: string[][] = [];
      for (let r = 0; r < WALL_PIECE_HEIGHT; r++) {
        const row: string[] = [];
        for (let c = 0; c < WALL_PIECE_WIDTH; c++) {
          const i = ((oy + r) * png.width + ox + c) * 4;
          if (png.data[i + 3] < PNG_ALPHA_THRESHOLD) { row.push(""); continue; }
          row.push(`#${png.data[i].toString(16).padStart(2, "0")}${png.data[i + 1].toString(16).padStart(2, "0")}${png.data[i + 2].toString(16).padStart(2, "0")}`.toUpperCase());
        }
        s.push(row);
      }
      wallSprites.push(s);
    }
  }

  let floorSprites: string[][][] = [];
  const floorPath = path.join(ASSETS_ROOT, "assets", "floors.png");
  if (fs.existsSync(floorPath)) {
    const png = PNG.sync.read(fs.readFileSync(floorPath));
    for (let t = 0; t < FLOOR_PATTERN_COUNT; t++) {
      const s: string[][] = [];
      for (let y = 0; y < FLOOR_TILE_SIZE; y++) {
        const row: string[] = [];
        for (let x = 0; x < FLOOR_TILE_SIZE; x++) {
          const i = (y * png.width + t * FLOOR_TILE_SIZE + x) * 4;
          if (png.data[i + 3] < PNG_ALPHA_THRESHOLD) { row.push(""); continue; }
          row.push(`#${png.data[i].toString(16).padStart(2, "0")}${png.data[i + 1].toString(16).padStart(2, "0")}${png.data[i + 2].toString(16).padStart(2, "0")}`.toUpperCase());
        }
        s.push(row);
      }
      floorSprites.push(s);
    }
  }

  let characters: unknown[] = [];
  const charDir = path.join(ASSETS_ROOT, "assets", "characters");
  if (fs.existsSync(charDir)) {
    for (let ci = 0; ci < CHAR_COUNT; ci++) {
      const fp = path.join(charDir, `char_${ci}.png`);
      if (!fs.existsSync(fp)) break;
      const png = PNG.sync.read(fs.readFileSync(fp));
      const charData: Record<string, string[][][]> = {};
      for (let di = 0; di < CHARACTER_DIRECTIONS.length; di++) {
        const dir = CHARACTER_DIRECTIONS[di];
        const frames: string[][][] = [];
        for (let f = 0; f < CHAR_FRAMES_PER_ROW; f++) {
          const s: string[][] = [];
          for (let y = 0; y < CHAR_FRAME_H; y++) {
            const row: string[] = [];
            for (let x = 0; x < CHAR_FRAME_W; x++) {
              const i = ((di * CHAR_FRAME_H + y) * png.width + f * CHAR_FRAME_W + x) * 4;
              if (png.data[i + 3] < PNG_ALPHA_THRESHOLD) { row.push(""); continue; }
              row.push(`#${png.data[i].toString(16).padStart(2, "0")}${png.data[i + 1].toString(16).padStart(2, "0")}${png.data[i + 2].toString(16).padStart(2, "0")}`.toUpperCase());
            }
            s.push(row);
          }
          frames.push(s);
        }
        charData[dir] = frames;
      }
      characters.push(charData);
    }
  }

  return { catalog, sprites, wallSprites, floorSprites, characters };
}

// ── WebSocket handlers ─────────────────────────────────────────────────────

let cachedAssets: Awaited<ReturnType<typeof loadAssets>> | null = null;

function sendInitialState(ws: ServerWebSocket<unknown>): void {
  ws.send(JSON.stringify({ type: "settingsLoaded", soundEnabled: true, externalAgentsEnabled: true, useTmux: true }));
  if (cachedAssets) {
    ws.send(JSON.stringify({ type: "characterSpritesLoaded", characters: cachedAssets.characters }));
    ws.send(JSON.stringify({ type: "floorTilesLoaded", sprites: cachedAssets.floorSprites }));
    ws.send(JSON.stringify({ type: "wallTilesLoaded", sprites: cachedAssets.wallSprites }));
    ws.send(JSON.stringify({ type: "furnitureAssetsLoaded", catalog: cachedAssets.catalog, sprites: cachedAssets.sprites }));
  }
  const layout = readLayoutFromFile();
  ws.send(JSON.stringify({ type: "layoutLoaded", layout }));

  const agentIds: number[] = [], externalIds: number[] = [];
  for (const [id, a] of agents) { agentIds.push(id); if (a.isExternal) externalIds.push(id); }
  ws.send(JSON.stringify({ type: "existingAgents", agents: agentIds.sort((a, b) => a - b), externalIds, agentMeta: {} }));
}

// ── MIME types ─────────────────────────────────────────────────────────────

const MIME: Record<string, string> = {
  ".html": "text/html", ".js": "application/javascript", ".css": "text/css",
  ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json",
  ".ttf": "font/ttf", ".woff": "font/woff", ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

// ── Server ─────────────────────────────────────────────────────────────────

async function main() {
  console.log("[standalone] Loading assets...");
  cachedAssets = await loadAssets();
  console.log(`[standalone] Assets ready — ${cachedAssets.catalog.length} furniture, ${cachedAssets.characters.length} characters`);

  startScanning();
  startStaleCheck();

  serve({
    port: PORT,
    fetch(req, server) {
      if (server.upgrade(req)) return undefined;

      const url = new URL(req.url);
      let filePath = url.pathname === "/" ? "/index.html" : url.pathname;
      filePath = path.join(DIST_DIR, filePath);

      if (!fs.existsSync(filePath)) {
        // SPA fallback
        filePath = path.join(DIST_DIR, "index.html");
      }
      const ext = path.extname(filePath);
      const mime = MIME[ext] ?? "application/octet-stream";
      return new Response(Bun.file(filePath), { headers: { "Content-Type": mime } });
    },
    websocket: {
      open(ws) {
        clients.add(ws);
        console.log(`[standalone] WS connected (${clients.size} total)`);
        sendInitialState(ws);
      },
      message(_ws, data) {
        try {
          const msg = JSON.parse(data as string) as { type: string; layout?: unknown };
          if (msg.type === "saveLayout" && msg.layout) {
            writeLayoutToFile(msg.layout as Record<string, unknown>);
          }
        } catch { /* ignore malformed */ }
      },
      close(ws) {
        clients.delete(ws);
        console.log(`[standalone] WS disconnected (${clients.size} total)`);
      },
    },
  });

  console.log(`[standalone] Pixel Agents running at http://localhost:${PORT}`);
}

main().catch(console.error);

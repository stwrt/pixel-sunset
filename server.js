// pixelboard — a shared pixel canvas over WebSockets.
//
// A long-lived Node service: one process owns the canvas (a 96×54 grid of
// palette indices, in memory) and every browser connects to the same process,
// so a paint from one client fans out to all of them with no backplane.
//
// HTTP serves the single-page frontend (public/index.html, no build step);
// the /ws path upgrades to a WebSocket carrying a tiny JSON protocol
// (see README.md). The grid is seeded at boot with a pre-drawn sunset scene
// so the first visitor sees art, not a blank board.

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = process.env.PORT || 3000;

// ---------------------------------------------------------------------------
// Board state

const W = 96;
const H = 54;

// Sweetie-16 palette (indices are what travels on the wire).
const PALETTE = [
  '#1a1c2c', '#5d275d', '#b13e53', '#ef7d57',
  '#ffcd75', '#a7f070', '#38b764', '#257179',
  '#29366f', '#3b5dc9', '#41a6f6', '#73eff7',
  '#f4f4f4', '#94b0c2', '#566c86', '#333c57',
];

const grid = new Uint8Array(W * H);
seedGrid(grid);

// ---------------------------------------------------------------------------
// Seed art: a sunset over water — banded sky, glowing sun, glittering
// reflection, a sailboat, and a few birds. Deterministic (fixed PRNG seed),
// so every fresh boot draws the same scene.

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedGrid(g) {
  const rnd = mulberry32(0x50414c);
  const set = (x, y, c) => {
    if (x >= 0 && x < W && y >= 0 && y < H) g[y * W + x] = c;
  };

  const HOR = 32; // horizon row: sky above, water below

  // Sky: night — near-black overhead, indigo, then plum at the horizon.
  const skyBand = (y) => (y < 15 ? 0 : y < 22 ? 8 : 1);
  for (let y = 0; y < HOR; y++) for (let x = 0; x < W; x++) set(x, y, skyBand(y));

  // Soften band edges with an ordered checker dither on the row above each
  // boundary — reads as a smooth gradient step, not noise.
  for (const yE of [9, 15, 22]) {
    for (let x = 0; x < W; x++) {
      if (x % 2 === 0) set(x, yE - 1, skyBand(yE));
    }
  }

  // A few early stars up in the indigo.
  for (let i = 0; i < 16; i++) {
    const x = Math.floor(rnd() * W);
    const y = Math.floor(rnd() * 7);
    set(x, y, rnd() < 0.25 ? 12 : 13);
  }

  // Thin cloud streaks, one shade darker than their band, dithered ends.
  const streak = (x0, y, len, c) => {
    for (let i = 0; i < len; i++) {
      const x = x0 + i;
      const edge = i === 0 || i === len - 1;
      if (!edge || (x + y) % 2 === 0) set(x, y, c);
    }
  };
  streak(7, 17, 20, 1);
  streak(11, 18, 10, 1);
  streak(58, 19, 16, 1);
  streak(18, 25, 24, 2);
  streak(24, 26, 12, 2);
  streak(64, 27, 15, 2);

  // The sun: a half-disc melting into the horizon, white core, yellow body,
  // dithered glow. dy is stretched so it reads as a wide setting sun.
  for (let y = 23; y < HOR; y++) {
    for (let x = 38; x <= 58; x++) {
      const dx = x - 48;
      const dy = (y - 31) * 1.25;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d <= 2.6) set(x, y, 12);
      else if (d <= 5.2) set(x, y, 4);
      else if (d <= 7 && (x + y) % 2 === 0) set(x, y, 4);
    }
  }

  // Water: three depth bands.
  for (let y = HOR; y < H; y++) {
    for (let x = 0; x < W; x++) set(x, y, y < 38 ? 9 : y < 46 ? 8 : 15);
  }

  // Sun glitter path — the classic zigzag reflection: one horizontal dash per
  // row, narrowing with depth, its center weaving left and right of the sun.
  for (let x = 42; x <= 54; x++) if (x % 8 !== 0) set(x, HOR, 4);
  for (let x = 44; x <= 52; x++) if (x % 5 !== 0) set(x, HOR + 1, 4);
  const weave = [1, -2, 2, -1, 3, -3, 2, -2, 1, -3, 3, -1, 2, -2];
  for (let y = HOR + 2; y <= HOR + 16; y++) {
    const depth = y - HOR;
    const half = Math.max(1, 5 - Math.floor(depth / 3));
    const cx = 48 + weave[(y - HOR - 2) % weave.length];
    const c = y < 40 ? 4 : 3;
    for (let x = cx - half; x <= cx + half; x++) set(x, y, c);
    if (rnd() < 0.5) set(cx + (rnd() < 0.5 ? -half - 3 : half + 3), y, c); // stray sparkle
  }
  for (let y = HOR + 17; y < H - 1; y++) {
    if (rnd() < 0.6) {
      const cx = 48 + Math.round((rnd() * 2 - 1) * 3);
      set(cx, y, 3);
      if (rnd() < 0.5) set(cx + 1, y, 3);
    }
  }

  // Ambient shimmer dashes across the rest of the water.
  for (let i = 0; i < 90; i++) {
    const y = HOR + Math.floor(rnd() * (H - HOR));
    const x = Math.floor(rnd() * W);
    const len = 2 + Math.floor(rnd() * 2);
    const c = y < 38 ? 10 : y < 46 ? 9 : 14;
    for (let j = 0; j < len; j++) set(x + j, y, c);
  }

  // A little sailboat, stage left of the glitter path.
  for (let y = 33; y <= 39; y++) set(68, y, 0); // mast
  for (let y = 33; y <= 38; y++) {
    for (let x = 69; x <= Math.min(69 + (y - 33), 73); x++) set(x, y, 12); // sail
  }
  for (let x = 65; x <= 72; x++) set(x, 40, 0); // hull
  for (let x = 66; x <= 71; x++) set(x, 41, 0);
  for (let x = 66; x <= 71; x += 2) set(x, 43, 15); // faint reflection

  // Birds.
  const bird = (x, y) => {
    set(x - 2, y, 0);
    set(x - 1, y - 1, 0);
    set(x + 1, y - 1, 0);
    set(x + 2, y, 0);
  };
  bird(24, 8);
  bird(31, 11);
  bird(17, 13);
}

// ---------------------------------------------------------------------------
// HTTP: serve the frontend.

const PAGE = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' });
    res.end();
    return;
  }
  const url = req.url.split('?')[0];
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

// ---------------------------------------------------------------------------
// WebSocket: snapshot on connect, paint fan-out, online count, rate limit.

const wss = new WebSocketServer({ server, path: '/ws' });

// Token bucket per connection: refills at PAINT_RATE/sec, small burst headroom
// so a fast drag isn't clipped — but a script can't wipe the board instantly.
const PAINT_RATE = 60;
const PAINT_BURST = 90;

function takeToken(ws) {
  const now = Date.now();
  ws.tokens = Math.min(PAINT_BURST, ws.tokens + ((now - ws.lastRefill) / 1000) * PAINT_RATE);
  ws.lastRefill = now;
  if (ws.tokens < 1) return false;
  ws.tokens -= 1;
  return true;
}

function onlineCount() {
  let n = 0;
  for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) n++;
  return n;
}

function broadcast(str) {
  for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(str);
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.tokens = PAINT_BURST;
  ws.lastRefill = Date.now();
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('error', () => ws.terminate());

  ws.send(
    JSON.stringify({
      type: 'snapshot',
      w: W,
      h: H,
      palette: PALETTE,
      grid: Buffer.from(grid.buffer, grid.byteOffset, grid.byteLength).toString('base64'),
      online: onlineCount(),
    })
  );
  broadcast(JSON.stringify({ type: 'online', n: onlineCount() }));

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!msg || msg.type !== 'paint') return;
    const { x, y, c } = msg;
    if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(c)) return;
    if (x < 0 || x >= W || y < 0 || y >= H || c < 0 || c >= PALETTE.length) return;
    if (!takeToken(ws)) return;
    grid[y * W + x] = c;
    broadcast(JSON.stringify({ type: 'paint', x, y, c }));
  });

  ws.on('close', () => {
    broadcast(JSON.stringify({ type: 'online', n: onlineCount() }));
  });
});

// Heartbeat: drop connections that stop answering pings so the online count
// stays honest across silent disconnects.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
heartbeat.unref();

// Bind all interfaces (0.0.0.0) so the host runner can reach the process
// whether it runs locally or inside a microVM with its own IP.
server.listen(PORT, '0.0.0.0', () => console.log('pixelboard listening on ' + PORT));

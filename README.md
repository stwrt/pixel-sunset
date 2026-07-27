# Pixelboard

A canvas everyone paints together. One long-running Node process holds a
96×54 grid of palette indices in memory; every browser connects to it over a
WebSocket, so a paint from one client is broadcast to all of them instantly.

## Run it

```sh
npm install
node server.js          # or: PORT=3993 node server.js
```

Open http://localhost:3000. There is no build step — `public/index.html` is
served as-is.

## Files

- `server.js` — HTTP server (serves the page), WebSocket hub, grid state,
  seed-art generator, rate limiting.
- `public/index.html` — the whole frontend: canvas renderer, palette picker,
  pointer/touch painting, reconnect logic. No dependencies.

## The grid

- **Size:** 96×54 cells (16:9). Stored as a `Uint8Array` of palette indices.
- **Palette:** [Sweetie 16](https://lospec.com/palette-list/sweetie-16) —
  16 colors, indices `0–15`. The palette hex values travel in the snapshot,
  so the client never hardcodes them.
- **Persistence:** none. The grid lives in process memory and resets to the
  seed scene on restart.

## Wire protocol

JSON messages over a WebSocket at `/ws`.

Server → client:

| message | shape | when |
|---|---|---|
| `snapshot` | `{type, w, h, palette: [hex×16], grid: base64, online: n}` | on connect. `grid` is the raw `Uint8Array` (w×h bytes, row-major) base64-encoded. |
| `paint` | `{type, x, y, c}` | a cell changed (including echoes of your own paints — applying them is idempotent). |
| `online` | `{type, n}` | someone joined or left. |

Client → server:

| message | shape | notes |
|---|---|---|
| `paint` | `{type: "paint", x, y, c}` | `0 ≤ x < 96`, `0 ≤ y < 54`, `0 ≤ c < 16`, integers. Anything else is silently dropped. |

**Rate limit:** a per-connection token bucket — refills at 60 paints/sec with
a burst cap of 90 — so a fast drag feels instant but a script can't wipe the
board in one blast. Over-limit paints are dropped, not queued.

Dead connections are reaped by a 30s ping/pong heartbeat so the online count
stays honest.

## Seeding

`seedGrid()` in `server.js` draws the boot scene: a sunset over water —
banded sky with dithered edges, early stars, cloud streaks, a glowing
half-set sun, a glitter path down the water, a sailboat, and a few birds.
It uses a small deterministic PRNG (`mulberry32` with a fixed seed), so every
fresh boot produces the identical scene. To change the art, edit `seedGrid`;
to get variation per boot, seed the PRNG from `Date.now()`.

## Frontend notes

- The canvas backing store is exactly 96×54; scaling is done in CSS with
  `image-rendering: pixelated`, sized to a whole number of *device* pixels
  per cell (DPR-aware) so cells stay crisp at any zoom, down to 375px-wide
  screens.
- Click or drag to paint (drag samples are line-interpolated so fast strokes
  don't gap). Alt-click picks up the color under the cursor.
- Paints are applied optimistically and also broadcast back by the server;
  both writes are idempotent.
- On disconnect the client retries with exponential backoff (0.5s → 8s) and
  shows a "reconnecting…" pill; a fresh snapshot on reconnect resyncs any
  missed paints.

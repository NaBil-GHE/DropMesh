import 'dotenv/config';
import { createSignalingServer } from './server.js';

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const port = parsePositiveInt(process.env.PORT, 8080);
const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const roomTtlMs = parsePositiveInt(process.env.ROOM_TTL_MS, 10 * 60 * 1000);
const rateLimitWindowMs = parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60_000);
const rateLimitMaxConnections = parsePositiveInt(process.env.RATE_LIMIT_MAX_CONNECTIONS, 30);
const rateLimitMaxMessages = parsePositiveInt(process.env.RATE_LIMIT_MAX_MESSAGES, 120);

const { server, close } = createSignalingServer({
  port,
  allowedOrigins,
  roomTtlMs,
  rateLimitWindowMs,
  rateLimitMaxConnections,
  rateLimitMaxMessages,
});

server.listen(port, () => {
  console.log(
    `[DropMesh Signaling] listening on :${port} (room TTL: ${Math.round(roomTtlMs / 1000)}s, origins: ${
      allowedOrigins.length > 0 ? allowedOrigins.join(', ') : '*'
    })`,
  );
});

const shutdown = async () => {
  console.log('[DropMesh Signaling] shutting down...');
  await close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

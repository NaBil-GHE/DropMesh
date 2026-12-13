import 'dotenv/config';
import { createSignalingServer } from './server.js';

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const port = parsePositiveInt(process.env.PORT, 8080);
const isProduction = process.env.NODE_ENV === 'production';
const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

if (isProduction && (allowedOrigins.length === 0 || allowedOrigins.includes('*'))) {
  console.error(
    '[DropMesh Signaling] FATAL: ALLOWED_ORIGINS must be set to explicit frontend origin(s) in production (no empty or wildcard *).',
  );
  process.exit(1);
}

const trustProxy = process.env.TRUST_PROXY === 'true' || process.env.TRUST_PROXY === '1';
const roomTtlMs = parsePositiveInt(process.env.ROOM_TTL_MS, 10 * 60 * 1000);
const rateLimitWindowMs = parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60_000);
const rateLimitMaxConnections = parsePositiveInt(process.env.RATE_LIMIT_MAX_CONNECTIONS, 30);
const rateLimitMaxMessages = parsePositiveInt(process.env.RATE_LIMIT_MAX_MESSAGES, 120);
const rateLimitMaxFailedJoins = parsePositiveInt(process.env.RATE_LIMIT_MAX_FAILED_JOINS, 10);
const maxTotalConnections = parsePositiveInt(process.env.MAX_TOTAL_CONNECTIONS, 2_000);
const maxConnectionsPerIp = parsePositiveInt(process.env.MAX_CONNECTIONS_PER_IP, 10);

const { server, close } = createSignalingServer({
  port,
  allowedOrigins,
  trustProxy,
  roomTtlMs,
  rateLimitWindowMs,
  rateLimitMaxConnections,
  rateLimitMaxMessages,
  rateLimitMaxFailedJoins,
  maxTotalConnections,
  maxConnectionsPerIp,
});

server.listen(port, () => {
  console.log(
    `[DropMesh Signaling] listening on :${port} (room TTL: ${Math.round(roomTtlMs / 1000)}s, trustProxy: ${trustProxy}, origins: ${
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

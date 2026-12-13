import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * Server-side health proxy using the Vercel Service binding `SIGNALING_URL`
 * (falls back to local signaling server during standalone local dev).
 */
export async function GET() {
  const baseUrl = process.env.SIGNALING_URL?.trim() || 'http://127.0.0.1:8080';
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;

  try {
    const res = await fetch(new URL('health', normalizedBase), {
      cache: 'no-store',
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) {
      return NextResponse.json(
        { status: 'degraded', signalingStatus: res.status },
        { status: 502 },
      );
    }
    const data = (await res.json()) as Record<string, unknown>;
    return NextResponse.json({ status: 'ok', signaling: data });
  } catch {
    return NextResponse.json(
      { status: 'unreachable', error: 'Signaling service did not respond.' },
      { status: 503 },
    );
  }
}

import { describe, expect, it } from 'vitest';
import { RoomManager } from './roomManager.js';
import { SlidingWindowRateLimiter } from './rateLimiter.js';
import { normalizeRoomCode, parseClientMessage } from './types.js';
import { isOriginAllowed } from './server.js';

describe('normalizeRoomCode', () => {
  it('normalizes canonical, lowercase, spaced, and short codes', () => {
    expect(normalizeRoomCode('DRP-74K9')).toBe('DRP-74K9');
    expect(normalizeRoomCode('drp-74k9')).toBe('DRP-74K9');
    expect(normalizeRoomCode('drp 74k9')).toBe('DRP-74K9');
    expect(normalizeRoomCode('74k9')).toBe('DRP-74K9');
  });

  it('rejects ambiguous characters and invalid lengths', () => {
    expect(normalizeRoomCode('DRP-0000')).toBeNull();
    expect(normalizeRoomCode('DRP-1111')).toBeNull();
    expect(normalizeRoomCode('DRP-OOOO')).toBeNull();
    expect(normalizeRoomCode('DRP-74K')).toBeNull();
    expect(normalizeRoomCode('INVALID-CODE')).toBeNull();
  });
});

describe('parseClientMessage', () => {
  it('parses valid control and signal messages', () => {
    expect(parseClientMessage(JSON.stringify({ type: 'create-room' }))).toEqual({
      type: 'create-room',
    });
    expect(parseClientMessage(JSON.stringify({ type: 'join-room', roomCode: 'DRP-74K9' }))).toEqual({
      type: 'join-room',
      roomCode: 'DRP-74K9',
    });
    expect(
      parseClientMessage(
        JSON.stringify({
          type: 'signal',
          payload: { kind: 'offer', sdp: 'v=0\r\n...' },
        }),
      ),
    ).toEqual({
      type: 'signal',
      payload: { kind: 'offer', sdp: 'v=0\r\n...' },
    });
    expect(
      parseClientMessage(
        JSON.stringify({
          type: 'signal',
          payload: {
            kind: 'ice-candidate',
            candidate: { candidate: 'candidate:1 1 UDP ...', sdpMid: '0', sdpMLineIndex: 0 },
          },
        }),
      ),
    ).not.toBeNull();
  });

  it('rejects invalid JSON, unknown types, and oversized/malformed payloads', () => {
    expect(parseClientMessage('{not-json')).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'unknown' }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'join-room', roomCode: 123 }))).toBeNull();
    expect(
      parseClientMessage(JSON.stringify({ type: 'signal', payload: { kind: 'offer', sdp: '' } })),
    ).toBeNull();
    expect(
      parseClientMessage(
        JSON.stringify({ type: 'signal', payload: { kind: 'offer', sdp: 'a'.repeat(70_000) } }),
      ),
    ).toBeNull();
  });
});

describe('RoomManager', () => {
  it('creates rooms, pairs two peers, and rejects a third peer', () => {
    const manager = new RoomManager<string>({ ttlMs: 10_000 });
    const created = manager.createRoom('peer-1', 'sock-1', 1_000);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.room.code).toMatch(/^DRP-[A-HJ-NP-Z2-9]{4}$/);
    expect(manager.activeRoomCount).toBe(1);
    expect(manager.activePeerCount).toBe(1);

    const joined = manager.joinRoom(created.room.code.toLowerCase(), 'peer-2', 'sock-2', 2_000);
    expect(joined.ok).toBe(true);
    if (!joined.ok) return;
    expect(joined.existingPeer.id).toBe('peer-1');
    expect(manager.activePeerCount).toBe(2);

    const third = manager.joinRoom(created.room.code, 'peer-3', 'sock-3', 3_000);
    expect(third.ok).toBe(false);
    if (!third.ok) {
      expect(third.code).toBe('ROOM_FULL');
    }
  });

  it('enforces room TTL expiration on join and periodic cleanup', () => {
    const manager = new RoomManager<string>({ ttlMs: 5_000 });
    const r1 = manager.createRoom('peer-1', 'sock-1', 1_000);
    const r2 = manager.createRoom('peer-2', 'sock-2', 4_000);
    expect(r1.ok && r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;

    // r1 expires at > 6_000
    const joinExpired = manager.joinRoom(r1.room.code, 'peer-3', 'sock-3', 6_500);
    expect(joinExpired.ok).toBe(false);
    if (!joinExpired.ok) {
      expect(joinExpired.code).toBe('ROOM_EXPIRED');
    }
    expect(manager.activeRoomCount).toBe(1);

    // r2 expires at > 9_000
    const expired = manager.cleanupExpired(9_500);
    expect(expired).toHaveLength(1);
    expect(expired[0].code).toBe(r2.room.code);
    expect(manager.activeRoomCount).toBe(0);
    expect(manager.activePeerCount).toBe(0);
  });

  it('removes peers cleanly and deletes empty rooms', () => {
    const manager = new RoomManager<string>();
    const created = manager.createRoom('p1', 's1', 100);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    manager.joinRoom(created.room.code, 'p2', 's2', 200);
    expect(manager.getCounterpart('p1', 300)?.id).toBe('p2');

    const res1 = manager.removePeer('p1');
    expect(res1?.remainingPeers).toHaveLength(1);
    expect(manager.activeRoomCount).toBe(1);

    const res2 = manager.removePeer('p2');
    expect(res2?.remainingPeers).toHaveLength(0);
    expect(manager.activeRoomCount).toBe(0);
  });
});

describe('SlidingWindowRateLimiter', () => {
  it('enforces sliding window request cap and recovers after window elapses', () => {
    const limiter = new SlidingWindowRateLimiter({ windowMs: 1_000, maxRequests: 3 });
    expect(limiter.consume('ip-1', 100)).toBe(true);
    expect(limiter.consume('ip-1', 200)).toBe(true);
    expect(limiter.consume('ip-1', 300)).toBe(true);
    expect(limiter.consume('ip-1', 400)).toBe(false);

    // First hit at 100 expires at 1101
    expect(limiter.consume('ip-1', 1_101)).toBe(true);
    expect(limiter.consume('ip-1', 1_150)).toBe(false);
  });
});

describe('isOriginAllowed', () => {
  it('allows wildcard or empty allowlist and enforces strict allowlist when configured', () => {
    expect(isOriginAllowed('https://example.com', [])).toBe(true);
    expect(isOriginAllowed('https://example.com', ['*'])).toBe(true);
    expect(isOriginAllowed('https://dropmesh.app', ['https://dropmesh.app'])).toBe(true);
    expect(isOriginAllowed('https://evil.com', ['https://dropmesh.app'])).toBe(false);
    expect(isOriginAllowed(undefined, ['https://dropmesh.app'])).toBe(false);
  });
});

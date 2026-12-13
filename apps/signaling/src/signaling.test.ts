import { describe, expect, it } from 'vitest';
import type { IncomingMessage } from 'node:http';
import { RoomManager } from './roomManager.js';
import { SlidingWindowRateLimiter } from './rateLimiter.js';
import { normalizeRoomCode, parseClientMessage } from './types.js';
import { getClientIp, isOriginAllowed } from './server.js';

describe('normalizeRoomCode (40-bit DRP-XXXX-XXXX)', () => {
  it('normalizes canonical, lowercase, spaced, and bare 8-char codes', () => {
    expect(normalizeRoomCode('DRP-74K9-M2P8')).toBe('DRP-74K9-M2P8');
    expect(normalizeRoomCode('drp-74k9-m2p8')).toBe('DRP-74K9-M2P8');
    expect(normalizeRoomCode('drp 74k9 m2p8')).toBe('DRP-74K9-M2P8');
    expect(normalizeRoomCode('74k9m2p8')).toBe('DRP-74K9-M2P8');
  });

  it('rejects ambiguous characters, legacy 4-char codes, and invalid lengths', () => {
    expect(normalizeRoomCode('DRP-74K9')).toBeNull();
    expect(normalizeRoomCode('DRP-0000-0000')).toBeNull();
    expect(normalizeRoomCode('DRP-1111-1111')).toBeNull();
    expect(normalizeRoomCode('DRP-OOOO-OOOO')).toBeNull();
    expect(normalizeRoomCode('INVALID-CODE')).toBeNull();
  });
});

describe('parseClientMessage', () => {
  it('parses valid control and signal messages and strips unknown signal fields', () => {
    expect(parseClientMessage(JSON.stringify({ type: 'create-room' }))).toEqual({
      type: 'create-room',
    });
    expect(
      parseClientMessage(JSON.stringify({ type: 'join-room', roomCode: 'DRP-74K9-M2P8' })),
    ).toEqual({
      type: 'join-room',
      roomCode: 'DRP-74K9-M2P8',
    });
    expect(
      parseClientMessage(
        JSON.stringify({
          type: 'signal',
          payload: { kind: 'offer', sdp: 'v=0\r\n...', injected: 'strip-me' },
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
            candidate: {
              candidate: 'candidate:1 1 UDP ...',
              sdpMid: '0',
              sdpMLineIndex: 0,
              extra: 'strip-me',
            },
          },
        }),
      ),
    ).toEqual({
      type: 'signal',
      payload: {
        kind: 'ice-candidate',
        candidate: {
          candidate: 'candidate:1 1 UDP ...',
          sdpMid: '0',
          sdpMLineIndex: 0,
          usernameFragment: null,
        },
      },
    });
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

describe('RoomManager security invariants', () => {
  it('generates 40-bit codes, pairs two peers, and returns uniform JOIN_FAILED for a 3rd peer', () => {
    const manager = new RoomManager<string>({ ttlMs: 10_000 });
    const created = manager.createRoom('peer-1', 'sock-1', 1_000);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.room.code).toMatch(/^DRP-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(manager.activeRoomCount).toBe(1);

    const joined = manager.joinRoom(created.room.code.toLowerCase(), 'peer-2', 'sock-2', 2_000);
    expect(joined.ok).toBe(true);
    if (!joined.ok) return;
    expect(joined.existingPeer.id).toBe('peer-1');

    const third = manager.joinRoom(created.room.code, 'peer-3', 'sock-3', 3_000);
    expect(third.ok).toBe(false);
    if (!third.ok) {
      expect(third.code).toBe('JOIN_FAILED');
    }
  });

  it('closes paired rooms permanently when a peer leaves so a 3rd party cannot re-pair', () => {
    const manager = new RoomManager<string>({ ttlMs: 10_000 });
    const created = manager.createRoom('creator', 's1', 1_000);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const joined = manager.joinRoom(created.room.code, 'joiner', 's2', 2_000);
    expect(joined.ok).toBe(true);

    const removed = manager.removePeer('joiner');
    expect(removed?.remainingPeers.map((p) => p.id)).toEqual(['creator']);
    expect(manager.activeRoomCount).toBe(0);
    expect(manager.activePeerCount).toBe(0);

    const hijack = manager.joinRoom(created.room.code, 'attacker', 's3', 3_000);
    expect(hijack.ok).toBe(false);
    if (!hijack.ok) {
      expect(hijack.code).toBe('JOIN_FAILED');
    }
  });

  it('does not refresh TTL or resurrect expired rooms on unpaired signal getCounterpart', () => {
    const manager = new RoomManager<string>({ ttlMs: 5_000 });
    const created = manager.createRoom('solo', 's1', 1_000);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // Unpaired signal before expiry must NOT refresh lastActivity
    expect(manager.getCounterpart('solo', 4_500)).toBeNull();
    expect(created.room.lastActivity).toBe(1_000);

    // After TTL elapses, getCounterpart deletes expired room instead of resurrecting it
    expect(manager.getCounterpart('solo', 7_000)).toBeNull();
    expect(manager.activeRoomCount).toBe(0);
  });

  it('enforces TTL expiration uniformly on join and periodic cleanup', () => {
    const manager = new RoomManager<string>({ ttlMs: 5_000 });
    const r1 = manager.createRoom('peer-1', 'sock-1', 1_000);
    const r2 = manager.createRoom('peer-2', 'sock-2', 4_000);
    expect(r1.ok && r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;

    const joinExpired = manager.joinRoom(r1.room.code, 'peer-3', 'sock-3', 6_500);
    expect(joinExpired.ok).toBe(false);
    if (!joinExpired.ok) {
      expect(joinExpired.code).toBe('JOIN_FAILED');
      expect(joinExpired.expiredPeers?.map((p) => p.id)).toEqual(['peer-1']);
    }

    const expired = manager.cleanupExpired(9_500);
    expect(expired).toHaveLength(1);
    expect(expired[0].code).toBe(r2.room.code);
    expect(manager.activeRoomCount).toBe(0);
  });
});

describe('SlidingWindowRateLimiter bounds', () => {
  it('enforces sliding window cap, recovery, key-length truncation, and maxEntries cap', () => {
    const limiter = new SlidingWindowRateLimiter({
      windowMs: 1_000,
      maxRequests: 3,
      maxEntries: 5,
      maxKeyLength: 16,
    });
    expect(limiter.consume('ip-1', 100)).toBe(true);
    expect(limiter.consume('ip-1', 200)).toBe(true);
    expect(limiter.consume('ip-1', 300)).toBe(true);
    expect(limiter.consume('ip-1', 400)).toBe(false);
    expect(limiter.consume('ip-1', 1_101)).toBe(true);

    for (let i = 0; i < 20; i++) {
      limiter.consume(`unique-key-${i}-${'x'.repeat(200)}`, 1_200);
    }
    expect(limiter.size).toBeLessThanOrEqual(5);
  });
});

describe('getClientIp & isOriginAllowed', () => {
  it('ignores spoofed X-Forwarded-For when trustProxy is false and uses rightmost when true', () => {
    const req = {
      headers: { 'x-forwarded-for': '198.51.100.99, 203.0.113.5' },
      socket: { remoteAddress: '10.0.0.1' },
    } as unknown as IncomingMessage;

    expect(getClientIp(req, false)).toBe('10.0.0.1');
    expect(getClientIp(req, true)).toBe('203.0.113.5');
  });

  it('allows wildcard or empty allowlist and enforces strict allowlist when configured', () => {
    expect(isOriginAllowed('https://example.com', [])).toBe(true);
    expect(isOriginAllowed('https://example.com', ['*'])).toBe(true);
    expect(isOriginAllowed('https://dropmesh.app', ['https://dropmesh.app'])).toBe(true);
    expect(isOriginAllowed('https://evil.com', ['https://dropmesh.app'])).toBe(false);
    expect(isOriginAllowed(undefined, ['https://dropmesh.app'])).toBe(false);
  });
});

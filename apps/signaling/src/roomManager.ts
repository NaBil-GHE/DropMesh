import crypto from 'node:crypto';
import { normalizeRoomCode } from './types.js';

// Unambiguous Crockford-like alphabet (no 0/O, 1/I)
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// 8 chars from 32-char alphabet = 32^8 = 40 bits of entropy (1,099,511,627,776 codes)
const CODE_SUFFIX_LENGTH = 8;
const MAX_PEERS_PER_ROOM = 2;

export interface PeerHandle<T = unknown> {
  id: string;
  socket: T;
  roomCode: string;
  role: 'creator' | 'joiner';
}

export interface Room<T = unknown> {
  code: string;
  peers: PeerHandle<T>[];
  paired: boolean;
  createdAt: number;
  lastActivity: number;
}

export interface RoomManagerOptions {
  ttlMs?: number;
  maxLifetimeMs?: number;
  maxRooms?: number;
}

export type JoinRoomResult<T> =
  | { ok: true; room: Room<T>; peer: PeerHandle<T>; existingPeer: PeerHandle<T> }
  | {
      ok: false;
      code: 'JOIN_FAILED' | 'ALREADY_IN_ROOM';
      message: string;
      expiredPeers?: PeerHandle<T>[];
    };

export class RoomManager<T = unknown> {
  private readonly rooms = new Map<string, Room<T>>();
  private readonly peerToRoom = new Map<string, string>();
  private readonly ttlMs: number;
  private readonly maxLifetimeMs: number;
  private readonly maxRooms: number;

  constructor(options: RoomManagerOptions = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000;
    this.maxLifetimeMs = options.maxLifetimeMs ?? this.ttlMs * 3;
    this.maxRooms = options.maxRooms ?? 10_000;
  }

  get roomTtlMs(): number {
    return this.ttlMs;
  }

  get activeRoomCount(): number {
    return this.rooms.size;
  }

  get activePeerCount(): number {
    return this.peerToRoom.size;
  }

  private isExpired(room: Room<T>, now: number): boolean {
    return now - room.lastActivity > this.ttlMs || now - room.createdAt > this.maxLifetimeMs;
  }

  generateRoomCode(): string {
    for (let attempt = 0; attempt < 32; attempt++) {
      const bytes = crypto.randomBytes(CODE_SUFFIX_LENGTH);
      let suffix = '';
      for (let i = 0; i < CODE_SUFFIX_LENGTH; i++) {
        suffix += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
      }
      const code = `DRP-${suffix.slice(0, 4)}-${suffix.slice(4, 8)}`;
      if (!this.rooms.has(code)) {
        return code;
      }
    }
    throw new Error('Failed to generate unique room code');
  }

  createRoom(
    peerId: string,
    socket: T,
    now: number = Date.now(),
  ):
    | { ok: true; room: Room<T>; peer: PeerHandle<T> }
    | { ok: false; code: 'ALREADY_IN_ROOM' | 'INTERNAL_ERROR'; message: string } {
    if (this.peerToRoom.has(peerId)) {
      return {
        ok: false,
        code: 'ALREADY_IN_ROOM',
        message: 'Peer is already in a room. Leave the current room first.',
      };
    }

    if (this.rooms.size >= this.maxRooms) {
      this.cleanupExpired(now);
      if (this.rooms.size >= this.maxRooms) {
        return {
          ok: false,
          code: 'INTERNAL_ERROR',
          message: 'Server is at capacity. Please try again shortly.',
        };
      }
    }

    const code = this.generateRoomCode();
    const peer: PeerHandle<T> = {
      id: peerId,
      socket,
      roomCode: code,
      role: 'creator',
    };
    const room: Room<T> = {
      code,
      peers: [peer],
      paired: false,
      createdAt: now,
      lastActivity: now,
    };

    this.rooms.set(code, room);
    this.peerToRoom.set(peerId, code);

    return { ok: true, room, peer };
  }

  /**
   * Join an existing waiting room. Returns uniform JOIN_FAILED errors across
   * missing, expired, full, or already-paired rooms to prevent state oracles.
   */
  joinRoom(
    rawRoomCode: string,
    peerId: string,
    socket: T,
    now: number = Date.now(),
  ): JoinRoomResult<T> {
    if (this.peerToRoom.has(peerId)) {
      return {
        ok: false,
        code: 'ALREADY_IN_ROOM',
        message: 'Peer is already in a room.',
      };
    }

    const code = normalizeRoomCode(rawRoomCode);
    if (!code) {
      return {
        ok: false,
        code: 'JOIN_FAILED',
        message: 'Unable to join room. Verify the code or ask the sender for a fresh room.',
      };
    }

    const room = this.rooms.get(code);
    if (!room) {
      return {
        ok: false,
        code: 'JOIN_FAILED',
        message: 'Unable to join room. Verify the code or ask the sender for a fresh room.',
      };
    }

    if (this.isExpired(room, now)) {
      const expiredPeers = [...room.peers];
      this.deleteRoom(code);
      return {
        ok: false,
        code: 'JOIN_FAILED',
        message: 'Unable to join room. Verify the code or ask the sender for a fresh room.',
        expiredPeers,
      };
    }

    if (room.paired || room.peers.length >= MAX_PEERS_PER_ROOM) {
      return {
        ok: false,
        code: 'JOIN_FAILED',
        message: 'Unable to join room. Verify the code or ask the sender for a fresh room.',
      };
    }

    const existingPeer = room.peers[0];
    if (!existingPeer) {
      this.deleteRoom(code);
      return {
        ok: false,
        code: 'JOIN_FAILED',
        message: 'Unable to join room. Verify the code or ask the sender for a fresh room.',
      };
    }

    const peer: PeerHandle<T> = {
      id: peerId,
      socket,
      roomCode: code,
      role: 'joiner',
    };
    room.peers.push(peer);
    room.paired = true;
    room.lastActivity = now;
    this.peerToRoom.set(peerId, code);

    return { ok: true, room, peer, existingPeer };
  }

  /**
   * Resolve the paired counterpart for signal forwarding.
   * Verifies room expiry first and only refreshes `lastActivity` when a valid counterpart exists.
   */
  getCounterpart(peerId: string, now: number = Date.now()): PeerHandle<T> | null {
    const code = this.peerToRoom.get(peerId);
    if (!code) return null;
    const room = this.rooms.get(code);
    if (!room) return null;

    if (this.isExpired(room, now)) {
      this.deleteRoom(code);
      return null;
    }

    const counterpart = room.peers.find((p) => p.id !== peerId) ?? null;
    if (!counterpart) {
      return null;
    }

    room.lastActivity = now;
    return counterpart;
  }

  getRoomForPeer(peerId: string): Room<T> | null {
    const code = this.peerToRoom.get(peerId);
    if (!code) return null;
    return this.rooms.get(code) ?? null;
  }

  /**
   * Remove a peer from its room. Once a room has been paired, any peer departure
   * permanently closes and deletes the room so no third party can reuse the code.
   */
  removePeer(peerId: string): { roomCode: string; remainingPeers: PeerHandle<T>[] } | null {
    const code = this.peerToRoom.get(peerId);
    if (!code) return null;

    this.peerToRoom.delete(peerId);
    const room = this.rooms.get(code);
    if (!room) return null;

    const remainingPeers = room.peers.filter((p) => p.id !== peerId);

    if (remainingPeers.length === 0 || room.paired) {
      for (const remaining of remainingPeers) {
        this.peerToRoom.delete(remaining.id);
      }
      this.rooms.delete(code);
    } else {
      room.peers = remainingPeers;
      room.lastActivity = Date.now();
    }

    return { roomCode: code, remainingPeers };
  }

  /**
   * Sweep expired rooms (idle > ttlMs or age > maxLifetimeMs).
   */
  cleanupExpired(now: number = Date.now()): Room<T>[] {
    const expired: Room<T>[] = [];
    for (const [code, room] of this.rooms.entries()) {
      if (this.isExpired(room, now)) {
        expired.push(room);
        this.deleteRoom(code);
      }
    }
    return expired;
  }

  private deleteRoom(code: string): void {
    const room = this.rooms.get(code);
    if (!room) return;
    for (const peer of room.peers) {
      this.peerToRoom.delete(peer.id);
    }
    this.rooms.delete(code);
  }
}

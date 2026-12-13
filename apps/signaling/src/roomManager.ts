import crypto from 'node:crypto';
import { normalizeRoomCode } from './types.js';

// Unambiguous Crockford-like alphabet (no 0/O, 1/I)
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_SUFFIX_LENGTH = 4;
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
  createdAt: number;
  lastActivity: number;
}

export interface RoomManagerOptions {
  ttlMs?: number;
  maxRooms?: number;
}

export type JoinRoomResult<T> =
  | { ok: true; room: Room<T>; peer: PeerHandle<T>; existingPeer: PeerHandle<T> }
  | { ok: false; code: 'ROOM_NOT_FOUND' | 'ROOM_FULL' | 'ROOM_EXPIRED' | 'ALREADY_IN_ROOM'; message: string };

export class RoomManager<T = unknown> {
  private readonly rooms = new Map<string, Room<T>>();
  private readonly peerToRoom = new Map<string, string>();
  private readonly ttlMs: number;
  private readonly maxRooms: number;

  constructor(options: RoomManagerOptions = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000;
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

  generateRoomCode(): string {
    for (let attempt = 0; attempt < 32; attempt++) {
      const bytes = crypto.randomBytes(CODE_SUFFIX_LENGTH);
      let suffix = '';
      for (let i = 0; i < CODE_SUFFIX_LENGTH; i++) {
        suffix += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
      }
      const code = `DRP-${suffix}`;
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
  ): { ok: true; room: Room<T>; peer: PeerHandle<T> } | { ok: false; code: 'ALREADY_IN_ROOM' | 'INTERNAL_ERROR'; message: string } {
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
      createdAt: now,
      lastActivity: now,
    };

    this.rooms.set(code, room);
    this.peerToRoom.set(peerId, code);

    return { ok: true, room, peer };
  }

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
        code: 'ROOM_NOT_FOUND',
        message: 'Invalid room code format. Expected format like DRP-74K9.',
      };
    }

    const room = this.rooms.get(code);
    if (!room) {
      return {
        ok: false,
        code: 'ROOM_NOT_FOUND',
        message: 'Room not found. Verify the code or ask the sender to create a new room.',
      };
    }

    if (now - room.lastActivity > this.ttlMs) {
      this.deleteRoom(code);
      return {
        ok: false,
        code: 'ROOM_EXPIRED',
        message: 'This room has expired due to inactivity.',
      };
    }

    if (room.peers.length >= MAX_PEERS_PER_ROOM) {
      return {
        ok: false,
        code: 'ROOM_FULL',
        message: 'This room already has two connected peers.',
      };
    }

    const existingPeer = room.peers[0];
    if (!existingPeer) {
      this.deleteRoom(code);
      return {
        ok: false,
        code: 'ROOM_NOT_FOUND',
        message: 'Room is no longer active.',
      };
    }

    const peer: PeerHandle<T> = {
      id: peerId,
      socket,
      roomCode: code,
      role: 'joiner',
    };
    room.peers.push(peer);
    room.lastActivity = now;
    this.peerToRoom.set(peerId, code);

    return { ok: true, room, peer, existingPeer };
  }

  getCounterpart(peerId: string, now: number = Date.now()): PeerHandle<T> | null {
    const code = this.peerToRoom.get(peerId);
    if (!code) return null;
    const room = this.rooms.get(code);
    if (!room) return null;
    room.lastActivity = now;
    return room.peers.find((p) => p.id !== peerId) ?? null;
  }

  getRoomForPeer(peerId: string): Room<T> | null {
    const code = this.peerToRoom.get(peerId);
    if (!code) return null;
    return this.rooms.get(code) ?? null;
  }

  removePeer(peerId: string): { roomCode: string; remainingPeers: PeerHandle<T>[] } | null {
    const code = this.peerToRoom.get(peerId);
    if (!code) return null;

    this.peerToRoom.delete(peerId);
    const room = this.rooms.get(code);
    if (!room) return null;

    room.peers = room.peers.filter((p) => p.id !== peerId);
    const remainingPeers = [...room.peers];

    if (room.peers.length === 0) {
      this.rooms.delete(code);
    } else {
      room.lastActivity = Date.now();
    }

    return { roomCode: code, remainingPeers };
  }

  /**
   * Sweep idle rooms older than `ttlMs`. Returns expired rooms so the server can notify peers.
   */
  cleanupExpired(now: number = Date.now()): Room<T>[] {
    const expired: Room<T>[] = [];
    for (const [code, room] of this.rooms.entries()) {
      if (now - room.lastActivity > this.ttlMs) {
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

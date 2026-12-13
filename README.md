# DropMesh

**DropMesh** is a production-ready, zero-storage Peer-to-Peer (P2P) encrypted file and clipboard transfer web application powered by **WebRTC DataChannels**. Transfer files directly between phones and desktops over LAN or the internet without ever uploading a single byte to a server.

---

## Architecture

```mermaid
sequenceDiagram
    participant A as Peer A (Sender)
    participant S as Signaling Server (apps/signaling)
    participant B as Peer B (Receiver)

    A->>S: WS create-room
    S-->>A: room-created (DRP-74K9)
    Note over A,B: Peer B scans QR code or enters DRP-74K9
    B->>S: WS join-room (DRP-74K9)
    S-->>B: room-joined
    S-->>A: peer-joined
    A->>S: SDP Offer
    S-->>B: SDP Offer
    B->>S: SDP Answer
    S-->>A: SDP Answer
    A<<->>S: Trickle ICE Candidates
    B<<->>S: Trickle ICE Candidates
    Note over A,B: Direct WebRTC DTLS-SCTP DataChannel Established
    A->>B: Control: file-offer (metadata + optional salt)
    A->>B: Binary: 64KB chunk frames (flow-controlled, optional AES-256-GCM)
    A->>B: Control: file-complete (SHA-256 digest)
    B-->>A: Control: file-verified (true)
    Note over S: Zero files, zero metadata, zero database stored
```

### Monorepo Structure

```text
DropMesh/
├── apps/
│   ├── web/         # Next.js (App Router) + TypeScript + Tailwind CSS v4 (Vercel)
│   └── signaling/   # Node.js + TypeScript + ws ephemeral signaling server (Render / Railway)
└── package.json     # npm workspaces root
```

---

## Key Features

- **Instant Room Pairing:** Generates 40-bit unambiguous room codes (`DRP-74K9-M2P8`), shareable URLs (`/?room=DRP-74K9-M2P8`), and scannable QR codes for instant mobile pairing.
- **High-Speed Chunked P2P Engine:** Streams files in **64 KB** ordered binary chunks over `RTCDataChannel` with proper `bufferedAmount` / `bufferedAmountLowThreshold` backpressure so multi-hundred-MB transfers stay fast and memory-safe.
- **Pause / Resume / Cancel:** Transfer controls synced bidirectionally between peers.
- **Streaming SHA-256 Integrity Check:** Incremental FIPS 180-4 SHA-256 hashing on both sender and receiver verifies every byte before saving and displays a **Verified** badge.
- **File System Access API + Blob Fallback:** Supports streaming incoming files directly to disk on Chromium browsers, with automatic Blob download fallback for Safari and mobile browsers.
- **Instant P2P Clipboard:** Send encrypted text snippets and links between paired devices with one-click copy.
- **Defense-in-Depth Security:**
  - Mandatory WebRTC **DTLS-SCTP** transport encryption.
  - Optional **Passphrase Lock (PBKDF2-SHA256 + AES-256-GCM)** encrypting every chunk and text snippet before it leaves the browser.
  - Ephemeral in-memory signaling rooms (max 2 peers, 10-minute idle TTL, sliding-window rate limiting, strict origin allowlist, zero file metadata logging).

---

## Local Development

### Prerequisites

- Node.js **20+** (tested on Node 24)
- npm **10+**

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure Environment Variables

Copy the example files (defaults work out of the box for local development):

```bash
cp apps/signaling/.env.example apps/signaling/.env
cp apps/web/.env.example apps/web/.env.local
```

### 3. Run Both Apps Locally

```bash
npm run dev
```

- **Frontend:** http://localhost:3000
- **Signaling WebSocket:** `ws://localhost:8080`
- **Health Check:** http://localhost:8080/health

### 4. Run Tests, Typecheck, and Production Builds

```bash
npm run typecheck
npm run test
npm run build
```

---

## Deployment

### Signaling Server (`apps/signaling`) on Render / Railway

1. Create a new **Web Service** pointing to this repository with **Root Directory** set to `apps/signaling`.
2. **Build Command:** `npm install && npm run build`
3. **Start Command:** `npm start`
4. **Health Check Path:** `/health`
5. **Environment Variables:**
   - `NODE_ENV=production` (enforces fail-closed `ALLOWED_ORIGINS`)
   - `ALLOWED_ORIGINS=https://your-dropmesh-domain.vercel.app`
   - `TRUST_PROXY=true` (behind Render/Railway single-hop proxy)
   - `ROOM_TTL_MS=600000`
   - `RATE_LIMIT_WINDOW_MS=60000`
   - `RATE_LIMIT_MAX_CONNECTIONS=30`
   - `RATE_LIMIT_MAX_MESSAGES=120`
   - `RATE_LIMIT_MAX_FAILED_JOINS=10`

### Frontend (`apps/web`) on Vercel

1. Import this repository in Vercel and set **Root Directory** to `apps/web`.
2. Framework preset: **Next.js** (auto-detected).
3. **Environment Variables:**
   - `NEXT_PUBLIC_SIGNALING_URL=wss://your-signaling-service.onrender.com`
   - `NEXT_PUBLIC_ICE_SERVERS` *(optional)* — JSON array of STUN/TURN `RTCIceServer` objects if you want TURN relay fallback for strict corporate NATs:
     ```json
     [{"urls":["stun:stun.l.google.com:19302"]},{"urls":["turn:turn.example.com:3478"],"username":"user","credential":"secret"}]
     ```

### Self-Hosting with Docker Compose

Run both `apps/signaling` and `apps/web` with one command:

```bash
docker compose up --build
```

For Render one-click Blueprint deployment of `apps/signaling`, use the included [`render.yaml`](render.yaml).

---

## License

MIT

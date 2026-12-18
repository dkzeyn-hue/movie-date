# MOVIE DATE

A private, synchronized watch-party web application built with **Node.js, Express, Socket.IO, SQLite (dev) / PostgreSQL (Render production), S3-compatible temporary room storage, and vanilla HTML5/CSS3/JS**.

Create a room, share a code or invite link, watch YouTube embeds or host-uploaded videos in real time, and chat over a frosted OLED dark glass panel. When the host deletes the room, everyone is disconnected and all room-scoped uploaded videos, chat history, member records, and room metadata are permanently deleted via a durable retry-safe cleanup workflow.

---

## Quick Start on Windows 10 Pro

### Prerequisites
- **Node.js LTS (v20 or v22 recommended; minimum v18.18.0)**: Download from [https://nodejs.org/](https://nodejs.org/). During installation, leave **"Add to PATH"** checked.

### One-Click Launch
1. Extract this project folder anywhere on your PC (e.g. `C:\movie-date`).
2. Double-click **`start.bat`**.
   - Checks that Node.js is installed.
   - Creates `.env` from `.env.example` and generates a random local `SESSION_SECRET` if missing.
   - Runs `npm install` automatically on first launch.
   - Creates `data/` and `uploads/` folders and initializes the SQLite database.
   - Starts the server at **`http://localhost:8000`**.

### Stopping the Server
- Click the `MOVIE DATE` console window and press **`Ctrl+C`** (confirm `Y` if prompted).

### Manual CLI Commands
```bash
npm install
cp .env.example .env   # Windows PowerShell: Copy-Item .env.example .env
npm start
```

---

## Testing With Two Devices

### Same Browser / PC
1. Open `http://localhost:8000` in a normal browser window (Host) and create a room.
2. Copy the invite link or room code.
3. Open `http://localhost:8000` in an **Incognito/Private** window (Guest) and join with that link/code.
4. Test real-time chat, YouTube playback sync, video uploads, seeking, and room deletion.

### Same Wi-Fi (PC + iPhone / Android)
1. Find your PC's local IPv4 address using Command Prompt:
   ```cmd
   ipconfig
   ```
   Look for **IPv4 Address** (e.g. `192.168.1.42`).
2. The server binds to `0.0.0.0` by default, so on your phone (connected to the same Wi-Fi), open:
   ```
   http://192.168.1.42:8000
   ```
3. If Windows Defender Firewall prompts on first run, allow access on **Private networks** only (never expose the dev server directly to public networks or the internet).

---

## Deploying to Render (Production)

This project is pre-configured for **Render** via **`render.yaml`** (Node Web Service + Managed PostgreSQL).

### Important Free-Tier Notes
- **Render Free Web Services sleep after inactivity** and experience a brief cold-start delay when waking up. For always-on watch parties, upgrade the web service to a paid Render plan.
- **Render's local disk is ephemeral** and is wiped on restart/redeploy. Never rely on local disk in production. Always set `STORAGE_MODE=s3` with an external S3-compatible bucket (such as **Cloudflare R2** or **Backblaze B2**).

### Step 1: Create Temporary S3-Compatible Object Storage
You can use any S3-compatible provider (Cloudflare R2, Backblaze B2, AWS S3, Wasabi, MinIO). **Cloudflare R2** works well because it has zero egress fees for video streaming:
1. Create a **private** bucket (e.g. `movie-date-temp`). Do **not** make the bucket public.
2. Create an API token / Access Key with **Object Read & Write** (including Delete) permission scoped strictly to that bucket.
3. Record these 4 values:
   - `S3_ENDPOINT` (e.g. `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`)
   - `S3_REGION` (`auto` for R2; exact region name for AWS S3/B2)
   - `S3_BUCKET` (your bucket name)
   - `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`
4. Optional CORS: Because `STORAGE_STREAM_MODE=proxy` (default) streams videos through your Render server with full authorization and Range support, **you do not need public bucket access or CORS rules**. If you switch to `STORAGE_STREAM_MODE=presigned`, configure bucket CORS to allow `GET`/`HEAD` with `Range` header from your `APP_ORIGIN`.

### Step 2: Deploy via Render Blueprint
1. Push this project folder to a GitHub or GitLab repository (ensure `.env` is ignored by `.gitignore`).
2. In the **Render Dashboard**, click **New +** -> **Blueprint**.
3. Connect your repository. Render will detect `render.yaml` and create:
   - Web Service: `movie-date`
   - Managed PostgreSQL database: `movie-date-db`
4. Fill in the prompted environment variables:
   - `APP_ORIGIN`: Your Render URL, e.g. `https://movie-date.onrender.com` (no trailing slash)
   - `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
   - `YOUTUBE_API_KEY` *(optional — leave blank to use paste-link mode)*
5. Click **Apply** to deploy.

### Step 3: Verify Deployment
1. Open `https://your-app.onrender.com/api/health` -> should return `{"status":"ok","db":"postgres","storage":"s3",...}`.
2. Check Render **Logs** to confirm no startup errors.
3. Test two separate devices (e.g. desktop + phone over mobile data) joining one room, chatting, playing a YouTube video, uploading an MP4, seeking, and deleting the room.

---

## Optional: YouTube Data API v3 Key (Keyword Search)

Without a key, **pasting any supported YouTube URL or 11-character video ID works immediately**.
To enable in-app keyword search:
1. Go to [Google Cloud Console](https://console.cloud.google.com/).
2. Create a project and enable **YouTube Data API v3**.
3. Go to **APIs & Services -> Credentials -> Create Credentials -> API Key**.
4. Restrict the key to **YouTube Data API v3**.
5. Set `YOUTUBE_API_KEY=your_key_here` in your `.env` (local) or Render Environment Variables (production). The key stays strictly on the backend and is never sent to browser JavaScript.

---

## Temporary Storage, Deletion & Failure Recovery

- Every uploaded file belongs to **one room** under an unpredictable key: `rooms/<roomId>/<randomHex>.<ext>`. Original filenames are never used as object keys or file paths.
- When the host clicks **Delete Room & Data**:
  1. The room is immediately marked `DELETING` so no new joins, uploads, playback requests, or chat messages are accepted.
  2. All connected sockets in the room are notified and disconnected.
  3. A durable `deletion_jobs` outbox row is saved in the database **before** calling object storage.
  4. All storage objects scoped strictly to `rooms/<roomId>/` are deleted.
  5. Only after storage confirms deletion are the room's chat messages, member rows, upload records, room row, and deletion job removed from the database.
  6. If storage temporarily fails, the server returns `202` (**Cleanup Pending**) and the background cleanup worker retries with exponential backoff — even across server restarts.
- Inactive rooms automatically expire after `ROOM_EXPIRY_HOURS` (default `12` hours) and enter the same durable cleanup workflow.

---

## Host Disconnect Behaviour
If the host disconnects temporarily (e.g. browser refresh or brief Wi-Fi drop), the server waits `HOST_DISCONNECT_GRACE_SECONDS` (default `60` seconds). If the host reconnects within that window, they keep host control. Otherwise, host control safely transfers to the earliest-joined online guest.

---

## Security & Privacy Summary
- **Helmet** HTTP security headers & CSP configured for YouTube IFrame API.
- **Rate limits** on room creation, joining, avatar/video uploads, YouTube searches, and chat messages.
- **Password-protected rooms** hashed with salted `scrypt` and compared in constant time.
- **Signed guest session tokens** via HMAC-SHA256 (`HttpOnly`, `SameSite=Lax`, `Secure` in production).
- **Strict upload validation**: extension allowlist, MIME type allowlist, and magic-byte container signature checks (`ftyp` for MP4/MOV, `EBML` for WebM; image headers for avatars).
- **Path traversal protection** on local storage and avatar serving.
- **Authorization checks** before serving any private room video or performing host-only actions.
- **XSS prevention**: chat messages, names, and filenames are rendered strictly via `textContent`.
- **Secret redaction** in structured logs (passwords, tokens, credentials, and signed URLs are redacted).

---

## Running Tests
```bash
# Unit tests (crypto, validation, playback sync engine, durable cleanup retries)
npm test

# Full integration test (boots Express + Socket.IO with two live clients)
npm run test:integration

# Run everything
npm run test:all
```

---

## Project Structure
```
movie-date/
├── server.js                  # Express + Socket.IO entry point (0.0.0.0:PORT)
├── render.yaml                # Render Blueprint (Web Service + PostgreSQL)
├── start.bat                  # Windows 10 Pro one-click launcher
├── .env.example               # Documented environment variables
├── src/
│   ├── config.js              # Centralized config loader
│   ├── logger.js              # Secret-redacting structured logger
│   ├── db/                    # SQLite (dev) & PostgreSQL (prod) adapters + schema.sql
│   ├── storage/               # S3-compatible & local dev adapters (Range streaming)
│   ├── security/              # Crypto, signed guest auth, input/signature validation
│   ├── services/              # Room service, sync engine, YouTube API, cleanup worker
│   ├── routes/                # REST API & avatar upload/serving
│   └── socket/                # Socket.IO room, chat, sync, host grace timers
├── public/
│   ├── index.html             # Responsive OLED dark SPA
│   ├── css/style.css          # Glassmorphism, mobile safe areas, reduced-motion
│   └── js/                    # api.js, syncPlayer.js, app.js
└── test/
    ├── unit/                  # Built-in node:test unit tests
    └── integration/           # Two-client Socket.IO & lifecycle integration tests
```

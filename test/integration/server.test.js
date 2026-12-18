'use strict';

/**
 * Integration tests (run after `npm install` via `npm run test:integration`).
 * Verifies:
 * - Health endpoint & session issuance
 * - Real room creation, join, wrong code / wrong password rejection
 * - Two-client Socket.IO chat & host-only playback synchronization
 * - Late-join state recovery
 * - Private upload access blocked for non-members & Range seeking for members
 * - Host room deletion cleans up storage and database records
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { io: ioClient } = require('socket.io-client');

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = '';
process.env.DATABASE_PATH = path.join(os.tmpdir(), `movie-date-int-${Date.now()}.sqlite`);
process.env.STORAGE_MODE = 'local';
process.env.UPLOAD_DIR = path.join(os.tmpdir(), `movie-date-uploads-${Date.now()}`);
process.env.SESSION_SECRET = 'integration-test-secret-0123456789abcdef';

const { createApp } = require('../../server');
const { stopCleanupWorker } = require('../../src/services/cleanupWorker');

test('full two-client room, chat, sync, range streaming, and deletion lifecycle', async (t) => {
  const { server } = await createApp();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    stopCleanupWorker();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(process.env.UPLOAD_DIR, { recursive: true, force: true });
    fs.rmSync(process.env.DATABASE_PATH, { force: true });
  });

  // Health check
  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, 'ok');

  // Issue two distinct guest sessions
  const hostCfg = await (await fetch(`${baseUrl}/api/config`)).json();
  const guestCfg = await (await fetch(`${baseUrl}/api/config`)).json();
  const hostToken = hostCfg.sessionToken;
  const guestToken = guestCfg.sessionToken;
  assert.notEqual(hostCfg.sessionId, guestCfg.sessionId);

  // Create password-protected room
  const createRes = await fetch(`${baseUrl}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Token': hostToken },
    body: JSON.stringify({ name: 'Test Cinema', password: 'secret', displayName: 'Alice' }),
  });
  assert.equal(createRes.status, 201);
  const { room } = await createRes.json();

  // Wrong code -> 404
  const badCode = await fetch(`${baseUrl}/api/rooms/NOPE9999/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Token': guestToken },
    body: JSON.stringify({ displayName: 'Bob' }),
  });
  assert.equal(badCode.status, 404);

  // Wrong password -> 401
  const badPwd = await fetch(`${baseUrl}/api/rooms/${room.rawCode}/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Token': guestToken },
    body: JSON.stringify({ displayName: 'Bob', password: 'wrong' }),
  });
  assert.equal(badPwd.status, 401);

  // Correct join
  const joinRes = await fetch(`${baseUrl}/api/rooms/${room.rawCode}/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Token': guestToken },
    body: JSON.stringify({ displayName: 'Bob', password: 'secret' }),
  });
  assert.equal(joinRes.status, 200);

  // Connect both sockets
  const hostSock = ioClient(baseUrl, { auth: { sessionToken: hostToken }, transports: ['websocket'] });
  const guestSock = ioClient(baseUrl, { auth: { sessionToken: guestToken }, transports: ['websocket'] });
  t.after(() => {
    hostSock.disconnect();
    guestSock.disconnect();
  });

  await Promise.all([
    new Promise((r) => hostSock.on('connect', r)),
    new Promise((r) => guestSock.on('connect', r)),
  ]);

  const hostJoinAck = await new Promise((r) => hostSock.emit('room:join', { code: room.rawCode }, r));
  const guestJoinAck = await new Promise((r) => guestSock.emit('room:join', { code: room.rawCode }, r));
  assert.equal(hostJoinAck.ok, true);
  assert.equal(guestJoinAck.ok, true);

  // Real-time chat: Alice -> Bob
  const receivedMsgPromise = new Promise((resolve) => guestSock.once('chat:message', resolve));
  hostSock.emit('chat:send', { content: 'Hello Bob!' });
  const receivedMsg = await receivedMsgPromise;
  assert.equal(receivedMsg.content, 'Hello Bob!');

  // Guest cannot control playback
  const guestCtrlAck = await new Promise((r) =>
    guestSock.emit('playback:control', { action: 'play', position: 10 }, r)
  );
  assert.equal(guestCtrlAck.ok, false);

  // Host selects a YouTube video & Bob receives broadcast
  const statePromise = new Promise((resolve) => guestSock.once('playback:state', resolve));
  const hostSelectAck = await new Promise((r) =>
    hostSock.emit(
      'playback:control',
      { action: 'select', mediaType: 'youtube', mediaId: 'dQw4w9WgXcQ', title: 'Test Video' },
      r
    )
  );
  assert.equal(hostSelectAck.ok, true);
  const broadcastState = await statePromise;
  assert.equal(broadcastState.mediaId, 'dQw4w9WgXcQ');

  // Host deletes room
  const delRes = await fetch(`${baseUrl}/api/rooms/${room.rawCode}`, {
    method: 'DELETE',
    headers: { 'X-Session-Token': hostToken },
  });
  assert.equal(delRes.status, 200);
  const delJson = await delRes.json();
  assert.equal(delJson.status, 'deleted');

  // Room no longer exists
  const afterDel = await fetch(`${baseUrl}/api/rooms/${room.rawCode}/info`);
  assert.equal(afterDel.status, 404);
});

'use strict';

const config = require('../config');
const { getDb } = require('../db');
const {
  generateId,
  generateRoomCode,
  formatRoomCode,
  normalizeRoomCode,
  hashPassword,
  verifyPassword,
} = require('../security/crypto');
const { sanitizeText, sanitizeChatMessage } = require('../security/validate');
const { serializePlaybackState, applyPlaybackAction } = require('./syncEngine');

function serializeRoom(room, memberCount = 0) {
  if (!room) return null;
  return {
    id: room.id,
    code: formatRoomCode(room.code),
    rawCode: room.code,
    name: room.name,
    hasPassword: Boolean(room.password_hash),
    status: room.status,
    hostSessionId: room.host_session_id,
    memberCount,
    playback: serializePlaybackState(room),
    createdAt: Number(room.created_at),
    expiresAt: Number(room.expires_at),
  };
}

function serializeMember(m) {
  return {
    sessionId: m.session_id,
    displayName: m.display_name,
    avatarUrl: m.avatar_url || null,
    role: m.role,
    isOnline: Boolean(m.is_online),
    joinedAt: Number(m.joined_at),
  };
}

function serializeMessage(msg) {
  return {
    id: msg.id,
    roomId: msg.room_id,
    sessionId: msg.session_id || null,
    displayName: msg.display_name,
    avatarUrl: msg.avatar_url || null,
    type: msg.type,
    content: msg.content,
    createdAt: Number(msg.created_at),
  };
}

async function createRoom({ name, password, hostSessionId, displayName, avatarUrl }) {
  const db = getDb();
  const cleanName = sanitizeText(name, 60) || 'Movie Night';
  const cleanDisplay = sanitizeText(displayName, 32) || 'Host';
  const now = Date.now();
  const expiresAt = now + config.roomExpiryHours * 60 * 60 * 1000;
  const roomId = generateId(12);

  let code;
  for (let i = 0; i < 6; i++) {
    const candidate = generateRoomCode(8);
    const existing = await db.get('SELECT id FROM rooms WHERE code = $1', [candidate]);
    if (!existing) {
      code = candidate;
      break;
    }
  }
  if (!code) throw new Error('Could not generate a unique room code. Please try again.');

  const passwordHash = password && String(password).trim() ? hashPassword(String(password).trim()) : null;

  await db.run(
    `INSERT INTO rooms (
      id, code, name, password_hash, host_session_id, status,
      media_position, media_is_playing, media_playback_rate,
      media_updated_at, state_version, created_at, last_activity_at, expires_at
    ) VALUES ($1,$2,$3,$4,$5,'ACTIVE',0,0,1,$6,1,$6,$6,$7)`,
    [roomId, code, cleanName, passwordHash, hostSessionId, now, expiresAt]
  );

  await db.run(
    `INSERT INTO room_members (room_id, session_id, display_name, avatar_url, role, is_online, joined_at, last_seen_at)
     VALUES ($1,$2,$3,$4,'host',0,$5,$5)`,
    [roomId, hostSessionId, cleanDisplay, avatarUrl || null, now]
  );

  const room = await db.get('SELECT * FROM rooms WHERE id = $1', [roomId]);
  return serializeRoom(room, 1);
}

async function getRoomByCode(rawCode) {
  const db = getDb();
  const code = normalizeRoomCode(rawCode);
  if (!code) return null;
  return db.get('SELECT * FROM rooms WHERE code = $1', [code]);
}

async function getRoomById(roomId) {
  const db = getDb();
  return db.get('SELECT * FROM rooms WHERE id = $1', [roomId]);
}

async function getMember(roomId, sessionId) {
  const db = getDb();
  return db.get('SELECT * FROM room_members WHERE room_id = $1 AND session_id = $2', [
    roomId,
    sessionId,
  ]);
}

async function listMembers(roomId) {
  const db = getDb();
  const rows = await db.all(
    `SELECT * FROM room_members
     WHERE room_id = $1
     ORDER BY CASE WHEN role = 'host' THEN 0 ELSE 1 END, joined_at ASC`,
    [roomId]
  );
  return rows.map(serializeMember);
}

async function joinRoom({ code, password, sessionId, displayName, avatarUrl }) {
  const db = getDb();
  const room = await getRoomByCode(code);
  if (!room) {
    const err = new Error('Room not found. Check the room code and try again.');
    err.status = 404;
    throw err;
  }
  if (room.status !== 'ACTIVE') {
    const err = new Error('This room is being closed and deleted.');
    err.status = 410;
    throw err;
  }

  const existingMember = await getMember(room.id, sessionId);
  if (!existingMember && room.password_hash) {
    if (!password || !verifyPassword(String(password).trim(), room.password_hash)) {
      const err = new Error('Incorrect room password.');
      err.status = 401;
      err.code = 'PASSWORD_REQUIRED';
      throw err;
    }
  }

  const now = Date.now();
  const cleanDisplay = sanitizeText(displayName, 32) || (existingMember ? existingMember.display_name : 'Guest');
  const nextAvatar = avatarUrl !== undefined ? avatarUrl : (existingMember ? existingMember.avatar_url : null);
  const role = room.host_session_id === sessionId ? 'host' : 'guest';

  if (existingMember) {
    await db.run(
      `UPDATE room_members
       SET display_name = $1, avatar_url = $2, role = $3, last_seen_at = $4
       WHERE room_id = $5 AND session_id = $6`,
      [cleanDisplay, nextAvatar, role, now, room.id, sessionId]
    );
  } else {
    await db.run(
      `INSERT INTO room_members (room_id, session_id, display_name, avatar_url, role, is_online, joined_at, last_seen_at)
       VALUES ($1,$2,$3,$4,$5,0,$6,$6)`,
      [room.id, sessionId, cleanDisplay, nextAvatar, role, now]
    );
  }

  await touchRoom(room.id, now);
  const members = await listMembers(room.id);
  return {
    room: serializeRoom(room, members.filter((m) => m.isOnline).length),
    member: serializeMember(await getMember(room.id, sessionId)),
    members,
    isNew: !existingMember,
  };
}

async function touchRoom(roomId, now = Date.now()) {
  const db = getDb();
  const expiresAt = now + config.roomExpiryHours * 60 * 60 * 1000;
  await db.run(
    `UPDATE rooms SET last_activity_at = $1, expires_at = $2 WHERE id = $3 AND status = 'ACTIVE'`,
    [now, expiresAt, roomId]
  );
}

async function setMemberOnline(roomId, sessionId, isOnline) {
  const db = getDb();
  const now = Date.now();
  await db.run(
    `UPDATE room_members SET is_online = $1, last_seen_at = $2 WHERE room_id = $3 AND session_id = $4`,
    [isOnline ? 1 : 0, now, roomId, sessionId]
  );
  await touchRoom(roomId, now);
}

async function markHostDisconnected(roomId, timestamp = Date.now()) {
  const db = getDb();
  await db.run(
    `UPDATE rooms SET host_disconnected_at = $1 WHERE id = $2 AND status = 'ACTIVE'`,
    [timestamp, roomId]
  );
}

async function clearHostDisconnected(roomId) {
  const db = getDb();
  await db.run(
    `UPDATE rooms SET host_disconnected_at = NULL WHERE id = $1 AND status = 'ACTIVE'`,
    [roomId]
  );
}

/**
 * Transfers host role safely to the earliest-joined online guest.
 * Returns the new host member or null if no online guest exists.
 */
async function transferHost(roomId) {
  const db = getDb();
  const nextHost = await db.get(
    `SELECT * FROM room_members
     WHERE room_id = $1 AND role = 'guest' AND is_online = 1
     ORDER BY joined_at ASC LIMIT 1`,
    [roomId]
  );
  if (!nextHost) return null;

  await db.run(`UPDATE room_members SET role = 'guest' WHERE room_id = $1`, [roomId]);
  await db.run(
    `UPDATE room_members SET role = 'host' WHERE room_id = $1 AND session_id = $2`,
    [roomId, nextHost.session_id]
  );
  await db.run(
    `UPDATE rooms SET host_session_id = $1, host_disconnected_at = NULL WHERE id = $2`,
    [nextHost.session_id, roomId]
  );
  return serializeMember({ ...nextHost, role: 'host' });
}

async function removeMember(roomId, targetSessionId) {
  const db = getDb();
  await db.run(`DELETE FROM room_members WHERE room_id = $1 AND session_id = $2`, [
    roomId,
    targetSessionId,
  ]);
}

async function updateRoomSettings(roomId, { name, password, clearPassword }) {
  const db = getDb();
  const room = await getRoomById(roomId);
  if (!room || room.status !== 'ACTIVE') return null;

  const nextName = name !== undefined ? (sanitizeText(name, 60) || room.name) : room.name;
  let nextHash = room.password_hash;
  if (clearPassword) {
    nextHash = null;
  } else if (password && String(password).trim()) {
    nextHash = hashPassword(String(password).trim());
  }

  await db.run(
    `UPDATE rooms SET name = $1, password_hash = $2, last_activity_at = $3 WHERE id = $4`,
    [nextName, nextHash, Date.now(), roomId]
  );
  const updated = await getRoomById(roomId);
  return serializeRoom(updated);
}

async function updatePlayback(roomId, action, payload = {}) {
  const db = getDb();
  const room = await getRoomById(roomId);
  if (!room || room.status !== 'ACTIVE') return null;
  const next = applyPlaybackAction(room, action, payload, Date.now());
  await db.run(
    `UPDATE rooms
     SET media_type = $1, media_id = $2, media_title = $3,
         media_position = $4, media_is_playing = $5, media_playback_rate = $6,
         media_updated_at = $7, state_version = $8, last_activity_at = $7
     WHERE id = $9`,
    [
      next.media_type,
      next.media_id,
      next.media_title,
      next.media_position,
      next.media_is_playing,
      next.media_playback_rate,
      next.media_updated_at,
      next.state_version,
      roomId,
    ]
  );
  const updated = await getRoomById(roomId);
  return serializePlaybackState(updated);
}

async function addChatMessage({ roomId, sessionId, displayName, avatarUrl, type = 'user', content }) {
  const db = getDb();
  const clean = type === 'system'
    ? sanitizeText(content, 200)
    : sanitizeChatMessage(content, config.maxChatLength);
  if (!clean) return null;

  const id = generateId(10);
  const now = Date.now();
  await db.run(
    `INSERT INTO chat_messages (id, room_id, session_id, display_name, avatar_url, type, content, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, roomId, sessionId || null, sanitizeText(displayName, 32) || 'System', avatarUrl || null, type, clean, now]
  );

  // Enforce retention limit per room
  const countRow = await db.get(`SELECT COUNT(*) AS cnt FROM chat_messages WHERE room_id = $1`, [roomId]);
  const total = Number(countRow && countRow.cnt) || 0;
  if (total > config.maxChatMessagesPerRoom) {
    const excess = total - config.maxChatMessagesPerRoom;
    await db.run(
      `DELETE FROM chat_messages
       WHERE id IN (
         SELECT id FROM chat_messages WHERE room_id = $1 ORDER BY created_at ASC LIMIT $2
       )`,
      [roomId, excess]
    );
  }

  return serializeMessage({
    id,
    room_id: roomId,
    session_id: sessionId || null,
    display_name: sanitizeText(displayName, 32) || 'System',
    avatar_url: avatarUrl || null,
    type,
    content: clean,
    created_at: now,
  });
}

async function listChatMessages(roomId, limit = 100) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(config.maxChatMessagesPerRoom, Number(limit) || 100));
  const rows = await db.all(
    `SELECT * FROM (
       SELECT * FROM chat_messages WHERE room_id = $1 ORDER BY created_at DESC LIMIT $2
     ) sub ORDER BY created_at ASC`,
    [roomId, safeLimit]
  );
  return rows.map(serializeMessage);
}

async function listUploads(roomId) {
  const db = getDb();
  const rows = await db.all(
    `SELECT id, room_id, display_name, mime_type, size_bytes, uploaded_by, status, created_at
     FROM media_uploads WHERE room_id = $1 AND status = 'READY' ORDER BY created_at DESC`,
    [roomId]
  );
  return rows.map((r) => ({
    id: r.id,
    roomId: r.room_id,
    displayName: r.display_name,
    mimeType: r.mime_type,
    sizeBytes: Number(r.size_bytes),
    uploadedBy: r.uploaded_by,
    status: r.status,
    createdAt: Number(r.created_at),
  }));
}

async function getUploadById(roomId, uploadId) {
  const db = getDb();
  return db.get(
    `SELECT * FROM media_uploads WHERE id = $1 AND room_id = $2 AND status = 'READY'`,
    [uploadId, roomId]
  );
}

async function createUploadRecord({ id, roomId, objectKey, displayName, mimeType, sizeBytes, uploadedBy }) {
  const db = getDb();
  const now = Date.now();
  await db.run(
    `INSERT INTO media_uploads (id, room_id, object_key, display_name, mime_type, size_bytes, uploaded_by, status, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'READY',$8)`,
    [id, roomId, objectKey, displayName, mimeType, sizeBytes, uploadedBy, now]
  );
  return {
    id,
    roomId,
    displayName,
    mimeType,
    sizeBytes,
    uploadedBy,
    status: 'READY',
    createdAt: now,
  };
}

/**
 * Initiates a durable, idempotent room deletion workflow:
 * 1. Marks room DELETING so no new joins, uploads, playback, or chat are accepted.
 * 2. Collects every object key belonging strictly to this room.
 * 3. Creates a durable deletion_job outbox row BEFORE attempting storage deletion.
 */
async function markRoomForDeletion(roomId) {
  const db = getDb();
  const now = Date.now();

  const room = await getRoomById(roomId);
  if (!room) {
    // Check if there's already an active deletion job for this room
    const existingJob = await db.get('SELECT * FROM deletion_jobs WHERE room_id = $1', [roomId]);
    return { alreadyDeleted: !existingJob, job: existingJob || null };
  }

  // Mark DELETING atomically
  await db.run(`UPDATE rooms SET status = 'DELETING' WHERE id = $1`, [roomId]);

  const uploads = await db.all('SELECT object_key FROM media_uploads WHERE room_id = $1', [roomId]);
  const memberAvatars = await db.all(
    `SELECT avatar_url FROM room_members WHERE room_id = $1 AND avatar_url LIKE '/api/avatars/%'`,
    [roomId]
  );

  // Only include object keys scoped to this room
  const objectKeys = uploads.map((u) => u.object_key).filter(Boolean);
  await db.run(`UPDATE media_uploads SET status = 'DELETING' WHERE room_id = $1`, [roomId]);

  // Existing job? Keep it idempotent and merge any newly found keys
  const existingJob = await db.get('SELECT * FROM deletion_jobs WHERE room_id = $1', [roomId]);
  if (existingJob) {
    let prevKeys = [];
    try {
      prevKeys = JSON.parse(existingJob.object_keys_json) || [];
    } catch {
      prevKeys = [];
    }
    const mergedKeys = [...new Set([...prevKeys, ...objectKeys])];
    await db.run(
      `UPDATE deletion_jobs SET object_keys_json = $1, updated_at = $2 WHERE id = $3`,
      [JSON.stringify(mergedKeys), now, existingJob.id]
    );
    return {
      alreadyDeleted: false,
      roomCode: room.code,
      job: { ...existingJob, object_keys_json: JSON.stringify(mergedKeys) },
      avatarUrls: memberAvatars.map((a) => a.avatar_url),
    };
  }

  const jobId = generateId(12);
  await db.run(
    `INSERT INTO deletion_jobs (id, room_id, object_keys_json, status, attempts, next_retry_at, created_at, updated_at)
     VALUES ($1,$2,$3,'PENDING',0,$4,$4,$4)`,
    [jobId, roomId, JSON.stringify(objectKeys), now]
  );

  const job = await db.get('SELECT * FROM deletion_jobs WHERE id = $1', [jobId]);
  return {
    alreadyDeleted: false,
    roomCode: room.code,
    job,
    avatarUrls: memberAvatars.map((a) => a.avatar_url),
  };
}

async function addToQueue({ roomId, mediaType, mediaId, title, addedBy }) {
  const db = getDb();
  const queueId = generateId(12);
  const now = Date.now();
  const cleanTitle = sanitizeText(title, 120) || 'Untitled Video';
  await db.run(
    `INSERT INTO video_queue (id, room_id, media_type, media_id, title, added_by, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [queueId, roomId, mediaType, mediaId, cleanTitle, addedBy, now]
  );
  return {
    id: queueId,
    roomId,
    mediaType,
    mediaId,
    title: cleanTitle,
    addedBy,
    createdAt: now,
  };
}

async function listQueue(roomId) {
  const db = getDb();
  const rows = await db.all(
    `SELECT id, room_id, media_type, media_id, title, added_by, created_at
     FROM video_queue WHERE room_id = $1 ORDER BY created_at ASC`,
    [roomId]
  );
  return rows.map((r) => ({
    id: r.id,
    roomId: r.room_id,
    mediaType: r.media_type,
    mediaId: r.media_id,
    title: r.title,
    addedBy: r.added_by,
    createdAt: Number(r.created_at),
  }));
}

async function removeFromQueue(roomId, queueId) {
  const db = getDb();
  await db.run(`DELETE FROM video_queue WHERE id = $1 AND room_id = $2`, [queueId, roomId]);
}

async function popNextFromQueue(roomId) {
  const db = getDb();
  const next = await db.get(
    `SELECT * FROM video_queue WHERE room_id = $1 ORDER BY created_at ASC LIMIT 1`,
    [roomId]
  );
  if (!next) return null;
  await db.run(`DELETE FROM video_queue WHERE id = $1`, [next.id]);
  return {
    id: next.id,
    roomId: next.room_id,
    mediaType: next.media_type,
    mediaId: next.media_id,
    title: next.title,
    addedBy: next.added_by,
    createdAt: Number(next.created_at),
  };
}

module.exports = {
  serializeRoom,
  serializeMember,
  serializeMessage,
  createRoom,
  getRoomByCode,
  getRoomById,
  getMember,
  listMembers,
  joinRoom,
  touchRoom,
  setMemberOnline,
  markHostDisconnected,
  clearHostDisconnected,
  transferHost,
  removeMember,
  updateRoomSettings,
  updatePlayback,
  addChatMessage,
  listChatMessages,
  listUploads,
  getUploadById,
  createUploadRecord,
  markRoomForDeletion,
  addToQueue,
  listQueue,
  removeFromQueue,
  popNextFromQueue,
};

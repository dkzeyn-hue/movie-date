'use strict';

const crypto = require('crypto');

// Unambiguous alphabet (excludes 0/O, 1/I/L)
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * Generates a cryptographically random, human-readable room code (e.g. "K7M2-P9QX").
 */
function generateRoomCode(length = 8) {
  const bytes = crypto.randomBytes(length);
  let code = '';
  for (let i = 0; i < length; i++) {
    code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
  }
  return code;
}

/**
 * Formats a room code for display ("K7M2-P9QX").
 */
function formatRoomCode(code) {
  const clean = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length === 8) return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  return clean;
}

/**
 * Normalizes a user-supplied room code ("k7m2-p9qx" -> "K7M2P9QX").
 */
function normalizeRoomCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

/**
 * Generates a cryptographically random opaque ID.
 */
function generateId(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * Generates an unpredictable room-scoped object key for cloud/local storage.
 * Never incorporates the user's original filename.
 */
function generateObjectKey(roomId, ext = '') {
  const safeRoom = String(roomId).replace(/[^a-zA-Z0-9_-]/g, '');
  const safeExt = String(ext || '').toLowerCase().replace(/[^a-z0-9.]/g, '');
  const fileId = crypto.randomBytes(18).toString('hex');
  return `rooms/${safeRoom}/${fileId}${safeExt.startsWith('.') ? safeExt : safeExt ? '.' + safeExt : ''}`;
}

/**
 * Hashes a room password with scrypt and a unique random salt.
 */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

/**
 * Verifies a room password using constant-time comparison.
 */
function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, originalHex] = parts;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

/**
 * Signs a session token using HMAC-SHA256.
 */
function signToken(payload, secret) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

/**
 * Verifies an HMAC-SHA256 signed session token. Returns payload or null.
 */
function verifySignedToken(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;
  const data = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  const expected = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    return JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * Generates an SHA-256 hash of a raw token for safe DB lookup/storage.
 */
function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

module.exports = {
  generateRoomCode,
  formatRoomCode,
  normalizeRoomCode,
  generateId,
  generateObjectKey,
  hashPassword,
  verifyPassword,
  signToken,
  verifySignedToken,
  hashToken,
};

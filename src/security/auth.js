'use strict';

const config = require('../config');
const { generateId, signToken, verifySignedToken } = require('./crypto');

const SESSION_COOKIE_NAME = 'md_session';

function parseCookieHeader(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    cookies[key] = decodeURIComponent(val);
  }
  return cookies;
}

function getCookieOptions() {
  return {
    httpOnly: true,
    sameSite: config.isProd ? 'lax' : 'lax',
    secure: config.isProd,
    path: '/',
    maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
  };
}

/**
 * Ensures every visitor gets a cryptographically signed guest identity (sessionId).
 * Accepts either an HttpOnly cookie or an X-Session-Token header (useful for tests/API clients).
 */
function ensureSession(req, res, next) {
  const rawToken =
    (req.cookies && req.cookies[SESSION_COOKIE_NAME]) ||
    req.get('x-session-token') ||
    null;

  let payload = verifySignedToken(rawToken, config.sessionSecret);
  if (!payload || !payload.sid || typeof payload.sid !== 'string') {
    payload = {
      sid: generateId(16),
      iat: Date.now(),
    };
    const signed = signToken(payload, config.sessionSecret);
    res.cookie(SESSION_COOKIE_NAME, signed, getCookieOptions());
    req.sessionToken = signed;
  } else {
    req.sessionToken = rawToken;
  }

  req.sessionId = payload.sid;
  next();
}

/**
 * Extracts and verifies the session ID from a Socket.IO handshake.
 */
function verifySocketSession(handshake) {
  const cookies = parseCookieHeader(handshake.headers && handshake.headers.cookie);
  const rawToken =
    (handshake.auth && handshake.auth.sessionToken) ||
    cookies[SESSION_COOKIE_NAME] ||
    null;

  const payload = verifySignedToken(rawToken, config.sessionSecret);
  if (!payload || !payload.sid || typeof payload.sid !== 'string') {
    return null;
  }
  return { sessionId: payload.sid, sessionToken: rawToken };
}

module.exports = {
  SESSION_COOKIE_NAME,
  ensureSession,
  verifySocketSession,
  parseCookieHeader,
  getCookieOptions,
};

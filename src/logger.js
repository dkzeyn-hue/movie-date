'use strict';

const REDACT_KEYS = new Set([
  'password',
  'passwordhash',
  'password_hash',
  'token',
  'sessiontoken',
  'session_token',
  'secret',
  'secretaccesskey',
  'accesskeyid',
  'authorization',
  'cookie',
  'signedurl',
  'url',
  'databaseurl',
  'youtubeapikey',
]);

function redact(value, depth = 0) {
  if (depth > 4 || value == null) return value;
  if (typeof value === 'string') {
    // Redact presigned query strings or bearer tokens if accidentally logged
    if (/X-Amz-Signature=/i.test(value)) return '[REDACTED_SIGNED_URL]';
    if (/^Bearer\s+/i.test(value)) return 'Bearer [REDACTED]';
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redact(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (REDACT_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redact(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function log(level, message, meta) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg: message,
  };
  if (meta !== undefined) {
    entry.meta = redact(meta);
  }
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

module.exports = {
  info: (msg, meta) => log('info', msg, meta),
  warn: (msg, meta) => log('warn', msg, meta),
  error: (msg, meta) => log('error', msg, meta),
  redact,
};

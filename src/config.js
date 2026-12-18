'use strict';

const path = require('path');
const crypto = require('crypto');

const nodeEnv = process.env.NODE_ENV || 'development';
const isProd = nodeEnv === 'production';

// Ephemeral fallback secret for local dev only; never rely on this in production.
const rawSecret = process.env.SESSION_SECRET;
const sessionSecret =
  rawSecret && rawSecret !== 'change-me-to-a-long-random-secret-in-production'
    ? rawSecret
    : isProd
      ? (() => {
          throw new Error('SESSION_SECRET environment variable must be set to a secure random value in production.');
        })()
      : crypto.randomBytes(48).toString('hex');

const rawOrigins = (process.env.APP_ORIGIN || 'http://localhost:8000')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const hasS3Config = Boolean(
  process.env.S3_ENDPOINT &&
  process.env.S3_BUCKET &&
  process.env.S3_ACCESS_KEY_ID &&
  process.env.S3_SECRET_ACCESS_KEY
);

const requestedStorageMode = (process.env.STORAGE_MODE || '').toLowerCase();
const storageMode = requestedStorageMode || (hasS3Config ? 's3' : 'local');

if (isProd && storageMode !== 's3') {
  console.warn(
    '[WARN] Running in production with STORAGE_MODE=' + storageMode +
    '. Configure S3-compatible object storage (S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY) for reliable temporary room storage on Render.'
  );
}

const config = {
  nodeEnv,
  isProd,
  port: Number(process.env.PORT) || 8000,
  host: process.env.HOST || '0.0.0.0',
  allowedOrigins: rawOrigins,
  sessionSecret,

  // Database
  databaseUrl: process.env.DATABASE_URL || '',
  databasePath: path.resolve(process.env.DATABASE_PATH || './data/movie-date.sqlite'),

  // Storage
  storageMode, // 's3' | 'local'
  uploadDir: path.resolve(process.env.UPLOAD_DIR || './uploads'),
  avatarDir: path.resolve(process.env.UPLOAD_DIR || './uploads', 'avatars'),
  storageStreamMode: (process.env.STORAGE_STREAM_MODE || 'proxy').toLowerCase(), // 'proxy' | 'presigned'
  s3: {
    endpoint: process.env.S3_ENDPOINT || '',
    region: process.env.S3_REGION || 'auto',
    bucket: process.env.S3_BUCKET || '',
    accessKeyId: process.env.S3_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
    forcePathStyle: String(process.env.S3_FORCE_PATH_STYLE || 'false').toLowerCase() === 'true',
    presignedTtlSeconds: Math.max(15, Math.min(300, Number(process.env.S3_PRESIGNED_TTL_SECONDS) || 60)),
  },

  // Limits & Lifecycle
  maxUploadBytes: Math.max(1, Number(process.env.MAX_UPLOAD_MB) || 250) * 1024 * 1024,
  maxUploadMb: Math.max(1, Number(process.env.MAX_UPLOAD_MB) || 250),
  maxAvatarBytes: Math.max(1, Number(process.env.MAX_AVATAR_MB) || 2) * 1024 * 1024,
  maxAvatarMb: Math.max(1, Number(process.env.MAX_AVATAR_MB) || 2),
  maxChatMessagesPerRoom: Math.max(20, Number(process.env.MAX_CHAT_MESSAGES_PER_ROOM) || 200),
  maxChatLength: Math.max(50, Math.min(2000, Number(process.env.MAX_CHAT_LENGTH) || 500)),
  roomExpiryHours: Math.max(1, Number(process.env.ROOM_EXPIRY_HOURS) || 12),
  hostDisconnectGraceSeconds: Math.max(10, Number(process.env.HOST_DISCONNECT_GRACE_SECONDS) || 60),

  // Cleanup worker
  cleanupIntervalSeconds: Math.max(10, Number(process.env.CLEANUP_INTERVAL_SECONDS) || 30),
  cleanupMaxRetries: Math.max(1, Number(process.env.CLEANUP_MAX_RETRIES) || 12),
  cleanupBaseBackoffSeconds: Math.max(5, Number(process.env.CLEANUP_BASE_BACKOFF_SECONDS) || 15),

  // YouTube (optional)
  youtubeApiKey: (process.env.YOUTUBE_API_KEY || '').trim(),
};

module.exports = config;

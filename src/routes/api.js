'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const multer = require('multer');
const rateLimit = require('express-rate-limit');

const config = require('../config');
const logger = require('../logger');
const { getDb } = require('../db');
const { getStorage } = require('../storage');
const { generateId, generateObjectKey } = require('../security/crypto');
const {
  ALLOWED_VIDEO_EXTENSIONS,
  ALLOWED_VIDEO_MIMES,
  sanitizeDisplayFilename,
  parseYouTubeVideoId,
  detectVideoSignature,
  readFileHead,
} = require('../security/validate');
const {
  createRoom,
  getRoomByCode,
  getRoomById,
  getMember,
  listMembers,
  joinRoom,
  removeMember,
  updateRoomSettings,
  updatePlayback,
  listChatMessages,
  listUploads,
  getUploadById,
  createUploadRecord,
  markRoomForDeletion,
  serializeRoom,
  addToQueue,
  listQueue,
  removeFromQueue,
  popNextFromQueue,
} = require('../services/roomService');
const { processDeletionJob, deleteSingleUpload } = require('../services/cleanupWorker');
const { searchYouTube, getYouTubeVideoInfo } = require('../services/youtube');

function createApiRouter({ getIo }) {
  const router = express.Router();

  // Temp folder strictly for incoming Multer chunks before uploading to S3/local storage
  const tempDir = path.join(os.tmpdir(), 'movie-date-uploads');
  fs.mkdirSync(tempDir, { recursive: true });

  const uploadVideo = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, tempDir),
      filename: (_req, _file, cb) => cb(null, `in-${generateId(16)}.tmp`),
    }),
    limits: {
      fileSize: config.maxUploadBytes,
      files: 1,
    },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase();
      if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
        return cb(new Error('Unsupported video format. Please upload MP4, WebM, or MOV.'));
      }
      if (!ALLOWED_VIDEO_MIMES.has(file.mimetype)) {
        return cb(new Error('Invalid video MIME type. Please upload MP4, WebM, or MOV.'));
      }
      cb(null, true);
    },
  });

  // Rate limiters
  const createRoomLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 25,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many rooms created recently. Please wait a few minutes.' },
  });

  const joinRoomLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 40,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many join attempts. Please wait a few minutes.' },
  });

  const youtubeLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'YouTube search rate limit reached. Try again shortly.' },
  });

  const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many uploads. Please wait a few minutes.' },
  });

  // Health endpoint for Render & monitoring
  router.get('/health', async (_req, res) => {
    try {
      const db = getDb();
      await db.get('SELECT 1 AS ok');
      return res.json({
        status: 'ok',
        db: db.dialect,
        storage: config.storageMode,
        uptimeSeconds: Math.round(process.uptime()),
      });
    } catch (err) {
      logger.error('Health check failed', { error: err.message });
      return res.status(503).json({ status: 'error' });
    }
  });

  // Public runtime configuration (never contains secrets!)
  router.get('/config', (req, res) => {
    res.json({
      sessionId: req.sessionId,
      sessionToken: req.sessionToken,
      youtubeSearchEnabled: Boolean(config.youtubeApiKey),
      maxUploadMb: config.maxUploadMb,
      maxAvatarMb: config.maxAvatarMb,
      maxChatLength: config.maxChatLength,
      roomExpiryHours: config.roomExpiryHours,
      hostDisconnectGraceSeconds: config.hostDisconnectGraceSeconds,
      storageMode: config.storageMode,
      storageStreamMode: config.storageStreamMode,
    });
  });

  // Create room
  router.post('/rooms', createRoomLimiter, async (req, res, next) => {
    try {
      const { name, password, displayName, avatarUrl } = req.body || {};
      const safeAvatar =
        typeof avatarUrl === 'string' && /^\/api\/avatars\/[a-f0-9]{32}\.(png|jpg|webp|gif)$/.test(avatarUrl)
          ? avatarUrl
          : null;

      const room = await createRoom({
        name,
        password,
        hostSessionId: req.sessionId,
        displayName,
        avatarUrl: safeAvatar,
      });

      const members = await listMembers(room.id);
      return res.status(201).json({
        room,
        members,
        role: 'host',
        inviteUrl: `${getBaseUrl(req)}/?room=${encodeURIComponent(room.rawCode)}`,
      });
    } catch (err) {
      next(err);
    }
  });

  // Check basic public room metadata before joining (no sensitive fields)
  router.get('/rooms/:code/info', async (req, res, next) => {
    try {
      const room = await getRoomByCode(req.params.code);
      if (!room) {
        return res.status(404).json({ error: 'Room not found.' });
      }
      if (room.status !== 'ACTIVE') {
        return res.status(410).json({ error: 'This room is being deleted.' });
      }
      const existingMember = await getMember(room.id, req.sessionId);
      return res.json({
        code: serializeRoom(room).code,
        rawCode: room.code,
        name: room.name,
        hasPassword: Boolean(room.password_hash),
        isMember: Boolean(existingMember),
        role: existingMember ? existingMember.role : null,
      });
    } catch (err) {
      next(err);
    }
  });

  // Join room
  router.post('/rooms/:code/join', joinRoomLimiter, async (req, res, next) => {
    try {
      const { password, displayName, avatarUrl } = req.body || {};
      const safeAvatar =
        typeof avatarUrl === 'string' && /^\/api\/avatars\/[a-f0-9]{32}\.(png|jpg|webp|gif)$/.test(avatarUrl)
          ? avatarUrl
          : undefined;

      const result = await joinRoom({
        code: req.params.code,
        password,
        sessionId: req.sessionId,
        displayName,
        avatarUrl: safeAvatar,
      });

      const [messages, uploads] = await Promise.all([
        listChatMessages(result.room.id, 100),
        listUploads(result.room.id),
      ]);

      return res.json({
        ...result,
        role: result.member.role,
        messages,
        uploads,
        inviteUrl: `${getBaseUrl(req)}/?room=${encodeURIComponent(result.room.rawCode)}`,
      });
    } catch (err) {
      next(err);
    }
  });

  // Fetch room state (members only)
  router.get('/rooms/:code', async (req, res, next) => {
    try {
      const room = await getRoomByCode(req.params.code);
      if (!room) return res.status(404).json({ error: 'Room not found.' });
      if (room.status !== 'ACTIVE') {
        return res.status(410).json({ error: 'This room is closing or deleted.' });
      }
      const member = await getMember(room.id, req.sessionId);
      if (!member) return res.status(403).json({ error: 'Join this room first.' });

      const [members, messages, uploads] = await Promise.all([
        listMembers(room.id),
        listChatMessages(room.id, 100),
        listUploads(room.id),
      ]);

      return res.json({
        room: serializeRoom(room, members.filter((m) => m.isOnline).length),
        role: member.role,
        members,
        messages,
        uploads,
        inviteUrl: `${getBaseUrl(req)}/?room=${encodeURIComponent(room.code)}`,
      });
    } catch (err) {
      next(err);
    }
  });

  // Update room settings (host only)
  router.patch('/rooms/:code/settings', async (req, res, next) => {
    try {
      const ctx = await requireHost(req, res);
      if (!ctx) return;

      const updated = await updateRoomSettings(ctx.room.id, {
        name: req.body && req.body.name,
        password: req.body && req.body.password,
        clearPassword: Boolean(req.body && req.body.clearPassword),
      });

      const io = getIo();
      if (io && updated) {
        io.to(ctx.room.id).emit('room:updated', { room: updated });
      }

      return res.json({ room: updated });
    } catch (err) {
      next(err);
    }
  });

  // Remove a member (host only)
  router.delete('/rooms/:code/members/:targetSessionId', async (req, res, next) => {
    try {
      const ctx = await requireHost(req, res);
      if (!ctx) return;

      const targetId = req.params.targetSessionId;
      if (targetId === req.sessionId) {
        return res.status(400).json({ error: 'Use Close Room to leave and delete the room.' });
      }

      await removeMember(ctx.room.id, targetId);
      const members = await listMembers(ctx.room.id);

      const io = getIo();
      if (io) {
        io.to(ctx.room.id).emit('room:members', { members });
        // Disconnect target sockets in this room
        const sockets = await io.in(ctx.room.id).fetchSockets();
        for (const s of sockets) {
          if (s.data && s.data.sessionId === targetId) {
            s.emit('room:kicked', { message: 'You were removed by the host.' });
            s.leave(ctx.room.id);
            s.disconnect(true);
          }
        }
      }

      return res.json({ removed: true, members });
    } catch (err) {
      next(err);
    }
  });

  // Delete / Close room (host only) — durable cleanup workflow
  router.delete('/rooms/:code', async (req, res, next) => {
    try {
      const room = await getRoomByCode(req.params.code);
      if (!room) {
        return res.json({ status: 'deleted', message: 'Room has already been deleted.' });
      }
      if (room.host_session_id !== req.sessionId) {
        return res.status(403).json({ error: 'Only the host can delete this room.' });
      }

      // 1. Mark DELETING & create durable deletion_job BEFORE touching storage
      const deletion = await markRoomForDeletion(room.id);

      // 2. Immediately notify & disconnect all sockets in this room
      const io = getIo();
      if (io) {
        io.to(room.id).emit('room:closing', {
          status: 'deleting',
          message: 'Host closed this room. Cleaning up room data and uploaded videos...',
        });
        const sockets = await io.in(room.id).fetchSockets();
        for (const s of sockets) {
          s.leave(room.id);
          s.disconnect(true);
        }
      }

      if (deletion.alreadyDeleted || !deletion.job) {
        return res.json({ status: 'deleted', message: 'Room deleted.' });
      }

      // 3. Attempt immediate cleanup; if provider fails, worker retries with exponential backoff
      const outcome = await processDeletionJob(deletion.job);
      if (outcome.status === 'deleted') {
        return res.json({
          status: 'deleted',
          message: 'Room and all associated videos, chat, and member data have been deleted.',
        });
      }

      return res.status(202).json({
        status: 'pending',
        message: 'Room closed and locked. Storage cleanup is pending and will retry automatically.',
      });
    } catch (err) {
      next(err);
    }
  });

  // Check deletion status for a room ID/code (host cleanup indicator)
  router.get('/rooms/:code/cleanup-status', async (req, res, next) => {
    try {
      const room = await getRoomByCode(req.params.code);
      if (!room) {
        return res.json({ status: 'deleted' });
      }
      const db = getDb();
      const job = await db.get('SELECT status, attempts, next_retry_at FROM deletion_jobs WHERE room_id = $1', [
        room.id,
      ]);
      if (!job) {
        return res.json({ status: room.status === 'ACTIVE' ? 'active' : 'deleting' });
      }
      return res.json({
        status: job.status === 'FAILED' ? 'failed' : 'pending',
        attempts: Number(job.attempts),
        nextRetryAt: Number(job.next_retry_at),
      });
    } catch (err) {
      next(err);
    }
  });

  // YouTube search (backend proxy using official YouTube Data API v3)
  router.get('/youtube/search', youtubeLimiter, async (req, res, next) => {
    try {
      const q = req.query.q || '';
      const data = await searchYouTube(q, 10);
      return res.json(data);
    } catch (err) {
      if (err.status === 429) {
        return res.status(429).json({ error: 'YouTube API quota exceeded. Paste a YouTube link instead.' });
      }
      next(err);
    }
  });

  // Parse/validate a pasted YouTube URL or video ID
  router.post('/youtube/resolve', youtubeLimiter, async (req, res, next) => {
    try {
      const raw = req.body && req.body.input;
      const videoId = parseYouTubeVideoId(raw);
      if (!videoId) {
        return res.status(400).json({
          error: 'Please enter a valid YouTube watch URL, youtu.be link, Shorts URL, or 11-character video ID.',
        });
      }
      const info = await getYouTubeVideoInfo(videoId);
      if (info && info.embeddable === false) {
        return res.status(400).json({
          error: 'This YouTube video does not allow embedding. Please choose another video.',
        });
      }
      return res.json({
        videoId,
        title: (info && info.title) || `YouTube Video (${videoId})`,
        channelTitle: (info && info.channelTitle) || '',
        duration: (info && info.duration) || '',
      });
    } catch (err) {
      next(err);
    }
  });

  // Upload a video file to a room (host only)
  router.post('/rooms/:code/uploads', uploadLimiter, async (req, res) => {
    let ctx;
    try {
      ctx = await requireHost(req, res);
    } catch {
      return res.status(500).json({ error: 'Could not verify room host permissions.' });
    }
    if (!ctx) return;

    uploadVideo.single('video')(req, res, async (err) => {
      if (err) {
        const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        const msg =
          err.code === 'LIMIT_FILE_SIZE'
            ? `Video exceeds the maximum allowed size (${config.maxUploadMb} MB).`
            : err.code === 'ENOSPC'
              ? 'Server ran out of temporary disk space for this upload.'
              : err.message || 'Upload failed.';
        return res.status(status).json({ error: msg });
      }

      if (!req.file) {
        return res.status(400).json({ error: 'No video file provided.' });
      }

      const tempPath = req.file.path;
      try {
        // Re-check room status after upload completes (in case host closed room mid-upload)
        const latestRoom = await getRoomById(ctx.room.id);
        if (!latestRoom || latestRoom.status !== 'ACTIVE') {
          fs.unlink(tempPath, () => {});
          return res.status(410).json({ error: 'Room is no longer active.' });
        }

        // Verify magic bytes signature
        const head = readFileHead(tempPath, 32);
        const detected = detectVideoSignature(head);
        if (!detected) {
          fs.unlink(tempPath, () => {});
          return res.status(400).json({
            error: 'Invalid video file signature. Only valid MP4, WebM, and MOV containers are allowed.',
          });
        }

        const ext = detected === 'webm' ? '.webm' : detected === 'mov' ? '.mov' : '.mp4';
        const mimeType =
          detected === 'webm' ? 'video/webm' : detected === 'mov' ? 'video/quicktime' : 'video/mp4';

        const uploadId = generateId(12);
        const objectKey = generateObjectKey(ctx.room.id, ext);
        const displayName = sanitizeDisplayFilename(req.file.originalname, 120);

        const storage = getStorage();
        await storage.putFile(objectKey, tempPath, mimeType);

        const record = await createUploadRecord({
          id: uploadId,
          roomId: ctx.room.id,
          objectKey,
          displayName,
          mimeType,
          sizeBytes: req.file.size,
          uploadedBy: req.sessionId,
        });

        // Notify room members of updated upload list
        const uploads = await listUploads(ctx.room.id);
        const io = getIo();
        if (io) {
          io.to(ctx.room.id).emit('room:uploads', { uploads });
        }

        return res.status(201).json({ upload: record, uploads });
      } catch (storageErr) {
        logger.error('Video upload storage error', { roomId: ctx.room.id, error: storageErr.message });
        return res.status(500).json({
          error:
            storageErr.code === 'ENOSPC'
              ? 'Insufficient storage space to save this video.'
              : 'Failed to store uploaded video. Check storage configuration.',
        });
      } finally {
        fs.unlink(tempPath, () => {});
      }
    });
  });

  // Delete a single uploaded video (host only)
  router.delete('/rooms/:code/uploads/:uploadId', async (req, res, next) => {
    try {
      const ctx = await requireHost(req, res);
      if (!ctx) return;

      const upload = await getUploadById(ctx.room.id, req.params.uploadId);
      if (!upload) {
        return res.status(404).json({ error: 'Uploaded video not found.' });
      }

      await deleteSingleUpload(ctx.room.id, upload);

      // If deleted video was currently loaded in the player, clear playback state
      const io = getIo();
      if (ctx.room.media_type === 'upload' && ctx.room.media_id === upload.id) {
        const nextPlayback = await updatePlayback(ctx.room.id, 'clear');
        if (io && nextPlayback) {
          io.to(ctx.room.id).emit('playback:state', nextPlayback);
        }
      }

      const uploads = await listUploads(ctx.room.id);
      if (io) {
        io.to(ctx.room.id).emit('room:uploads', { uploads });
      }

      return res.json({ deleted: true, uploads });
    } catch (err) {
      next(err);
    }
  });

  // Authenticated video stream endpoint (supports HTTP Range seeking + presigned URL redirect option)
  router.get('/rooms/:code/uploads/:uploadId/stream', async (req, res, next) => {
    try {
      const room = await getRoomByCode(req.params.code);
      if (!room || room.status !== 'ACTIVE') {
        return res.status(404).json({ error: 'Room not found or closing.' });
      }

      // Strictly verify room membership BEFORE serving private room files
      const member = await getMember(room.id, req.sessionId);
      if (!member) {
        return res.status(403).json({ error: 'Forbidden: join this room to watch this video.' });
      }

      const upload = await getUploadById(room.id, req.params.uploadId);
      if (!upload) {
        return res.status(404).json({ error: 'Video not found.' });
      }

      const storage = getStorage();
      if (config.storageStreamMode === 'presigned' && storage.mode === 's3') {
        const signedUrl = await storage.getSignedPlayUrl(upload.object_key, upload.mime_type);
        if (signedUrl) {
          res.setHeader('Cache-Control', 'private, no-store, max-age=0');
          return res.redirect(302, signedUrl);
        }
      }

      await storage.streamObject(upload.object_key, req, res, upload.mime_type);
    } catch (err) {
      next(err);
    }
  });

  // List queue
  router.get('/rooms/:code/queue', async (req, res, next) => {
    try {
      const room = await getRoomByCode(req.params.code);
      if (!room) return res.status(404).json({ error: 'Room not found.' });
      const queue = await listQueue(room.id);
      return res.json({ queue });
    } catch (err) {
      next(err);
    }
  });

  // Add to queue
  router.post('/rooms/:code/queue', async (req, res, next) => {
    try {
      const room = await getRoomByCode(req.params.code);
      if (!room) return res.status(404).json({ error: 'Room not found.' });
      const member = await getMember(room.id, req.sessionId);
      if (!member) return res.status(403).json({ error: 'Join this room first.' });

      const { mediaType, mediaId, title } = req.body || {};
      if (!mediaType || !mediaId) {
        return res.status(400).json({ error: 'mediaType and mediaId are required.' });
      }

      const item = await addToQueue({
        roomId: room.id,
        mediaType,
        mediaId,
        title: title || mediaId,
        addedBy: member.display_name,
      });

      const io = getIo();
      if (io) {
        io.to(room.id).emit('queue:updated', { queue: await listQueue(room.id) });
      }

      return res.json({ item });
    } catch (err) {
      next(err);
    }
  });

  // Remove from queue
  router.delete('/rooms/:code/queue/:queueId', async (req, res, next) => {
    try {
      const room = await getRoomByCode(req.params.code);
      if (!room) return res.status(404).json({ error: 'Room not found.' });
      const member = await getMember(room.id, req.sessionId);
      if (!member) return res.status(403).json({ error: 'Join this room first.' });

      await removeFromQueue(room.id, req.params.queueId);

      const io = getIo();
      if (io) {
        io.to(room.id).emit('queue:updated', { queue: await listQueue(room.id) });
      }

      return res.json({ success: true });
    } catch (err) {
      next(err);
    }
  });

  // Helper: verify room is ACTIVE and caller is the authoritative host
  async function requireHost(req, res) {
    const room = await getRoomByCode(req.params.code);
    if (!room) {
      res.status(404).json({ error: 'Room not found.' });
      return null;
    }
    if (room.status !== 'ACTIVE') {
      res.status(410).json({ error: 'This room is closing or deleted.' });
      return null;
    }
    if (room.host_session_id !== req.sessionId) {
      res.status(403).json({ error: 'Only the host can perform this action.' });
      return null;
    }
    return { room };
  }

  function getBaseUrl(req) {
    if (config.isProd && config.allowedOrigins.length > 0) {
      return config.allowedOrigins[0];
    }
    const proto = req.get('x-forwarded-proto') || req.protocol;
    return `${proto}://${req.get('host')}`;
  }

  return router;
}

module.exports = { createApiRouter };

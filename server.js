'use strict';

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const { Server } = require('socket.io');

const config = require('./src/config');
const logger = require('./src/logger');
const { initDb } = require('./src/db');
const { initStorage } = require('./src/storage');
const { ensureSession } = require('./src/security/auth');
const { createApiRouter } = require('./src/routes/api');
const avatarsRouter = require('./src/routes/avatars');
const { registerSocketHandlers } = require('./src/socket/handlers');
const { startCleanupWorker, stopCleanupWorker } = require('./src/services/cleanupWorker');

function createOriginValidator() {
  return (origin, callback) => {
    // Allow same-origin requests without Origin header (e.g. curl, health checks, mobile webviews)
    if (!origin) return callback(null, true);
    const normalized = origin.replace(/\/+$/, '');
    if (config.allowedOrigins.includes(normalized)) return callback(null, true);
    if (config.isProd) {
      try {
        const parsed = new URL(normalized);
        if (parsed.hostname.endsWith('.onrender.com')) {
          return callback(null, true);
        }
      } catch {}
    }
    if (!config.isProd) {
      // Allow LAN/localhost origins during local development testing
      if (/^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(:\d+)?$/.test(normalized)) {
        return callback(null, true);
      }
    }
    return callback(new Error('Origin not allowed by CORS policy.'));
  };
}

async function createApp() {
  fs.mkdirSync(config.uploadDir, { recursive: true });
  fs.mkdirSync(config.avatarDir, { recursive: true });

  await initDb();
  initStorage();

  const app = express();
  app.set('trust proxy', 1); // Required behind Render's TLS reverse proxy

  // Security headers with CSP allowing YouTube IFrame API & thumbnails
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", 'https://www.youtube.com', 'https://s.ytimg.com'],
          frameSrc: [
            "'self'",
            'https://www.youtube.com',
            'https://www.youtube-nocookie.com',
          ],
          imgSrc: ["'self'", 'data:', 'blob:', 'https://i.ytimg.com', 'https://img.youtube.com'],
          mediaSrc: ["'self'", 'blob:', 'https:'],
          connectSrc: ["'self'", 'ws:', 'wss:', 'https:'],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
        },
      },
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );

  const originValidator = createOriginValidator();
  app.use(
    cors({
      origin: originValidator,
      credentials: true,
    })
  );

  app.use(cookieParser());
  app.use(express.json({ limit: '128kb' }));
  app.use(ensureSession);

  let io = null;
  const server = http.createServer(app);
  io = new Server(server, {
    cors: {
      origin: originValidator,
      credentials: true,
    },
    maxHttpBufferSize: 64 * 1024,
    pingTimeout: 25000,
    pingInterval: 10000,
  });

  registerSocketHandlers(io);

  // API routes
  app.use('/api/avatars', avatarsRouter);
  app.use('/api', createApiRouter({ getIo: () => io }));

  // Static frontend
  const publicDir = path.join(__dirname, 'public');
  app.use(express.static(publicDir, { maxAge: config.isProd ? '1h' : 0 }));

  // SPA fallback (for clean room URLs if opened directly)
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    return res.sendFile(path.join(publicDir, 'index.html'));
  });

  // 404 for unknown API routes
  app.use('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Centralized error handler (no stack traces leaked in production)
  app.use((err, _req, res, _next) => {
    const status = err.status || 500;
    if (status >= 500) {
      logger.error('Unhandled server error', { status, error: err.message });
    }
    res.status(status).json({
      error: status >= 500 && config.isProd ? 'An unexpected server error occurred.' : err.message,
      code: err.code || undefined,
    });
  });

  startCleanupWorker({
    onRoomDeleting: async (roomId) => {
      if (!io) return;
      io.to(roomId).emit('room:closing', {
        status: 'deleting',
        message: 'Room expired and is being cleaned up.',
      });
      const sockets = await io.in(roomId).fetchSockets();
      for (const s of sockets) {
        s.leave(roomId);
        s.disconnect(true);
      }
    },
  });

  return { app, server, io };
}

async function start() {
  const { server } = await createApp();
  server.listen(config.port, config.host, () => {
    logger.info('MOVIE DATE server started', {
      env: config.nodeEnv,
      host: config.host,
      port: config.port,
      storageMode: config.storageMode,
      youtubeSearch: Boolean(config.youtubeApiKey),
    });
    if (!config.isProd) {
      console.log(`\n  MOVIE DATE is running at http://localhost:${config.port}`);
      console.log(`  Press Ctrl+C to stop.\n`);
    }
  });

  const shutdown = () => {
    logger.info('Shutting down MOVIE DATE server...');
    stopCleanupWorker();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  start().catch((err) => {
    logger.error('Fatal startup error', { error: err.message });
    process.exit(1);
  });
}

module.exports = { createApp };

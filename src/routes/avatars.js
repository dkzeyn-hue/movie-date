'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const { generateId } = require('../security/crypto');
const {
  ALLOWED_AVATAR_EXTENSIONS,
  ALLOWED_AVATAR_MIMES,
  detectImageSignature,
  readFileHead,
  isPathInside,
} = require('../security/validate');

const router = express.Router();

fs.mkdirSync(config.avatarDir, { recursive: true });

const uploadAvatar = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, config.avatarDir),
    filename: (_req, _file, cb) => cb(null, `tmp-${generateId(12)}.bin`),
  }),
  limits: {
    fileSize: config.maxAvatarBytes,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_AVATAR_EXTENSIONS.has(ext) || !ALLOWED_AVATAR_MIMES.has(file.mimetype)) {
      return cb(new Error('Only PNG, JPEG, WebP, or GIF images are allowed for avatars.'));
    }
    cb(null, true);
  },
});

const avatarLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many avatar uploads. Please wait a few minutes.' },
});

router.post('/', avatarLimiter, (req, res) => {
  uploadAvatar.single('avatar')(req, res, (err) => {
    if (err) {
      const msg =
        err.code === 'LIMIT_FILE_SIZE'
          ? `Avatar exceeds the ${config.maxAvatarMb} MB limit.`
          : err.message || 'Avatar upload failed.';
      return res.status(400).json({ error: msg });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'No image file provided.' });
    }

    const tempPath = req.file.path;
    try {
      const head = readFileHead(tempPath, 16);
      const detected = detectImageSignature(head);
      if (!detected) {
        fs.unlinkSync(tempPath);
        return res.status(400).json({ error: 'Uploaded file is not a valid image.' });
      }

      const ext = detected === 'jpeg' ? '.jpg' : `.${detected}`;
      const finalName = `${generateId(16)}${ext}`;
      const finalPath = path.join(config.avatarDir, finalName);
      fs.renameSync(tempPath, finalPath);

      return res.status(201).json({
        avatarUrl: `/api/avatars/${finalName}`,
      });
    } catch {
      fs.unlink(tempPath, () => {});
      return res.status(500).json({ error: 'Could not save avatar.' });
    }
  });
});

router.get('/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename || '');
  if (!/^[a-f0-9]{32}\.(png|jpg|webp|gif)$/.test(safeName)) {
    return res.status(404).end();
  }
  const fullPath = path.resolve(config.avatarDir, safeName);
  if (!isPathInside(config.avatarDir, fullPath)) {
    return res.status(400).end();
  }
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.sendFile(fullPath, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

module.exports = router;

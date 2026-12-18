'use strict';

const fs = require('fs');
const path = require('path');
const { isPathInside } = require('../security/validate');

/**
 * Local disk storage adapter — FOR LOCAL DEVELOPMENT ONLY.
 * Do NOT use Render's ephemeral local disk as permanent storage in production.
 */
class LocalStorageAdapter {
  constructor(baseDir) {
    this.mode = 'local';
    this.baseDir = path.resolve(baseDir);
    fs.mkdirSync(this.baseDir, { recursive: true });
  }

  _resolveKey(objectKey) {
    const cleanKey = String(objectKey || '').replace(/^\/+/, '');
    const fullPath = path.resolve(this.baseDir, cleanKey);
    if (!isPathInside(this.baseDir, fullPath)) {
      throw new Error('Invalid storage object key (path traversal blocked).');
    }
    return fullPath;
  }

  async putFile(objectKey, localTempPath) {
    const dest = this._resolveKey(objectKey);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    await fs.promises.copyFile(localTempPath, dest);
  }

  async putBuffer(objectKey, buffer) {
    const dest = this._resolveKey(objectKey);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    await fs.promises.writeFile(dest, buffer);
  }

  async deleteObjects(objectKeys) {
    const deleted = [];
    const errors = [];
    for (const key of objectKeys) {
      if (!key) continue;
      try {
        const target = this._resolveKey(key);
        try {
          await fs.promises.unlink(target);
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
        // Clean up empty room folder if applicable
        const dir = path.dirname(target);
        if (isPathInside(this.baseDir, dir)) {
          const remaining = await fs.promises.readdir(dir).catch(() => ['keep']);
          if (remaining.length === 0) {
            await fs.promises.rmdir(dir).catch(() => {});
          }
        }
        deleted.push(key);
      } catch (err) {
        errors.push({ key, message: err.message });
      }
    }
    return { deleted, errors };
  }

  async getSignedPlayUrl() {
    // Local mode always streams via the authenticated server proxy
    return null;
  }

  async streamObject(objectKey, req, res, contentType) {
    const filePath = this._resolveKey(objectKey);
    let stat;
    try {
      stat = await fs.promises.stat(filePath);
    } catch (err) {
      if (err.code === 'ENOENT') {
        res.status(404).json({ error: 'Video file not found.' });
        return;
      }
      throw err;
    }

    const fileSize = stat.size;
    const rangeHeader = req.headers.range;
    const safeType = contentType || 'video/mp4';

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', safeType);
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');

    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      if (!match) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
        return;
      }
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(parseInt(match[2], 10), fileSize - 1) : fileSize - 1;

      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
        return;
      }

      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', chunkSize);

      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      stream.pipe(res);
    } else {
      res.status(200);
      res.setHeader('Content-Length', fileSize);
      const stream = fs.createReadStream(filePath);
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      stream.pipe(res);
    }
  }

  /**
   * Lists object keys under a given room prefix (for periodic orphan reconciliation).
   */
  async listPrefix(prefix) {
    const cleanPrefix = String(prefix || '').replace(/^\/+/, '');
    const targetDir = path.resolve(this.baseDir, cleanPrefix);
    if (!isPathInside(this.baseDir, targetDir)) return [];
    const results = [];
    async function walk(dir) {
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else {
          results.push(path.relative(targetDir, full).replace(/\\/g, '/'));
        }
      }
    }
    await walk(targetDir);
    return results.map((rel) => `${cleanPrefix.replace(/\/+$/, '')}/${rel}`);
  }
}

module.exports = LocalStorageAdapter;

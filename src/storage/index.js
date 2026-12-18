'use strict';

const config = require('../config');
const logger = require('../logger');

let instance = null;

function createStorage(overrides = {}) {
  if (overrides.adapter) return overrides.adapter;
  const mode = overrides.mode || config.storageMode;

  if (mode === 's3') {
    const S3StorageAdapter = require('./s3Adapter');
    const s3 = { ...config.s3, ...(overrides.s3 || {}) };
    if (!s3.bucket || !s3.accessKeyId || !s3.secretAccessKey) {
      throw new Error(
        'STORAGE_MODE=s3 requires S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY environment variables.'
      );
    }
    logger.info('Initializing S3-compatible object storage adapter', {
      bucket: s3.bucket,
      region: s3.region,
      streamMode: config.storageStreamMode,
    });
    return new S3StorageAdapter(s3);
  }

  const LocalStorageAdapter = require('./localAdapter');
  logger.info('Initializing local disk storage adapter (development only)', {
    uploadDir: config.uploadDir,
  });
  return new LocalStorageAdapter(overrides.uploadDir || config.uploadDir);
}

function initStorage(overrides = {}) {
  instance = createStorage(overrides);
  return instance;
}

function getStorage() {
  if (!instance) {
    throw new Error('Storage not initialized. Call initStorage() first.');
  }
  return instance;
}

module.exports = {
  initStorage,
  getStorage,
  createStorage,
};

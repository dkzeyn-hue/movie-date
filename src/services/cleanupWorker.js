'use strict';

const config = require('../config');
const logger = require('../logger');
const { getDb } = require('../db');
const { getStorage } = require('../storage');
const { markRoomForDeletion } = require('./roomService');

/**
 * Computes exponential backoff delay in milliseconds (capped at 1 hour).
 */
function computeBackoffMs(attempts, baseSeconds = config.cleanupBaseBackoffSeconds) {
  const safeAttempts = Math.max(1, Number(attempts) || 1);
  const seconds = Math.min(3600, baseSeconds * Math.pow(2, safeAttempts - 1));
  return seconds * 1000;
}

/**
 * Executes a single durable deletion job.
 * Only removes DB records and the deletion_job AFTER storage confirms deletion.
 * Returns { status: 'deleted' | 'pending' | 'failed', error? }.
 */
async function processDeletionJob(job, deps = {}) {
  const db = deps.db || getDb();
  const storage = deps.storage || getStorage();
  const maxRetries = deps.maxRetries || config.cleanupMaxRetries;
  const baseBackoffSeconds = deps.baseBackoffSeconds || config.cleanupBaseBackoffSeconds;
  const now = Date.now();

  let objectKeys = [];
  try {
    objectKeys = JSON.parse(job.object_keys_json) || [];
  } catch {
    objectKeys = [];
  }

  // Strictly scope deletion keys to this job's roomId prefix to prevent cross-room deletion
  const safePrefix = `rooms/${job.room_id}/`;
  const scopedKeys = objectKeys.filter((k) => typeof k === 'string' && k.startsWith(safePrefix));

  let storageErrors = [];
  if (scopedKeys.length > 0) {
    try {
      const result = await storage.deleteObjects(scopedKeys);
      storageErrors = result.errors || [];
      if (storageErrors.length > 0) {
        // Retain only the keys that failed so retries are idempotent and minimal
        const failedKeys = storageErrors.map((e) => e.key).filter(Boolean);
        objectKeys = failedKeys;
      } else {
        objectKeys = [];
      }
    } catch (err) {
      storageErrors = [{ key: 'batch', message: err.message || 'Storage deletion error' }];
    }
  } else {
    objectKeys = [];
  }

  if (storageErrors.length === 0) {
    // Also double-check no leftover objects exist under this room prefix if storage supports listPrefix
    if (typeof storage.listPrefix === 'function') {
      try {
        const leftovers = await storage.listPrefix(safePrefix);
        if (leftovers && leftovers.length > 0) {
          const retryDel = await storage.deleteObjects(leftovers);
          if (retryDel.errors && retryDel.errors.length > 0) {
            storageErrors = retryDel.errors;
            objectKeys = retryDel.errors.map((e) => e.key).filter(Boolean);
          }
        }
      } catch (listErr) {
        // Non-fatal if provider temporarily denies list; log and rely on known keys
        logger.warn('Could not verify room prefix listing during cleanup', {
          roomId: job.room_id,
          error: listErr.message,
        });
      }
    }
  }

  if (storageErrors.length > 0) {
    const nextAttempts = (Number(job.attempts) || 0) + 1;
    const isExhausted = nextAttempts >= maxRetries;
    const nextStatus = isExhausted ? 'FAILED' : 'RETRYING';
    const nextRetryAt = now + computeBackoffMs(nextAttempts, baseBackoffSeconds);
    const errSummary = storageErrors
      .slice(0, 3)
      .map((e) => e.message)
      .join('; ')
      .slice(0, 300);

    await db.run(
      `UPDATE deletion_jobs
       SET object_keys_json = $1, status = $2, attempts = $3,
           next_retry_at = $4, last_error = $5, updated_at = $6
       WHERE id = $7`,
      [JSON.stringify(objectKeys), nextStatus, nextAttempts, nextRetryAt, errSummary, now, job.id]
    );

    logger.warn('Room storage cleanup failed; scheduled retry', {
      roomId: job.room_id,
      attempts: nextAttempts,
      status: nextStatus,
      nextRetryAt,
      error: errSummary,
    });

    return { status: isExhausted ? 'failed' : 'pending', attempts: nextAttempts, error: errSummary };
  }

  // Storage deletion confirmed! Now delete all room-scoped database rows.
  await db.run('DELETE FROM chat_messages WHERE room_id = $1', [job.room_id]);
  await db.run('DELETE FROM room_members WHERE room_id = $1', [job.room_id]);
  await db.run('DELETE FROM media_uploads WHERE room_id = $1', [job.room_id]);
  await db.run('DELETE FROM rooms WHERE id = $1', [job.room_id]);
  await db.run('DELETE FROM deletion_jobs WHERE id = $1', [job.id]);

  logger.info('Room cleanup completed and verified', { roomId: job.room_id });
  return { status: 'deleted' };
}

/**
 * Deletes a single uploaded media item inside an active room (host-only).
 * Removes the object from storage first; only removes DB metadata after confirmed deletion.
 */
async function deleteSingleUpload(roomId, upload) {
  const db = getDb();
  const storage = getStorage();
  const safePrefix = `rooms/${roomId}/`;
  if (!upload.object_key || !upload.object_key.startsWith(safePrefix)) {
    throw new Error('Object key does not belong to this room.');
  }

  const res = await storage.deleteObjects([upload.object_key]);
  if (res.errors && res.errors.length > 0) {
    const err = new Error('Storage provider could not confirm deletion. Please retry.');
    err.status = 502;
    throw err;
  }

  await db.run('DELETE FROM media_uploads WHERE id = $1 AND room_id = $2', [upload.id, roomId]);
  return { deleted: true, id: upload.id };
}

/**
 * Runs one pass of the background reconciliation worker:
 * 1. Finds expired rooms and rooms stuck in DELETING without a job, queues durable jobs.
 * 2. Processes all due PENDING/RETRYING deletion jobs.
 */
async function runCleanupPass(deps = {}) {
  const db = deps.db || getDb();
  const now = Date.now();

  // 1. Find expired active rooms
  const expiredRooms = await db.all(
    `SELECT id FROM rooms WHERE status = 'ACTIVE' AND expires_at <= $1`,
    [now]
  );
  for (const r of expiredRooms) {
    try {
      await markRoomForDeletion(r.id);
      if (deps.onRoomDeleting) deps.onRoomDeleting(r.id);
    } catch (err) {
      logger.error('Failed to enqueue expired room cleanup', { roomId: r.id, error: err.message });
    }
  }

  // 2. Find any rooms marked DELETING missing a deletion_job (recovery after crash)
  const stuckRooms = await db.all(
    `SELECT r.id FROM rooms r
     LEFT JOIN deletion_jobs j ON r.id = j.room_id
     WHERE r.status = 'DELETING' AND j.id IS NULL`
  );
  for (const r of stuckRooms) {
    try {
      await markRoomForDeletion(r.id);
    } catch (err) {
      logger.error('Failed to recover stuck DELETING room', { roomId: r.id, error: err.message });
    }
  }

  // 3. Process due deletion jobs
  const dueJobs = await db.all(
    `SELECT * FROM deletion_jobs
     WHERE status IN ('PENDING', 'RETRYING') AND next_retry_at <= $1
     ORDER BY next_retry_at ASC LIMIT 25`,
    [now]
  );

  const summary = { processed: 0, deleted: 0, pending: 0, failed: 0 };
  for (const job of dueJobs) {
    summary.processed += 1;
    const outcome = await processDeletionJob(job, deps);
    if (outcome.status === 'deleted') summary.deleted += 1;
    else if (outcome.status === 'failed') summary.failed += 1;
    else summary.pending += 1;
  }

  return summary;
}

let workerTimer = null;

function startCleanupWorker(deps = {}) {
  if (workerTimer) return;
  const intervalMs = config.cleanupIntervalSeconds * 1000;
  logger.info('Starting background room cleanup worker', {
    intervalSeconds: config.cleanupIntervalSeconds,
    maxRetries: config.cleanupMaxRetries,
  });

  // Run an immediate recovery check on boot (recovers pending jobs after restart)
  setTimeout(() => {
    runCleanupPass(deps).catch((err) => {
      logger.error('Initial cleanup pass failed', { error: err.message });
    });
  }, 2000).unref();

  workerTimer = setInterval(() => {
    runCleanupPass(deps).catch((err) => {
      logger.error('Periodic cleanup pass failed', { error: err.message });
    });
  }, intervalMs);
  if (workerTimer.unref) workerTimer.unref();
}

function stopCleanupWorker() {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
}

module.exports = {
  computeBackoffMs,
  processDeletionJob,
  deleteSingleUpload,
  runCleanupPass,
  startCleanupWorker,
  stopCleanupWorker,
};

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeBackoffMs, processDeletionJob } = require('../../src/services/cleanupWorker');

function createFakeDb(initialJobs) {
  const deletedTables = [];
  const jobs = new Map(initialJobs.map((j) => [j.id, { ...j }]));
  return {
    deletedTables,
    jobs,
    async run(sql, params) {
      if (sql.startsWith('UPDATE deletion_jobs')) {
        const [objectKeysJson, status, attempts, nextRetryAt, lastError, updatedAt, id] = params;
        const cur = jobs.get(id);
        if (cur) {
          jobs.set(id, {
            ...cur,
            object_keys_json: objectKeysJson,
            status,
            attempts,
            next_retry_at: nextRetryAt,
            last_error: lastError,
            updated_at: updatedAt,
          });
        }
        return { changes: 1 };
      }
      if (sql.startsWith('DELETE FROM deletion_jobs')) {
        jobs.delete(params[0]);
        deletedTables.push(`deletion_jobs:${params[0]}`);
        return { changes: 1 };
      }
      const match = /^DELETE FROM (\w+)/.exec(sql);
      if (match) deletedTables.push(`${match[1]}:${params[0]}`);
      return { changes: 1 };
    },
  };
}

test('computeBackoffMs grows exponentially and caps at 1 hour', () => {
  assert.equal(computeBackoffMs(1, 10), 10_000);
  assert.equal(computeBackoffMs(2, 10), 20_000);
  assert.equal(computeBackoffMs(3, 10), 40_000);
  assert.equal(computeBackoffMs(20, 15), 3_600_000);
});

test('processDeletionJob keeps job & retries on temporary storage failure, never deleting DB rows early', async () => {
  const job = {
    id: 'job1',
    room_id: 'roomA',
    object_keys_json: JSON.stringify(['rooms/roomA/video1.mp4']),
    status: 'PENDING',
    attempts: 0,
    next_retry_at: 0,
  };
  const db = createFakeDb([job]);
  let failOnce = true;
  const storage = {
    async deleteObjects(keys) {
      if (failOnce) {
        failOnce = false;
        return { deleted: [], errors: [{ key: keys[0], message: 'Transient 503' }] };
      }
      return { deleted: keys, errors: [] };
    },
    async listPrefix() {
      return [];
    },
  };

  // First attempt fails -> DB records must NOT be deleted; job switches to RETRYING
  const res1 = await processDeletionJob(job, { db, storage, maxRetries: 5, baseBackoffSeconds: 5 });
  assert.equal(res1.status, 'pending');
  assert.equal(db.deletedTables.length, 0);
  const updatedJob = db.jobs.get('job1');
  assert.equal(updatedJob.status, 'RETRYING');
  assert.equal(updatedJob.attempts, 1);

  // Retry succeeds -> storage confirmed, now all room DB rows & job are deleted
  const res2 = await processDeletionJob(updatedJob, { db, storage, maxRetries: 5, baseBackoffSeconds: 5 });
  assert.equal(res2.status, 'deleted');
  assert.equal(db.jobs.has('job1'), false);
  assert.ok(db.deletedTables.includes('chat_messages:roomA'));
  assert.ok(db.deletedTables.includes('room_members:roomA'));
  assert.ok(db.deletedTables.includes('media_uploads:roomA'));
  assert.ok(db.deletedTables.includes('rooms:roomA'));
});

test('processDeletionJob refuses to delete object keys belonging to another room', async () => {
  const job = {
    id: 'job2',
    room_id: 'roomA',
    object_keys_json: JSON.stringify(['rooms/roomA/ok.mp4', 'rooms/roomB/other.mp4']),
    status: 'PENDING',
    attempts: 0,
    next_retry_at: 0,
  };
  const db = createFakeDb([job]);
  const deletedKeys = [];
  const storage = {
    async deleteObjects(keys) {
      deletedKeys.push(...keys);
      return { deleted: keys, errors: [] };
    },
    async listPrefix() {
      return [];
    },
  };

  const res = await processDeletionJob(job, { db, storage });
  assert.equal(res.status, 'deleted');
  assert.deepEqual(deletedKeys, ['rooms/roomA/ok.mp4']);
});

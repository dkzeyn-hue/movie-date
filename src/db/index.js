'use strict';

const config = require('../config');
const logger = require('../logger');

let instance = null;

function createDb(overrides = {}) {
  if (overrides.adapter) return overrides.adapter;
  const dbUrl = overrides.databaseUrl !== undefined ? overrides.databaseUrl : config.databaseUrl;
  const dbPath = overrides.databasePath !== undefined ? overrides.databasePath : config.databasePath;

  if (dbUrl) {
    const PostgresAdapter = require('./postgres');
    logger.info('Initializing PostgreSQL database adapter');
    return new PostgresAdapter(dbUrl);
  }
  const SqliteAdapter = require('./sqlite');
  logger.info('Initializing SQLite database adapter (local development)', { path: dbPath });
  return new SqliteAdapter(dbPath);
}

async function initDb(overrides = {}) {
  instance = createDb(overrides);
  await instance.init();
  return instance;
}

function getDb() {
  if (!instance) {
    throw new Error('Database not initialized. Call initDb() first.');
  }
  return instance;
}

module.exports = {
  initDb,
  getDb,
  createDb,
};

'use strict';

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

class PostgresAdapter {
  constructor(connectionString) {
    this.dialect = 'postgres';
    this.connectionString = connectionString;
    this.pool = null;
  }

  async init() {
    this.pool = new Pool({
      connectionString: this.connectionString,
      ssl:
        process.env.DATABASE_SSL === 'false'
          ? false
          : process.env.NODE_ENV === 'production'
            ? { rejectUnauthorized: false }
            : false,
      max: 10,
      idleTimeoutMillis: 30000,
    });

    const schemaPath = path.join(__dirname, 'schema.sql');
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    await this.pool.query(schemaSql);
  }

  async get(sql, params = []) {
    const res = await this.pool.query(sql, params);
    return res.rows[0] || null;
  }

  async all(sql, params = []) {
    const res = await this.pool.query(sql, params);
    return res.rows;
  }

  async run(sql, params = []) {
    const res = await this.pool.query(sql, params);
    return { changes: res.rowCount || 0 };
  }

  async close() {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }
}

module.exports = PostgresAdapter;

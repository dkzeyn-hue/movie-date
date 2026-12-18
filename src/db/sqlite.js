'use strict';

const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');

/**
 * Translates PostgreSQL-style "$1, $2" positional parameters to SQLite "?" placeholders.
 * Handles repeated references by expanding params in order of appearance.
 */
function translateParams(sql, params = []) {
  const outParams = [];
  const translated = sql.replace(/\$(\d+)/g, (_, numStr) => {
    const idx = Number(numStr) - 1;
    outParams.push(params[idx] === undefined ? null : params[idx]);
    return '?';
  });
  return { sql: translated, params: outParams };
}

/**
 * Pure JavaScript / WebAssembly SQLite adapter using sql.js.
 * Requires zero native compilation or Visual Studio Build Tools on Windows,
 * and works on every Node.js version (v18, v20, v22, v24, v26+).
 */
class SqliteAdapter {
  constructor(dbPath) {
    this.dialect = 'sqlite';
    this.dbPath = dbPath;
    this.db = null;
    this.isMemory = dbPath === ':memory:';
  }

  async init() {
    const SQL = await initSqlJs();
    if (!this.isMemory && fs.existsSync(this.dbPath)) {
      const fileBuffer = fs.readFileSync(this.dbPath);
      this.db = new SQL.Database(fileBuffer);
    } else {
      if (!this.isMemory) {
        fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      }
      this.db = new SQL.Database();
    }

    this.db.run('PRAGMA foreign_keys = ON;');

    const schemaPath = path.join(__dirname, 'schema.sql');
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    this.db.exec(schemaSql);
    this._persist();
  }

  _persist() {
    if (this.isMemory || !this.db) return;
    const data = this.db.export();
    const buffer = Buffer.from(data);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    fs.writeFileSync(this.dbPath, buffer);
  }

  async get(sql, params = []) {
    const t = translateParams(sql, params);
    const stmt = this.db.prepare(t.sql);
    try {
      stmt.bind(t.params);
      if (stmt.step()) {
        return stmt.getAsObject();
      }
      return null;
    } finally {
      stmt.free();
    }
  }

  async all(sql, params = []) {
    const t = translateParams(sql, params);
    const stmt = this.db.prepare(t.sql);
    const rows = [];
    try {
      stmt.bind(t.params);
      while (stmt.step()) {
        rows.push(stmt.getAsObject());
      }
      return rows;
    } finally {
      stmt.free();
    }
  }

  async run(sql, params = []) {
    const t = translateParams(sql, params);
    this.db.run(t.sql, t.params);
    const changes = this.db.getRowsModified();
    this._persist();
    return { changes };
  }

  async close() {
    if (this.db) {
      this._persist();
      this.db.close();
      this.db = null;
    }
  }
}

module.exports = SqliteAdapter;

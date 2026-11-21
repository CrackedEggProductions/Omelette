const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

class SqliteD1Database {
  constructor(database) { this.database = database; }

  prepare(sql) {
    const statement = this.database.prepare(sql);
    let values = [];
    return {
      bind(...input) { values = input; return this; },
      run() { return { meta: { changes: Number(statement.run(...values).changes) } }; },
      first() { return statement.get(...values) || null; },
      all() { return { results: statement.all(...values) }; }
    };
  }

  async batch(statements) {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map((statement) => statement.run());
      this.database.exec('COMMIT');
      return results;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
}

function createDatabase() {
  const database = new DatabaseSync(':memory:');
  const migrations = path.resolve(__dirname, '../../worker/migrations');
  for (const name of fs.readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()) {
    database.exec(fs.readFileSync(path.join(migrations, name), 'utf8'));
  }
  database.prepare('INSERT INTO connections (id, device_secret_hash, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('connection-1', 'test-hash', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');
  return database;
}

module.exports = { SqliteD1Database, createDatabase };

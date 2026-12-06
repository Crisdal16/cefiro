// Datos en un único archivo SQLite (integrado en Node, sin dependencias).
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const HISTORY_DAYS = 90;
const LOG_ROWS = 500;

export function openStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'cefiro.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS scenes (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS rules (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL, last_run TEXT);
    CREATE TABLE IF NOT EXISTS samples (ts INTEGER NOT NULL, zone TEXT NOT NULL, temp REAL, hum REAL, setpoint REAL, is_on INTEGER, demand INTEGER);
    CREATE INDEX IF NOT EXISTS samples_zone_ts ON samples (zone, ts);
    CREATE INDEX IF NOT EXISTS samples_ts ON samples (ts);
    CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, source TEXT NOT NULL, text TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
  `);

  const rowsWithData = (table) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()
    .map((r) => ({ id: r.id, ...JSON.parse(r.data), ...(r.last_run !== undefined ? { lastRun: r.last_run } : {}) }));

  const crud = (table) => ({
    list: () => rowsWithData(table),
    get: (id) => rowsWithData(table).find((r) => r.id === Number(id)) ?? null,
    add: (data) => Number(db.prepare(`INSERT INTO ${table} (data) VALUES (?)`).run(JSON.stringify(data)).lastInsertRowid),
    update: (id, data) => db.prepare(`UPDATE ${table} SET data = ? WHERE id = ?`).run(JSON.stringify(data), Number(id)).changes > 0,
    remove: (id) => db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(Number(id)).changes > 0,
  });

  return {
    get(key) { return db.prepare('SELECT v FROM kv WHERE k = ?').get(key)?.v ?? null; },
    set(key, value) { db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(key, String(value)); },

    scenes: crud('scenes'),
    rules: crud('rules'),
    schedules: {
      ...crud('schedules'),
      markRun: (id, stamp) => db.prepare('UPDATE schedules SET last_run = ? WHERE id = ?').run(stamp, Number(id)),
    },

    addSamples(zones, ts = Date.now()) {
      const ins = db.prepare('INSERT INTO samples (ts, zone, temp, hum, setpoint, is_on, demand) VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const z of zones) ins.run(ts, z.key, z.temp ?? null, z.humidity ?? null, z.setpoint ?? null, z.on ? 1 : 0, (z.compressor ?? z.demand) ? 1 : 0);
      db.prepare('DELETE FROM samples WHERE ts < ?').run(ts - HISTORY_DAYS * 86400e3);
    },
    history(zone, hours) {
      return db.prepare('SELECT ts, temp, hum, setpoint, is_on AS "on", demand FROM samples WHERE zone = ? AND ts >= ? ORDER BY ts')
        .all(zone, Date.now() - hours * 3600e3);
    },

    usageRows(since) {
      return db.prepare('SELECT ts, MAX(demand) AS demand FROM samples WHERE ts >= ? GROUP BY ts ORDER BY ts').all(since);
    },

    log(source, text) {
      db.prepare('INSERT INTO log (ts, source, text) VALUES (?, ?, ?)').run(Date.now(), source, text);
      db.prepare('DELETE FROM log WHERE id <= (SELECT MAX(id) FROM log) - ?').run(LOG_ROWS);
    },
    recentLog(limit = 40) {
      return db.prepare('SELECT ts, source, text FROM log ORDER BY id DESC LIMIT ?').all(limit);
    },

    sessions: {
      add: (hash, expires) => db.prepare('INSERT INTO sessions (hash, expires) VALUES (?, ?)').run(hash, expires),
      valid: (hash) => Boolean(db.prepare('SELECT 1 AS ok FROM sessions WHERE hash = ? AND expires > ?').get(hash, Date.now())),
      remove: (hash) => db.prepare('DELETE FROM sessions WHERE hash = ?').run(hash),
      clear: () => db.exec('DELETE FROM sessions'),
      prune: () => db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now()),
    },

    close() { db.close(); },
  };
}

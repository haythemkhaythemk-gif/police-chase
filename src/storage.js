const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function openDatabase(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS matches (
      match_id TEXT PRIMARY KEY,
      player_id TEXT NOT NULL,
      room_id TEXT NOT NULL,
      role TEXT NOT NULL,
      result TEXT NOT NULL,
      captures INTEGER NOT NULL DEFAULT 0,
      escapes INTEGER NOT NULL DEFAULT 0,
      played_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS maps (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      data TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

function createStorage(dbPath) {
  let db = openDatabase(dbPath);
  const reopen = () => { db = openDatabase(dbPath); };

  function getPlayerId() {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('player_id');
    if (row) return row.value;
    const id = crypto.randomUUID();
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('player_id', id);
    return id;
  }

  function recordMatch(match) {
    if (!match || !match.matchId) return false;
    const existing = db.prepare('SELECT match_id FROM matches WHERE match_id = ?').get(match.matchId);
    if (existing) return false;
    db.prepare(`
      INSERT INTO matches
        (match_id, player_id, room_id, role, result, captures, escapes, played_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      match.matchId,
      match.playerId,
      match.roomId || '',
      match.role,
      match.result,
      match.captures ? 1 : 0,
      match.escapes ? 1 : 0,
      match.playedAt || new Date().toISOString(),
    );
    return true;
  }

  function getStats() {
    const rows = db.prepare('SELECT * FROM matches ORDER BY played_at DESC').all();
    return {
      playerId: getPlayerId(),
      totalVictories: rows.filter((row) => row.result === 'win').length,
      captures: rows.filter((row) => row.role === 'police' && row.result === 'win').length,
      escapes: rows.filter((row) => row.role === 'criminal' && row.result === 'win').length,
      totalMatches: rows.length,
      history: rows.slice(0, 25),
    };
  }

  // Saved danger-barrier maps live beside the statistics in the same database,
  // so they survive closing and reopening the app without extra files.
  function listMaps() {
    return db.prepare('SELECT id, name, data, updated_at FROM maps ORDER BY updated_at DESC').all()
      .map((row) => ({
        id: row.id,
        name: row.name,
        data: JSON.parse(row.data),
        updatedAt: row.updated_at,
      }));
  }

  function mapName(name) {
    return String(name || '').trim().slice(0, 80);
  }

  function saveMap(map) {
    const name = mapName(map && map.name);
    if (!name) return null;
    const id = (map && map.id) || crypto.randomUUID();
    const data = JSON.stringify((map && map.data) || { barriers: [] });
    const existing = db.prepare('SELECT id FROM maps WHERE id = ?').get(id);
    if (existing) {
      db.prepare('UPDATE maps SET name = ?, data = ?, updated_at = ? WHERE id = ?')
        .run(name, data, new Date().toISOString(), id);
    } else {
      db.prepare('INSERT INTO maps (id, name, data, updated_at) VALUES (?, ?, ?, ?)')
        .run(id, name, data, new Date().toISOString());
    }
    return id;
  }

  function renameMap(id, name) {
    const clean = mapName(name);
    if (!clean) return false;
    const result = db.prepare('UPDATE maps SET name = ?, updated_at = ? WHERE id = ?')
      .run(clean, new Date().toISOString(), id);
    return result.changes > 0;
  }

  function deleteMap(id) {
    const result = db.prepare('DELETE FROM maps WHERE id = ?').run(id);
    return result.changes > 0;
  }

  function backup(destination) {
    db.close();
    fs.copyFileSync(dbPath, destination);
    reopen();
    return getStats();
  }

  function restore(source) {
    db.close();
    fs.copyFileSync(source, dbPath);
    reopen();
    return getStats();
  }

  return {
    getPlayerId,
    recordMatch,
    getStats,
    listMaps,
    saveMap,
    renameMap,
    deleteMap,
    backup,
    restore,
    close: () => db.close(),
  };
}

module.exports = { createStorage };

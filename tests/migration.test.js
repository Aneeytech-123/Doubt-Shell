const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
require('./helpers'); // sets NODE_ENV=test
const { openDatabase } = require('../database/db');

// The notifications table exactly as the first version of DoubtBridge created it.
const OLD_SCHEMA = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT, full_name TEXT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL, role TEXT NOT NULL, class_name TEXT, division TEXT,
  status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
CREATE TABLE notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
  actor_id   INTEGER          REFERENCES users(id)  ON DELETE SET NULL,
  doubt_id   INTEGER,
  type       TEXT    NOT NULL CHECK (type IN ('answer', 'professor_answer', 'resolved')),
  message    TEXT    NOT NULL,
  is_read    INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
  created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);`;

test('a database from the previous version is upgraded without losing notifications', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doubtbridge-migrate-'));
  const dbPath = path.join(dir, 'old.db');

  const old = new DatabaseSync(dbPath);
  old.exec(OLD_SCHEMA);
  old.exec("INSERT INTO users (full_name, email, password_hash, role, class_name, division) VALUES ('Old User', 'old@example.com', 'x', 'student', 'TE', 'A')");
  old.exec("INSERT INTO notifications (user_id, type, message, is_read) VALUES (1, 'answer', 'Kept after upgrade', 1)");
  assert.throws(() => old.exec("INSERT INTO notifications (user_id, type, message) VALUES (1, 'accepted', 'x')"));
  old.close();

  const db = openDatabase(dbPath);
  const kept = db.prepare('SELECT type, message, is_read FROM notifications').all();
  assert.deepEqual(kept.map((n) => ({ ...n })), [{ type: 'answer', message: 'Kept after upgrade', is_read: 1 }]);
  db.prepare("INSERT INTO notifications (user_id, type, message) VALUES (1, 'accepted', 'Now allowed')").run();
  for (const table of ['answer_votes', 'accepted_answers', 'tags', 'doubt_tags']) {
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table);
  }
  db.close();

  // Opening it again is a no-op (the upgrade runs only once).
  const again = openDatabase(dbPath);
  assert.equal(again.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, 2);
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

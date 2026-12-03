const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function openStore(directory, normalizePhone) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(directory, 'dental.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS appointments (
      id TEXT PRIMARY KEY, payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, appointment_id TEXT NOT NULL REFERENCES appointments(id),
      revision INTEGER NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
      sid TEXT UNIQUE, error TEXT,
      UNIQUE (appointment_id, revision, kind)
    );
    CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS inbound_receipts (sid TEXT PRIMARY KEY);
  `);

  const save = db.prepare(`
    INSERT INTO appointments (id, payload) VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET payload = excluded.payload
  `);
  const put = appointment => save.run(appointment.id, JSON.stringify({
    ...appointment, version: (appointment.version ?? 0) + 1
  }));
  const get = id => JSON.parse(db.prepare('SELECT payload FROM appointments WHERE id = ?').get(id)?.payload ?? 'null');
  const list = () => db.prepare('SELECT payload FROM appointments').all().map(row => JSON.parse(row.payload));
  const getMessage = (appointment, kind) => db.prepare(
    'SELECT * FROM messages WHERE appointment_id = ? AND revision = ? AND kind = ?'
  ).get(appointment.id, appointment.revision, kind);
  const byMessageId = id => db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  const bySid = sid => db.prepare('SELECT * FROM messages WHERE sid = ?').get(sid);
  const insertMessage = db.prepare(`
    INSERT INTO messages (id, appointment_id, revision, kind, state)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(appointment_id, revision, kind) DO NOTHING
  `);
  const addMessage = (id, appointment, kind, state) =>
    insertMessage.run(id, appointment.id, appointment.revision, kind, state);
  const setMessage = db.prepare(`
    UPDATE messages SET state = ?, attempts = ?, retry_at = ?, sid = ?, error = ? WHERE id = ?
  `);
  const updateMessage = (message, changes) => {
    const next = { ...message, ...changes };
    setMessage.run(next.state, next.attempts, next.retry_at, next.sid, next.error, next.id);
  };
  const receive = db.prepare('INSERT INTO inbound_receipts (sid) VALUES (?) ON CONFLICT DO NOTHING');
  function applyInbound(sid, action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (receive.run(sid).changes) action();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const legacyPath = path.join(directory, 'appointments.json');
  if (fs.existsSync(legacyPath) && !db.prepare('SELECT 1 FROM migrations WHERE name = ?').get('legacy-json')) {
    const source = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
    if (!Array.isArray(source.appointments)) throw new Error('Invalid legacy appointments format');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const legacy of source.appointments) {
        if (typeof legacy.id !== 'string' || typeof legacy.patientName !== 'string' || typeof legacy.phone !== 'string') {
          throw new Error('Invalid legacy appointment');
        }
        const appointment = {
          id: legacy.id,
          patientName: legacy.patientName,
          phone: normalizePhone(legacy.phone) ?? normalizePhone(legacy.phone.replace(/^\+0/, '0')) ?? legacy.phone,
          appointmentTime: legacy.appointmentTime,
          status: legacy.confirmed ? 'confirmed' : 'pending',
          whatsappOptIn: false,
          legacyReply: Boolean(legacy.reminder48Sent || legacy.reminder2Sent),
          revision: 1,
          createdAt: legacy.createdAt
        };
        put(appointment);
        for (const [kind, field] of [['reminder48', 'reminder48Sent'], ['reminder2', 'reminder2Sent'], ['alert', 'alerted']]) {
          if (legacy[field]) addMessage(`legacy-${kind}-${appointment.id}`, appointment, kind, 'legacy');
        }
      }
      db.prepare('INSERT INTO migrations (name) VALUES (?)').run('legacy-json');
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  db.exec("UPDATE messages SET state = 'unknown' WHERE state = 'sending'");

  return {
    put, get, list, getMessage, byMessageId, bySid, addMessage, updateMessage, applyInbound,
    close: () => db.close()
  };
}

module.exports = { openStore };

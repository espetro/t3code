const { DatabaseSync } = require("node:sqlite");

function initialize(filename, snapshotSql) {
  const db = new DatabaseSync(filename);
  try {
    const row = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
      )
      .get();
    if (row === undefined) db.exec(snapshotSql);
    return true;
  } finally {
    db.close();
  }
}

function query(filename, sql, params) {
  const db = new DatabaseSync(filename);
  try {
    return db.prepare(sql).all(...(params ?? []));
  } finally {
    db.close();
  }
}

function appendEvents(filename, threadId, commandId, events) {
  const db = new DatabaseSync(filename);
  try {
    const maxVersion = db
      .prepare(
        "SELECT COALESCE(MAX(stream_version), 0) AS version FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ?",
      )
      .get(threadId).version;
    const insert = db.prepare(
      `INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, command_id, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (?, 'thread', ?, ?, ?, ?, ?, 'provider', ?, '{}', 2)`,
    );
    const written = [];
    db.exec("BEGIN");
    try {
      events.forEach((event, index) => {
        const streamVersion = maxVersion + index + 1;
        const result = insert.run(
          event.id,
          threadId,
          streamVersion,
          event.type,
          event.occurredAt,
          commandId,
          JSON.stringify(event.payload),
        );
        written.push({
          sequence: Number(result.lastInsertRowid),
          streamVersion,
          event,
        });
      });
      db.exec("COMMIT");
      return written;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

module.exports = { appendEvents, initialize, query };

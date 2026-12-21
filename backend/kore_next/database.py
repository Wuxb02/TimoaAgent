from __future__ import annotations

import json
import sqlite3
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, closing
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import aiosqlite

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
-- 会话消息保存原始记录；Run、事件和检查点分别承载执行状态与可追溯信息。
CREATE TABLE IF NOT EXISTS conversations(
 id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages(
 id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, role TEXT NOT NULL,
 content TEXT, name TEXT, tool_call_id TEXT, tool_calls_json TEXT, reasoning TEXT, created_at TEXT NOT NULL,
 FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
 content, content='messages', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
 INSERT INTO messages_fts(rowid,content) VALUES(new.id,new.content);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
 INSERT INTO messages_fts(messages_fts,rowid,content) VALUES('delete',old.id,old.content);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE OF content ON messages BEGIN
 INSERT INTO messages_fts(messages_fts,rowid,content) VALUES('delete',old.id,old.content);
 INSERT INTO messages_fts(rowid,content) VALUES(new.id,new.content);
END;
CREATE TABLE IF NOT EXISTS runs(
 id TEXT PRIMARY KEY, conversation_id TEXT, status TEXT NOT NULL, user_message TEXT NOT NULL,
 created_at TEXT NOT NULL, started_at TEXT, updated_at TEXT NOT NULL, completed_at TEXT,
 error TEXT, stop_reason TEXT, recovered_from_run_id TEXT, source TEXT, source_id TEXT,
 scheduled_for TEXT, triggered_at TEXT, mode TEXT NOT NULL DEFAULT 'normal'
);
CREATE TABLE IF NOT EXISTS events(
 id TEXT PRIMARY KEY, run_id TEXT NOT NULL, sequence INTEGER NOT NULL, type TEXT NOT NULL,
 event_time TEXT NOT NULL, data_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks(
 id TEXT PRIMARY KEY, data_json TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_continuations(
 conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
 task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS approvals(
 id TEXT PRIMARY KEY, data_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifacts(
 id TEXT PRIMARY KEY, data_json TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS automations(
 id TEXT PRIMARY KEY, data_json TEXT NOT NULL, status TEXT NOT NULL, next_run_at TEXT, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS automation_occurrences(
 trigger_id TEXT PRIMARY KEY, automation_id TEXT NOT NULL, scheduled_for TEXT NOT NULL,
 run_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL, created_at TEXT NOT NULL,
 UNIQUE(automation_id, scheduled_for)
);
CREATE INDEX IF NOT EXISTS idx_automation_occurrences_automation ON automation_occurrences(automation_id, created_at);
CREATE TABLE IF NOT EXISTS memories(
 id TEXT PRIMARY KEY, data_json TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
 id UNINDEXED, title, summary, content, tokenize='trigram'
);
CREATE TABLE IF NOT EXISTS memory_vectors(
 id TEXT PRIMARY KEY, model TEXT NOT NULL, content_hash TEXT NOT NULL, vector_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_inputs(
 message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
 memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
 PRIMARY KEY(message_id,memory_id)
);
CREATE TABLE IF NOT EXISTS checkpoints(
 run_id TEXT PRIMARY KEY, conversation_id TEXT, sequence INTEGER NOT NULL,
 data_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS evidence(
 id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL,
 data_json TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evidence_run ON evidence(run_id, created_at);
CREATE TABLE IF NOT EXISTS permission_rules(
 id TEXT PRIMARY KEY, tool_name TEXT NOT NULL, effect TEXT NOT NULL,
 scope TEXT NOT NULL, scope_id TEXT NOT NULL, matcher_json TEXT NOT NULL,
 description TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS skill_candidates(
 id TEXT PRIMARY KEY, status TEXT NOT NULL, data_json TEXT NOT NULL,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS skill_versions(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, scope TEXT NOT NULL, version INTEGER NOT NULL,
 data_json TEXT NOT NULL, created_at TEXT NOT NULL,
 UNIQUE(name,scope,version)
);
CREATE TABLE IF NOT EXISTS skill_experiments(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL,
 data_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS skill_cases(
 fingerprint TEXT PRIMARY KEY, split TEXT NOT NULL, experiment_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS wiki_entries(
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL,
 data_json TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wiki_project_status ON wiki_entries(project_id,status,updated_at);
CREATE TABLE IF NOT EXISTS reminders(
 id TEXT PRIMARY KEY, request_key TEXT UNIQUE NOT NULL, message TEXT NOT NULL,
 due_at INTEGER NOT NULL, timezone TEXT NOT NULL, status TEXT NOT NULL,
 created_at INTEGER NOT NULL, parent_id TEXT UNIQUE REFERENCES reminders(id),
 blocked_at INTEGER, error_code TEXT
);
CREATE TABLE IF NOT EXISTS reminder_rules(
 reminder_id TEXT PRIMARY KEY REFERENCES reminders(id), recurrence TEXT NOT NULL,
 replaces_id TEXT UNIQUE REFERENCES reminders(id)
);
CREATE INDEX IF NOT EXISTS reminder_due ON reminders(status,due_at,id);
CREATE INDEX IF NOT EXISTS reminder_history ON reminders(created_at,id);
CREATE TABLE IF NOT EXISTS notifications(
 id TEXT PRIMARY KEY, reminder_id TEXT NOT NULL UNIQUE REFERENCES reminders(id),
 created_at INTEGER NOT NULL, read_at INTEGER, resolution TEXT NOT NULL DEFAULT 'unresolved',
 resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS inbox_history ON notifications(created_at,id);
CREATE TABLE IF NOT EXISTS notification_deliveries(
 id TEXT PRIMARY KEY, notification_id TEXT NOT NULL REFERENCES notifications(id),
 channel TEXT NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL,
 UNIQUE(notification_id,channel)
);
CREATE INDEX IF NOT EXISTS delivery_state ON notification_deliveries(state,updated_at);
CREATE TABLE IF NOT EXISTS delivery_leases(
 id TEXT PRIMARY KEY REFERENCES notification_deliveries(id),
 token TEXT NOT NULL, generation TEXT NOT NULL, boot TEXT NOT NULL,
 deadline INTEGER NOT NULL, until_utc INTEGER NOT NULL,
 attempts INTEGER NOT NULL, delay INTEGER NOT NULL, reason TEXT
);
CREATE TABLE IF NOT EXISTS delivery_attempts(
 token TEXT PRIMARY KEY, delivery_id TEXT NOT NULL REFERENCES notification_deliveries(id),
 generation TEXT NOT NULL, boot TEXT NOT NULL, authorized_at INTEGER NOT NULL,
 tick INTEGER NOT NULL, report_id TEXT UNIQUE, outcome TEXT, error_code TEXT, result TEXT
);
CREATE INDEX IF NOT EXISTS attempt_tick ON delivery_attempts(boot,tick);
CREATE TABLE IF NOT EXISTS chat_submissions(
 run_id TEXT PRIMARY KEY REFERENCES runs(id),
 conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
 message_id INTEGER UNIQUE NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
 client_request_id TEXT NOT NULL, accepted_at INTEGER NOT NULL, timezone TEXT,
 local_date TEXT, private_text TEXT, answer TEXT, plan_task_id TEXT,
 UNIQUE(conversation_id,client_request_id)
);
CREATE TABLE IF NOT EXISTS reminder_intents(
 intent_id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE REFERENCES runs(id),
 message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
 ordinal INTEGER NOT NULL DEFAULT 1, action TEXT NOT NULL,
 args TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL,
 result_id TEXT, authority TEXT, decided_at INTEGER, UNIQUE(message_id,ordinal)
);
CREATE TABLE IF NOT EXISTS reminder_operations(
 run_id TEXT NOT NULL, call_id TEXT NOT NULL,
 intent_id TEXT NOT NULL REFERENCES reminder_intents(intent_id),
 version INTEGER NOT NULL, result_id TEXT, PRIMARY KEY(run_id,call_id)
);
CREATE TRIGGER IF NOT EXISTS detach_chat BEFORE DELETE ON chat_submissions BEGIN
 UPDATE reminder_intents SET args='{}',state=CASE WHEN state IN ('pending','interrupted','sending')
 THEN 'revoked' ELSE state END WHERE run_id=OLD.run_id;
 UPDATE runs SET conversation_id=NULL,status=CASE WHEN status IN ('pending','running')
 THEN 'cancelled' ELSE status END WHERE id=OLD.run_id AND source='reminder';
END;
CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
"""

SCHEMA_VERSION = 9


class Database:
    """集中封装 SQLite 初始化和短事务访问，避免业务层持有长连接。"""

    def __init__(self, path: Path):
        self.path = path

    async def initialize(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        existing = self.path.is_file() and self.path.stat().st_size > 0
        with closing(sqlite3.connect(self.path)) as connection:
            version = int(connection.execute("PRAGMA user_version").fetchone()[0])
            if version > SCHEMA_VERSION:
                raise RuntimeError(f"Database schema version {version} is newer than this app")
            if existing and version < SCHEMA_VERSION:
                # Snapshot before any schema or FTS rebuild touches existing data.
                stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
                backup = self.path.with_name(f"{self.path.stem}.backup-v{version}-{stamp}.db")
                with closing(sqlite3.connect(backup)) as destination:
                    connection.backup(destination)
        async with self.connect() as db:
            await db.executescript(SCHEMA)
            if version < 2:
                await db.execute("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')")
            await db.execute(
                "INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES(?,?)",
                (SCHEMA_VERSION, datetime.now(UTC).isoformat()),
            )
            await db.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
            await db.commit()

    @asynccontextmanager
    async def connect(self) -> AsyncIterator[aiosqlite.Connection]:
        db = await aiosqlite.connect(self.path)
        db.row_factory = aiosqlite.Row
        try:
            await db.execute("PRAGMA foreign_keys=ON")
            yield db
        finally:
            await db.close()

    async def fetchone(self, sql: str, args: tuple[Any, ...] = ()) -> aiosqlite.Row | None:
        async with self.connect() as db:
            cursor = await db.execute(sql, args)
            return await cursor.fetchone()

    async def fetchall(self, sql: str, args: tuple[Any, ...] = ()) -> list[aiosqlite.Row]:
        async with self.connect() as db:
            cursor = await db.execute(sql, args)
            return list(await cursor.fetchall())

    async def execute(self, sql: str, args: tuple[Any, ...] = ()) -> None:
        async with self.connect() as db:
            await db.execute(sql, args)
            await db.commit()

    async def set_json(self, key: str, value: Any) -> None:
        await self.execute(
            "INSERT INTO kv(key,value_json) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
            (key, json.dumps(value, ensure_ascii=False)),
        )

    async def get_json(self, key: str, default: Any = None) -> Any:
        row = await self.fetchone("SELECT value_json FROM kv WHERE key=?", (key,))
        return json.loads(row["value_json"]) if row else default

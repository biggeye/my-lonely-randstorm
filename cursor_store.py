"""Claimable day cursor for the randstorm search.

Keep the DDL and claim rules aligned with cursor-store.js. Workers claim
contiguous day ranges; checked_offset is the next offset to scan.
"""

import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

DAY_MS = 86_400_000
J_MAX = 30000
I_MAX = 11
INNER_PER_MS = J_MAX * I_MAX
MAX_CURSOR_ROWS = 100_000
MAX_CHUNKS_PER_DAY = 4096

SCHEMA = """
CREATE TABLE IF NOT EXISTS day_cursor (
  day            INTEGER NOT NULL,
  start_offset   INTEGER NOT NULL,
  end_offset     INTEGER NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'done')),
  checked_offset INTEGER NOT NULL DEFAULT 0,
  worker_id      INTEGER,
  checked_at     TEXT,
  PRIMARY KEY (day, start_offset),
  CHECK (end_offset > start_offset),
  CHECK (checked_offset >= start_offset AND checked_offset <= end_offset)
);
CREATE INDEX IF NOT EXISTS idx_day_cursor_status ON day_cursor(status);
"""


def iso_now(moment=None):
    current = moment or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    current = current.astimezone(timezone.utc)
    return current.strftime("%Y-%m-%dT%H:%M:%S.") + f"{current.microsecond // 1000:03d}Z"


def normalize_direction(direction):
    value = direction or "forward"
    if value not in ("forward", "backward"):
        raise ValueError('direction must be "forward" or "backward"')
    return value


def anchor_day_index(start_ts, end_ts, anchor_ts):
    total = end_ts - start_ts
    if total <= 0:
        return 0
    anchor = start_ts if anchor_ts is None else anchor_ts
    clamped = min(max(anchor, start_ts), end_ts - 1)
    return (clamped - start_ts) // DAY_MS


def cursor_index(day, offset):
    return day * DAY_MS * INNER_PER_MS + offset


class CursorStore:
    def __init__(self, run_id, state_dir="state", now=None, suffix=""):
        if not run_id or any(ch not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-" for ch in run_id):
            raise ValueError("runId must be a non-empty file-safe token")
        if suffix and (not suffix.startswith("-") or any(ch not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-" for ch in suffix[1:])):
            raise ValueError("suffix must be a file-safe token starting with '-'")
        self.run_id = run_id
        self.state_dir = Path(state_dir)
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.file = self.state_dir / f"run-{run_id}{suffix}.sqlite"
        self.now = now or (lambda: datetime.now(timezone.utc))
        self.conn = sqlite3.connect(self.file, timeout=5, isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA busy_timeout = 5000")
        mode = self.conn.execute("PRAGMA journal_mode = WAL").fetchone()[0]
        if str(mode).lower() != "wal":
            raise RuntimeError("failed to enable SQLite WAL mode")
        self.conn.execute("PRAGMA synchronous = NORMAL")
        self.conn.executescript(SCHEMA)

    def close(self):
        if self.conn is not None:
            self.conn.close()
            self.conn = None

    def _iso(self):
        return iso_now(self.now() if callable(self.now) else None)

    def _immediate(self, fn):
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            result = fn()
        except Exception:
            self.conn.execute("ROLLBACK")
            raise
        else:
            self.conn.execute("COMMIT")
            return result

    def seed_ranges(self, ranges):
        if len(ranges) > MAX_CURSOR_ROWS:
            raise ValueError(f"refusing to seed {len(ranges)} cursor rows")

        def insert_all():
            inserted = 0
            for day, start_offset, end_offset in ranges:
                if end_offset <= start_offset:
                    raise ValueError(f"day {day} endOffset must be greater than startOffset")
                cur = self.conn.execute(
                    """
                    INSERT OR IGNORE INTO day_cursor
                      (day, start_offset, end_offset, status, checked_offset)
                    VALUES (?, ?, ?, 'pending', ?)
                    """,
                    (day, start_offset, end_offset, start_offset),
                )
                inserted += max(cur.rowcount, 0)
            return inserted

        return self._immediate(insert_all)

    def seed_window(self, start_ts, end_ts, anchor_ts=None, direction="forward", chunk_cursors=None):
        direction = normalize_direction(direction)
        anchor_day = anchor_day_index(start_ts, end_ts, start_ts if anchor_ts is None else anchor_ts)
        total = end_ts - start_ts
        if total <= 0:
            return {"anchorDay": anchor_day, "direction": direction, "inserted": 0}

        day_count = (total + DAY_MS - 1) // DAY_MS
        ranges = []
        for day in range(day_count):
            if direction == "forward" and day < anchor_day:
                continue
            if direction == "backward" and day > anchor_day:
                continue
            ms_start = day * DAY_MS
            ms_end = min((day + 1) * DAY_MS, total)
            end_offset = (ms_end - ms_start) * INNER_PER_MS
            if not chunk_cursors or chunk_cursors >= end_offset:
                ranges.append((day, 0, end_offset))
                continue
            chunks = (end_offset + chunk_cursors - 1) // chunk_cursors
            if chunks > MAX_CHUNKS_PER_DAY:
                raise ValueError(f"day {day} would split into {chunks} chunks; increase chunkCursors")
            start = 0
            while start < end_offset:
                ranges.append((day, start, min(start + chunk_cursors, end_offset)))
                start += chunk_cursors
        if len(ranges) > MAX_CURSOR_ROWS:
            raise ValueError(f"refusing to seed {len(ranges)} cursor rows")
        inserted = self.seed_ranges(ranges)
        return {"anchorDay": anchor_day, "direction": direction, "inserted": inserted, "rangeCount": len(ranges)}

    def claim_next(self, worker_id, direction, anchor_day, lease_ms):
        direction = normalize_direction(direction)
        if lease_ms <= 0:
            raise ValueError("leaseMs must be a positive integer")

        def once():
            now = self._iso()
            moment = self.now() if callable(self.now) else datetime.now(timezone.utc)
            if moment.tzinfo is None:
                moment = moment.replace(tzinfo=timezone.utc)
            stale_before = iso_now(moment - timedelta(milliseconds=lease_ms))
            candidate = self.conn.execute(
                """
                SELECT day, start_offset
                FROM day_cursor
                WHERE (
                  status = 'in_progress' AND (worker_id = ? OR checked_at IS NULL OR checked_at < ?)
                ) OR (
                  status = 'pending' AND (
                    (? = 'forward' AND day >= ?) OR (? = 'backward' AND day <= ?)
                  )
                )
                ORDER BY
                  CASE
                    WHEN status = 'in_progress' AND worker_id = ? THEN 0
                    WHEN status = 'in_progress' THEN 1
                    ELSE 2
                  END,
                  CASE WHEN ? = 'backward' THEN -day ELSE day END,
                  start_offset ASC
                LIMIT 1
                """,
                (worker_id, stale_before, direction, anchor_day, direction, anchor_day, worker_id, direction),
            ).fetchone()
            if candidate is None:
                return None
            updated = self.conn.execute(
                """
                UPDATE day_cursor
                SET status = 'in_progress',
                    worker_id = ?,
                    checked_at = ?
                WHERE day = ? AND start_offset = ?
                  AND status != 'done'
                  AND (
                    status = 'pending'
                    OR worker_id = ?
                    OR checked_at IS NULL
                    OR checked_at < ?
                  )
                RETURNING day, start_offset, end_offset, status, checked_offset, worker_id, checked_at
                """,
                (worker_id, now, candidate["day"], candidate["start_offset"], worker_id, stale_before),
            ).fetchone()
            return dict(updated) if updated is not None else False

        for _ in range(5):
            claimed = self._immediate(once)
            if claimed is not False:
                return claimed
        raise RuntimeError("failed to claim a day cursor")

    def checkpoint(self, day, start_offset, offset, worker_id):
        def update():
            self.conn.execute(
                """
                UPDATE day_cursor
                SET checked_offset = ?,
                    checked_at = ?
                WHERE day = ? AND start_offset = ?
                  AND worker_id = ?
                  AND status = 'in_progress'
                  AND ? >= checked_offset
                  AND ? <= end_offset
                """,
                (offset, self._iso(), day, start_offset, worker_id, offset, offset),
            )

        self._immediate(update)

    def mark_done(self, day, start_offset, worker_id):
        def update():
            cur = self.conn.execute(
                """
                UPDATE day_cursor
                SET status = 'done',
                    checked_offset = end_offset,
                    worker_id = NULL,
                    checked_at = ?
                WHERE day = ? AND start_offset = ?
                  AND worker_id = ?
                  AND status = 'in_progress'
                """,
                (self._iso(), day, start_offset, worker_id),
            )
            return cur.rowcount

        if self._immediate(update) != 1:
            raise RuntimeError(f"failed to mark day {day} start {start_offset} done")

    def rows(self):
        return [dict(row) for row in self.conn.execute(
            "SELECT day, start_offset, end_offset, status, checked_offset, worker_id, checked_at FROM day_cursor ORDER BY day, start_offset"
        )]

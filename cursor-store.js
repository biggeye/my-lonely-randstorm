const fs = require("fs");
const path = require("path");

// One calendar-sized slice of the search window. Days are indexed from startTs,
// not from UTC midnight: day d covers milliseconds
// [d * DAY_MS, min((d + 1) * DAY_MS, endTs - startTs)).
const DAY_MS = 86_400_000;
const J_MAX = 30000;
const I_MAX = 11;
const INNER_PER_MS = J_MAX * I_MAX;
const MAX_CURSOR_ROWS = 100_000;
const MAX_CHUNKS_PER_DAY = 4096;

const SCHEMA = `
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
`;

let sqliteWarningSilenced = false;

function silenceSqliteExperimentalWarning() {
  if (sqliteWarningSilenced) return;
  sqliteWarningSilenced = true;
  const emit = process.emitWarning;
  process.emitWarning = function silence(warning, ...args) {
    const message = typeof warning === "string" ? warning : warning && warning.message;
    if (message && String(message).includes("SQLite is an experimental")) return;
    return emit.call(process, warning, ...args);
  };
}

function loadDatabaseSync() {
  silenceSqliteExperimentalWarning();
  const { DatabaseSync } = require("node:sqlite");
  return DatabaseSync;
}

function assertRunId(runId) {
  if (typeof runId !== "string" || !/^[A-Za-z0-9._-]+$/.test(runId)) {
    throw new Error("runId must be a non-empty file-safe token");
  }
}

function stateDirectory(opts = {}) {
  return opts.stateDir || process.env.RANDSTORM_STATE_DIR || "state";
}

function cursorFile(runId, opts = {}) {
  assertRunId(runId);
  return path.join(stateDirectory(opts), `run-${runId}.sqlite`);
}

function normalizeDirection(direction) {
  const value = direction || "forward";
  if (value !== "forward" && value !== "backward") {
    throw new Error('direction must be "forward" or "backward"');
  }
  return value;
}

function normalizeLease(leaseMs) {
  const value = leaseMs == null ? 15000 : leaseMs;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("leaseMs must be a positive integer");
  }
  return value;
}

function assertSafeInt(name, value) {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a safe integer`);
  }
}

function anchorDayIndex(startTs, endTs, anchorTs) {
  assertSafeInt("startTs", startTs);
  assertSafeInt("endTs", endTs);
  const totalTs = endTs - startTs;
  if (totalTs <= 0) return 0;
  const anchor = anchorTs == null ? startTs : anchorTs;
  assertSafeInt("anchorTs", anchor);
  const clamped = Math.min(Math.max(anchor, startTs), endTs - 1);
  return Math.floor((clamped - startTs) / DAY_MS);
}

function cursorIndex(day, offset) {
  return (BigInt(day) * BigInt(DAY_MS) * BigInt(INNER_PER_MS) + BigInt(offset)).toString();
}

function decodeOffset(day, offset, startTs) {
  const msIntoDay = Math.floor(offset / INNER_PER_MS);
  const rem = offset % INNER_PER_MS;
  const tsIdx = day * DAY_MS + msIntoDay;
  return {
    tsIdx,
    jIdx: Math.floor(rem / I_MAX),
    iIdx: rem % I_MAX,
    timestamp: startTs + tsIdx,
  };
}

function num(value) {
  if (typeof value !== "bigint") return value;
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new Error("cursor offset exceeds the safe integer range");
  }
  return Number(value);
}

function normalizeRow(row) {
  if (!row) return row;
  return {
    ...row,
    day: num(row.day),
    start_offset: num(row.start_offset),
    end_offset: num(row.end_offset),
    checked_offset: num(row.checked_offset),
    worker_id: row.worker_id == null ? null : num(row.worker_id),
  };
}

function progressPercent(checkedText, totalText) {
  const total = BigInt(totalText);
  if (total === 0n) return 0;
  const checked = BigInt(checkedText);
  return Number((checked * 100000000n) / total) / 1000000;
}

function applyRunDefaults(config) {
  const checkpointIntervalMs = config.checkpointIntervalMs || 5000;
  return {
    ...config,
    anchorTs: config.anchorTs ?? config.startTs,
    direction: normalizeDirection(config.direction),
    leaseMs: normalizeLease(config.leaseMs == null ? Math.max(checkpointIntervalMs * 3, 15000) : config.leaseMs),
    checkpointIntervalMs,
  };
}

function writeRunManifest(runId, config) {
  assertRunId(runId);
  const runsDir = "runs";
  fs.mkdirSync(runsDir, { recursive: true });
  const manifestPath = path.join(runsDir, `${runId}.json`);
  let prev = {};
  if (fs.existsSync(manifestPath)) {
    try {
      prev = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch (_) {
      prev = {};
    }
  }
  const manifest = {
    ...prev,
    ...config,
    runId,
    anchorTs: config.anchorTs ?? config.startTs,
    direction: normalizeDirection(config.direction),
    leaseMs: config.leaseMs,
    createdAt: prev.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: "running",
  };
  delete manifest.onCursor;
  delete manifest.ranges;
  delete manifest.shouldStop;
  delete manifest.handleSignals;
  delete manifest.stateDir;
  delete manifest.checkpointEvery;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return manifest;
}

function withImmediate(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch (_) {
      // The transaction is already closed.
    }
    throw err;
  }
}

class CursorStore {
  constructor(runId, opts = {}) {
    this.runId = runId;
    this.file = cursorFile(runId, opts);
    this.readOnly = Boolean(opts.readOnly);
    this.nowFn = opts.now || (() => new Date());
    const DatabaseSync = loadDatabaseSync();

    if (this.readOnly) {
      if (!fs.existsSync(this.file)) {
        throw new Error(`cursor store not found: ${this.file}`);
      }
      this.db = new DatabaseSync(this.file, { readOnly: true, timeout: 5000 });
      this.db.exec("PRAGMA query_only = ON");
      this.db.exec("PRAGMA busy_timeout = 5000");
    } else {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      this.db = new DatabaseSync(this.file, { timeout: 5000 });
      this.db.exec("PRAGMA busy_timeout = 5000");
      const mode = this.db.prepare("PRAGMA journal_mode = WAL").get();
      if (!mode || String(mode.journal_mode).toLowerCase() !== "wal") {
        throw new Error("failed to enable SQLite WAL mode");
      }
      this.db.exec("PRAGMA synchronous = NORMAL");
      this.db.exec(SCHEMA);
    }

    this.claimSelect = this.db.prepare(`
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
    `);
    this.claimUpdate = this.db.prepare(`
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
    `);
    this.checkpointStmt = this.db.prepare(`
      UPDATE day_cursor
      SET checked_offset = ?,
          checked_at = ?
      WHERE day = ? AND start_offset = ?
        AND worker_id = ?
        AND status = 'in_progress'
        AND ? >= checked_offset
        AND ? <= end_offset
    `);
    this.markDoneStmt = this.db.prepare(`
      UPDATE day_cursor
      SET status = 'done',
          checked_offset = end_offset,
          worker_id = NULL,
          checked_at = ?
      WHERE day = ? AND start_offset = ?
        AND worker_id = ?
        AND status = 'in_progress'
    `);
    this.insertStmt = this.db.prepare(`
      INSERT OR IGNORE INTO day_cursor
        (day, start_offset, end_offset, status, checked_offset)
      VALUES (?, ?, ?, 'pending', ?)
    `);
    this.summaryStmt = this.db.prepare(`
      SELECT
        CAST(COALESCE(SUM(checked_offset - start_offset), 0) AS TEXT) AS checked_cursors,
        CAST(COALESCE(SUM(end_offset - start_offset), 0) AS TEXT) AS total_cursors,
        COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done_count,
        COALESCE(SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END), 0) AS in_progress_count,
        COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
        COUNT(*) AS total_days
      FROM day_cursor
    `);
    this.daysStmt = this.db.prepare(`
      SELECT day, start_offset, end_offset, status, checked_offset, worker_id, checked_at
      FROM day_cursor
      ORDER BY day ASC, start_offset ASC
    `);
  }

  isoNow() {
    return this.nowFn().toISOString();
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  seedRanges(ranges) {
    if (!Array.isArray(ranges)) throw new Error("ranges must be an array");
    if (ranges.length > MAX_CURSOR_ROWS) {
      throw new Error(`refusing to seed ${ranges.length} cursor rows`);
    }
    return withImmediate(this.db, () => {
      let inserted = 0;
      for (const range of ranges) {
        assertSafeInt("day", range.day);
        assertSafeInt("startOffset", range.startOffset);
        assertSafeInt("endOffset", range.endOffset);
        if (range.endOffset <= range.startOffset) {
          throw new Error(`day ${range.day} endOffset must be greater than startOffset`);
        }
        const info = this.insertStmt.run(range.day, range.startOffset, range.endOffset, range.startOffset);
        inserted += Number(info.changes);
      }
      return inserted;
    });
  }

  seedWindow({ startTs, endTs, anchorTs, direction, chunkCursors }) {
    const plan = planWindow({ startTs, endTs, anchorTs, direction, chunkCursors });
    const inserted = this.seedRanges(plan.ranges);
    return { ...plan, inserted, rangeCount: plan.ranges.length };
  }

  claimNext({ workerId, direction, anchorDay, leaseMs }) {
    if (!Number.isInteger(workerId)) throw new Error("workerId must be an integer");
    if (!Number.isInteger(anchorDay)) throw new Error("anchorDay must be an integer");
    const dir = normalizeDirection(direction);
    const lease = normalizeLease(leaseMs);
    for (let attempt = 0; attempt < 5; attempt++) {
      const claimed = withImmediate(this.db, () => {
        const now = this.isoNow();
        const staleBefore = new Date(this.nowFn().getTime() - lease).toISOString();
        const candidate = this.claimSelect.get(
          workerId,
          staleBefore,
          dir,
          anchorDay,
          dir,
          anchorDay,
          workerId,
          dir
        );
        if (!candidate) return null;
        const updated = this.claimUpdate.get(
          workerId,
          now,
          candidate.day,
          candidate.start_offset,
          workerId,
          staleBefore
        );
        return updated ? normalizeRow(updated) : undefined;
      });
      if (claimed !== undefined) return claimed;
    }
    throw new Error("failed to claim a day cursor");
  }

  checkpoint(day, startOffset, offset, workerId) {
    withImmediate(this.db, () => {
      this.checkpointStmt.run(offset, this.isoNow(), day, startOffset, workerId, offset, offset);
    });
  }

  markDone(day, startOffset, workerId) {
    const changes = withImmediate(this.db, () => {
      return this.markDoneStmt.run(this.isoNow(), day, startOffset, workerId).changes;
    });
    if (Number(changes) !== 1) {
      throw new Error(`failed to mark day ${day} start ${startOffset} done`);
    }
  }

  readSummary() {
    const row = this.summaryStmt.get();
    return {
      checkedCursors: row.checked_cursors,
      totalCursors: row.total_cursors,
      doneCount: Number(num(row.done_count)),
      inProgressCount: Number(num(row.in_progress_count)),
      pendingCount: Number(num(row.pending_count)),
      totalDays: Number(num(row.total_days)),
      progress: progressPercent(row.checked_cursors, row.total_cursors),
    };
  }

  readState() {
    const summary = this.readSummary();
    const days = this.daysStmt.all().map((raw) => {
      const row = normalizeRow(raw);
      const span = row.end_offset - row.start_offset;
      const done = row.checked_offset - row.start_offset;
      return {
        ...row,
        progress: span === 0 ? 100 : (done / span) * 100,
      };
    });
    return {
      runId: this.runId,
      file: path.relative(process.cwd(), this.file) || this.file,
      ...summary,
      days,
    };
  }
}

function planWindow({ startTs, endTs, anchorTs, direction, chunkCursors }) {
  assertSafeInt("startTs", startTs);
  assertSafeInt("endTs", endTs);
  const dir = normalizeDirection(direction);
  const anchorDay = anchorDayIndex(startTs, endTs, anchorTs ?? startTs);
  const totalTs = endTs - startTs;
  if (totalTs <= 0) {
    return { ranges: [], anchorDay, direction: dir };
  }
  if (chunkCursors != null) {
    assertSafeInt("chunkCursors", chunkCursors);
    if (chunkCursors <= 0) throw new Error("chunkCursors must be a positive integer");
  }

  const dayCount = Math.ceil(totalTs / DAY_MS);
  const ranges = [];
  for (let day = 0; day < dayCount; day++) {
    if (dir === "forward" && day < anchorDay) continue;
    if (dir === "backward" && day > anchorDay) continue;
    const msStart = day * DAY_MS;
    const msEnd = Math.min((day + 1) * DAY_MS, totalTs);
    const endOffset = (msEnd - msStart) * INNER_PER_MS;
    if (!chunkCursors || chunkCursors >= endOffset) {
      ranges.push({ day, startOffset: 0, endOffset });
      continue;
    }
    const chunks = Math.ceil(endOffset / chunkCursors);
    if (chunks > MAX_CHUNKS_PER_DAY) {
      throw new Error(`day ${day} would split into ${chunks} chunks; increase chunkCursors`);
    }
    for (let start = 0; start < endOffset; start += chunkCursors) {
      ranges.push({
        day,
        startOffset: start,
        endOffset: Math.min(start + chunkCursors, endOffset),
      });
    }
  }
  if (ranges.length > MAX_CURSOR_ROWS) {
    throw new Error(`refusing to seed ${ranges.length} cursor rows; narrow the window or enlarge chunkCursors`);
  }
  return { ranges, anchorDay, direction: dir };
}

function openCursorStore(runId, opts) {
  return new CursorStore(runId, opts);
}

function seedRun(config, opts = {}) {
  const store = openCursorStore(config.runId, opts);
  try {
    const seeded = store.seedWindow({
      startTs: config.startTs,
      endTs: config.endTs,
      anchorTs: config.anchorTs ?? config.startTs,
      direction: config.direction || "forward",
      chunkCursors: config.chunkCursors,
    });
    return { ...seeded, ...store.readSummary() };
  } finally {
    store.close();
  }
}

function openReadOnly(runId, opts = {}) {
  const file = cursorFile(runId, opts);
  if (!fs.existsSync(file)) return null;
  return openCursorStore(runId, { ...opts, readOnly: true });
}

function readCursorSummary(runId, opts = {}) {
  const store = openReadOnly(runId, opts);
  if (!store) return null;
  try {
    return store.readSummary();
  } finally {
    store.close();
  }
}

function readCursorState(runId, opts = {}) {
  const store = openReadOnly(runId, opts);
  if (!store) return null;
  try {
    const snapshot = store.readState();
    const manifestPath = path.join("runs", `${runId}.json`);
    if (fs.existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        snapshot.anchorTs = manifest.anchorTs;
        snapshot.direction = manifest.direction;
        snapshot.startTs = manifest.startTs;
        snapshot.endTs = manifest.endTs;
        snapshot.runStatus = manifest.status;
      } catch (_) {
        // The manifest is optional context for the dashboard.
      }
    }
    return snapshot;
  } finally {
    store.close();
  }
}

async function scanClaimedDays(store, options) {
  const workerId = options.workerId;
  const direction = normalizeDirection(options.direction);
  const anchorDay = options.anchorDay;
  const leaseMs = normalizeLease(options.leaseMs);
  const checkpointEvery = options.checkpointEvery;
  const checkpointIntervalMs = options.checkpointIntervalMs;
  const yieldEvery = options.yieldEvery == null ? 256 : options.yieldEvery;
  const shouldStop = options.shouldStop;
  const onCursor = options.onCursor;
  const onCheckpoint = options.onCheckpoint;
  const onClaim = options.onClaim;
  const startTs = options.startTs || 0;

  if (typeof onCursor !== "function") throw new Error("onCursor is required");
  if (!Number.isInteger(workerId)) throw new Error("workerId must be an integer");
  if (!Number.isInteger(anchorDay)) throw new Error("anchorDay must be an integer");

  let sinceYield = 0;

  while (true) {
    const claim = store.claimNext({ workerId, direction, anchorDay, leaseMs });
    if (!claim) return { completed: true };
    if (onClaim) onClaim(claim);

    let offset = claim.checked_offset;
    let sinceCheckpoint = 0;
    let lastCheckpointAt = Date.now();

    while (offset < claim.end_offset) {
      if (shouldStop && shouldStop()) {
        store.checkpoint(claim.day, claim.start_offset, offset, workerId);
        if (onCheckpoint) onCheckpoint(claim, offset);
        return { stopped: true, day: claim.day, offset };
      }

      onCursor({
        day: claim.day,
        startOffset: claim.start_offset,
        endOffset: claim.end_offset,
        offset,
        globalCursor: cursorIndex(claim.day, offset),
        ...decodeOffset(claim.day, offset, startTs),
      });

      offset += 1;
      sinceCheckpoint += 1;
      sinceYield += 1;
      const byCount = Number.isInteger(checkpointEvery) && checkpointEvery > 0 && sinceCheckpoint >= checkpointEvery;
      const byTime = Number.isInteger(checkpointIntervalMs) && checkpointIntervalMs > 0 && (Date.now() - lastCheckpointAt) >= checkpointIntervalMs;
      if (byCount || byTime) {
        store.checkpoint(claim.day, claim.start_offset, offset, workerId);
        if (onCheckpoint) onCheckpoint(claim, offset);
        sinceCheckpoint = 0;
        lastCheckpointAt = Date.now();
      }
      if (Number.isInteger(yieldEvery) && yieldEvery > 0 && sinceYield >= yieldEvery) {
        sinceYield = 0;
        await new Promise((resolve) => setImmediate(resolve));
      }
    }

    store.checkpoint(claim.day, claim.start_offset, claim.end_offset, workerId);
    store.markDone(claim.day, claim.start_offset, workerId);
    if (onCheckpoint) onCheckpoint(claim, claim.end_offset);
  }
}

module.exports = {
  DAY_MS,
  J_MAX,
  I_MAX,
  INNER_PER_MS,
  anchorDayIndex,
  applyRunDefaults,
  cursorFile,
  cursorIndex,
  decodeOffset,
  normalizeDirection,
  openCursorStore,
  planWindow,
  readCursorState,
  readCursorSummary,
  scanClaimedDays,
  seedRun,
  writeRunManifest,
};

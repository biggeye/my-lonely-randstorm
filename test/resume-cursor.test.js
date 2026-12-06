const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { runWorker, positionSeed } = require("../worker");
const { app } = require("../dashboard-server");
const {
  DAY_MS,
  INNER_PER_MS,
  anchorDayIndex,
  decodeOffset,
  openCursorStore,
  readCursorState,
  scanClaimedDays,
} = require("../cursor-store");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "randstorm-cursor-"));
}

test("crash mid-day resumes at checked_offset and skips completed days", async () => {
  const stateDir = tempDir();
  const runId = "crash-resume";
  const ranges = [
    { day: 0, startOffset: 0, endOffset: 10 },
    { day: 1, startOffset: 0, endOffset: 10 },
    { day: 2, startOffset: 0, endOffset: 10 },
  ];
  const base = {
    runId,
    workerId: 4,
    algo: 0,
    runSeed: 1,
    startTs: 1_700_000_000_000,
    endTs: 1_700_000_000_010,
    anchorTs: 1_700_000_000_000,
    direction: "forward",
    leaseMs: 60_000,
    stateDir,
    ranges,
    checkpointEvery: 1,
    checkpointIntervalMs: 60_000,
    targetAddresses: {},
  };

  const first = [];
  await assert.rejects(
    () => runWorker({
      ...base,
      onCursor(pos) {
        first.push([pos.day, pos.offset]);
        if (pos.day === 1 && pos.offset === 4) {
          throw new Error("simulated crash");
        }
      },
    }),
    /simulated crash/
  );

  const snapshot = readCursorState(runId, { stateDir });
  const byDay = Object.fromEntries(snapshot.days.map((row) => [row.day, row]));
  assert.equal(byDay[0].status, "done");
  assert.equal(byDay[0].checked_offset, 10);
  assert.equal(byDay[1].status, "in_progress");
  assert.equal(byDay[1].checked_offset, 4);
  assert.equal(byDay[1].worker_id, 4);
  assert.equal(byDay[2].status, "pending");
  assert.ok(Math.abs(snapshot.progress - (14 / 30) * 100) < 0.001);

  const readOnly = openCursorStore(runId, { stateDir, readOnly: true });
  assert.throws(() => readOnly.checkpoint(1, 0, 5, 4));
  readOnly.close();

  const resumed = [];
  const result = await runWorker({
    ...base,
    onCursor(pos) {
      resumed.push([pos.day, pos.offset]);
    },
  });
  assert.deepEqual(result, { completed: true });
  assert.deepEqual(resumed[0], [1, 4]);
  assert.equal(resumed.some(([day]) => day === 0), false);

  const completed = first.slice(0, -1).concat(resumed);
  const keys = completed.map(([day, offset]) => `${day}:${offset}`);
  assert.equal(keys.length, 30);
  assert.equal(new Set(keys).size, 30);
  assert.deepEqual(resumed.filter(([day]) => day === 1).map(([, offset]) => offset), [4, 5, 6, 7, 8, 9]);

  const finished = readCursorState(runId, { stateDir });
  assert.equal(finished.doneCount, 3);
  assert.equal(finished.pendingCount, 0);
  assert.equal(finished.inProgressCount, 0);
  assert.equal(finished.progress, 100);
});

test("pause leaves the day in progress and resume continues at that offset", async () => {
  const stateDir = tempDir();
  let seen = 0;
  const paused = await runWorker({
    runId: "pause-resume",
    workerId: 2,
    algo: 0,
    runSeed: 1,
    startTs: 50,
    endTs: 80,
    anchorTs: 50,
    direction: "backward",
    leaseMs: 60_000,
    stateDir,
    ranges: [{ day: 0, startOffset: 0, endOffset: 6 }],
    checkpointEvery: 1,
    checkpointIntervalMs: 60_000,
    shouldStop: () => seen >= 3,
    onCursor() {
      seen += 1;
    },
  });
  assert.deepEqual(paused, { stopped: true, day: 0, offset: 3 });

  const resumed = [];
  const done = await runWorker({
    runId: "pause-resume",
    workerId: 2,
    algo: 0,
    runSeed: 1,
    startTs: 50,
    endTs: 80,
    anchorTs: 50,
    direction: "backward",
    leaseMs: 60_000,
    stateDir,
    ranges: [{ day: 0, startOffset: 0, endOffset: 6 }],
    checkpointEvery: 1,
    checkpointIntervalMs: 60_000,
    onCursor(pos) {
      resumed.push(pos.offset);
    },
  });
  assert.deepEqual(done, { completed: true });
  assert.deepEqual(resumed, [3, 4, 5]);
});

test("position seed depends on the cursor, not which worker claimed it", () => {
  assert.equal(positionSeed(7, 2, 40), positionSeed(7, 2, 40));
  assert.notEqual(positionSeed(7, 2, 40), positionSeed(7, 2, 41));
  assert.notEqual(positionSeed(7, 2, 40), positionSeed(8, 2, 40));
});

test("scan yields so a stop requested on the event loop is observed", async () => {
  const stateDir = tempDir();
  const store = openCursorStore("yield-stop", { stateDir });
  store.seedRanges([{ day: 0, startOffset: 0, endOffset: 100 }]);
  let stop = false;
  setImmediate(() => {
    stop = true;
  });
  try {
    const result = await scanClaimedDays(store, {
      workerId: 1,
      direction: "forward",
      anchorDay: 0,
      leaseMs: 1000,
      yieldEvery: 1,
      checkpointEvery: 1000,
      checkpointIntervalMs: 60_000,
      shouldStop: () => stop,
      onCursor() {},
    });
    assert.equal(result.stopped, true);
    assert.ok(result.offset < 100);
  } finally {
    store.close();
  }
});

test("claims walk forward or backward from the anchor and do not reset done days", () => {
  const stateDir = tempDir();
  const store = openCursorStore("direction", { stateDir });
  try {
    const seeded = store.seedWindow({
      startTs: 0,
      endTs: DAY_MS + 1000,
      anchorTs: DAY_MS,
      direction: "forward",
    });
    assert.equal(seeded.anchorDay, 1);
    assert.equal(seeded.rangeCount, 1);
    assert.equal(store.readState().days[0].end_offset, 1000 * INNER_PER_MS);

    store.seedWindow({
      startTs: 0,
      endTs: DAY_MS + 1000,
      anchorTs: DAY_MS,
      direction: "backward",
    });
    const days = store.readState().days;
    assert.deepEqual(days.map((row) => row.day), [0, 1]);
    assert.equal(days[0].end_offset, DAY_MS * INNER_PER_MS);
    assert.equal(days[1].status, "pending");

    const claimed = store.claimNext({ workerId: 1, direction: "backward", anchorDay: 1, leaseMs: 1000 });
    assert.equal(claimed.day, 1);
    store.markDone(claimed.day, claimed.start_offset, 1);
    store.seedWindow({
      startTs: 0,
      endTs: DAY_MS + 1000,
      anchorTs: DAY_MS,
      direction: "backward",
    });
    const again = store.readState().days.find((row) => row.day === 1);
    assert.equal(again.status, "done");
    assert.equal(again.checked_offset, again.end_offset);
  } finally {
    store.close();
  }

  const ordered = openCursorStore("ordered", { stateDir });
  try {
    ordered.seedRanges([
      { day: 0, startOffset: 0, endOffset: 5 },
      { day: 1, startOffset: 0, endOffset: 5 },
      { day: 2, startOffset: 0, endOffset: 5 },
    ]);
    const forward = ordered.claimNext({ workerId: 1, direction: "forward", anchorDay: 1, leaseMs: 1000 });
    assert.equal(forward.day, 1);
    ordered.markDone(1, 0, 1);
    const next = ordered.claimNext({ workerId: 1, direction: "forward", anchorDay: 1, leaseMs: 1000 });
    assert.equal(next.day, 2);
    ordered.markDone(2, 0, 1);
    assert.equal(ordered.claimNext({ workerId: 1, direction: "forward", anchorDay: 1, leaseMs: 1000 }), null);

    const backward = ordered.claimNext({ workerId: 2, direction: "backward", anchorDay: 1, leaseMs: 1000 });
    assert.equal(backward.day, 0);
  } finally {
    ordered.close();
  }

  assert.equal(anchorDayIndex(0, DAY_MS * 3, DAY_MS * 2), 2);
  assert.deepEqual(decodeOffset(0, 11, 1000), { tsIdx: 0, jIdx: 1, iIdx: 0, timestamp: 1000 });
  assert.equal(decodeOffset(1, 0, 1000).timestamp, 1000 + DAY_MS);
});

test("a stale in-progress day is reclaimed at its high-water mark", () => {
  const stateDir = tempDir();
  const t0 = Date.parse("2026-12-06T00:00:00.000Z");
  const first = openCursorStore("lease", { stateDir, now: () => new Date(t0) });
  first.seedRanges([
    { day: 3, startOffset: 0, endOffset: 100 },
    { day: 4, startOffset: 0, endOffset: 100 },
  ]);
  const owned = first.claimNext({ workerId: 1, direction: "forward", anchorDay: 0, leaseMs: 1000 });
  assert.equal(owned.day, 3);
  first.checkpoint(3, 0, 40, 1);

  const rival = openCursorStore("lease", { stateDir, now: () => new Date(t0) });
  const other = rival.claimNext({ workerId: 2, direction: "forward", anchorDay: 0, leaseMs: 1000 });
  assert.equal(other.day, 4);
  rival.close();

  first.close();
  const later = openCursorStore("lease", { stateDir, now: () => new Date(t0 + 5000) });
  try {
    const reclaimed = later.claimNext({ workerId: 9, direction: "forward", anchorDay: 0, leaseMs: 1000 });
    assert.equal(reclaimed.day, 3);
    assert.equal(reclaimed.checked_offset, 40);
    assert.equal(reclaimed.worker_id, 9);
    assert.equal(reclaimed.status, "in_progress");
  } finally {
    later.close();
  }
});

test("cursor route exposes read-only progress for the dashboard", async () => {
  const runId = "api-cursor-progress";
  const stateDir = "state";
  fs.mkdirSync(stateDir, { recursive: true });
  const store = openCursorStore(runId, { stateDir });
  store.seedRanges([
    { day: 0, startOffset: 0, endOffset: 4 },
    { day: 1, startOffset: 0, endOffset: 4 },
  ]);
  const claim = store.claimNext({ workerId: 1, direction: "forward", anchorDay: 0, leaseMs: 1000 });
  store.checkpoint(claim.day, claim.start_offset, 2, 1);
  store.markDone(claim.day, claim.start_offset, 1);
  store.close();

  fs.writeFileSync(path.join(stateDir, `run-${runId}-worker-9.json`), JSON.stringify({
    workerId: 9,
    keysProcessed: 999,
    kps: 50,
    progress: 1,
  }));
  fs.writeFileSync(path.join(stateDir, `run-${runId}-worker-2.json`), JSON.stringify({
    source: "cursor",
    workerId: 2,
    keysProcessed: 12,
    kps: 3.5,
    progress: 75,
  }));

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const port = server.address().port;
    const cursorRes = await fetch(`http://127.0.0.1:${port}/api/runs/${runId}/cursor`);
    assert.equal(cursorRes.status, 200);
    const cursor = await cursorRes.json();
    assert.equal(cursor.doneCount, 1);
    assert.equal(cursor.pendingCount, 1);
    assert.equal(cursor.days.find((row) => row.day === 0).status, "done");
    assert.equal(cursor.days.find((row) => row.day === 0).checked_offset, 4);

    const statusRes = await fetch(`http://127.0.0.1:${port}/api/runs/${runId}/status`);
    const status = await statusRes.json();
    assert.equal(status.avgProgress, cursor.progress);
    assert.equal(status.cursor.doneCount, 1);
    assert.equal(status.avgKps, 3.5);
    assert.deepEqual(status.workers.map((worker) => worker.workerId), [2]);

    const missing = await fetch(`http://127.0.0.1:${port}/api/runs/missing-run/cursor`);
    assert.equal(missing.status, 404);

    const after = readCursorState(runId, { stateDir });
    assert.equal(after.days.find((row) => row.day === 0).status, "done");
    assert.equal(after.days.find((row) => row.day === 1).status, "pending");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const suffix of ["", "-wal", "-shm"]) {
      fs.rmSync(path.join(stateDir, `run-${runId}.sqlite${suffix}`), { force: true });
    }
    fs.rmSync(path.join(stateDir, `run-${runId}-worker-9.json`), { force: true });
    fs.rmSync(path.join(stateDir, `run-${runId}-worker-2.json`), { force: true });
  }
});

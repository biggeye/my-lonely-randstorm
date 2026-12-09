const crypto = require("crypto");
const secp256k1 = require("secp256k1");
const bs58check = require("bs58check");
const fs = require("fs");
const path = require("path");
const { performance } = require("perf_hooks");
const {
  openCursorStore,
  scanClaimedDays,
  anchorDayIndex,
  normalizeDirection,
} = require("./cursor-store");

class BloomFilter {
  constructor(sizeBits = 8_388_608, hashCount = 7) {
    this.sizeBits = sizeBits;
    this.hashCount = hashCount;
    this.bytes = Buffer.alloc(Math.ceil(sizeBits / 8), 0);
  }

  hash(value, seed) {
    const digest = crypto.createHash("sha256").update(`${seed}:${value}`).digest();
    return digest.readUInt32BE(0) % this.sizeBits;
  }

  add(value) {
    for (let i = 0; i < this.hashCount; i++) {
      const bit = this.hash(value, i);
      this.bytes[bit >> 3] |= (1 << (bit & 7));
    }
  }

  has(value) {
    for (let i = 0; i < this.hashCount; i++) {
      const bit = this.hash(value, i);
      if ((this.bytes[bit >> 3] & (1 << (bit & 7))) === 0) {
        return false;
      }
    }
    return true;
  }
}

class SimplePRNG {
  constructor(seed) {
    this.rngstate = seed;
    this.a = 1664525;
    this.c = 1013904223;
    this.m = 0x100000000;
    this.seed = seed[0] & (this.m - 1);
    this.ringMultiplier = 0x5deece66dn;
    this.randAdded = 0xbn;
    this.rigMask = (1n << 48n) - 1n;
    this.ringDscale = 1n << 53n;
    this.setSeed(seed[0]);
  }

  randomv8() {
    var r0 = (Math.imul(18273, this.rngstate[0] & 0xffff) + (this.rngstate[0] >>> 16)) | 0;
    this.rngstate[0] = r0;
    var r1 = (Math.imul(36969, this.rngstate[1] & 0xffff) + (this.rngstate[1] >>> 16)) | 0;
    this.rngstate[1] = r1;
    var x = ((r0 << 16) + (r1 & 0xffff)) | 0;
    return (x < 0 ? x + 0x100000000 : x) * 2.3283064365386962890625e-10;
  }

  setSeed(seed) {
    this.rngSeed = (BigInt(seed) ^ this.ringMultiplier) & this.rigMask;
  }

  randomNext(bits) {
    let nextSeed = this.rngSeed * this.ringMultiplier;
    nextSeed += this.randAdded;
    nextSeed &= this.rigMask;
    this.rngSeed = nextSeed;
    return Number(nextSeed >> (48n - BigInt(bits)));
  }

  randomFF2() {
    const highBits = this.randomNext(26);
    const lowBits = this.randomNext(27);
    const combined = (BigInt(highBits) << 27n) + BigInt(lowBits);
    return Number(combined) / Number(this.ringDscale);
  }

  randomFF() {
    this.seed = (this.a * this.seed + this.c) % this.m;
    return this.seed / this.m;
  }
}

class SeededRandom {
  constructor(seed) {
    this.seed = seed;
  }
  
  next() {
    this.seed = (this.seed * 1664525 + 1013904223) % 4294967296;
    return this.seed;
  }
  
  range(min, max) {
    return Math.floor((this.next() / 4294967296) * (max - min) + min);
  }
}

class RNG {
  constructor() {
    this.rngPool = null;
    this.rngPptr = 0;
    this.rngPsize = 256;
    this.rngState = null;
    this.randomCall = false;
  }

  resetPool() {
    this.rngPool = null;
    this.rngPptr = 0;
    this.rngState = null;
  }

  seedInt(x) {
    this.rngPool[this.rngPptr++] ^= x & 255;
    this.rngPool[this.rngPptr++] ^= (x >> 8) & 255;
    this.rngPool[this.rngPptr++] ^= (x >> 16) & 255;
    this.rngPool[this.rngPptr++] ^= (x >> 24) & 255;
  }

  seedIntRandom(seededRng) {
    this.rngPool[this.rngPptr++] = seededRng.range(0, 256);
    this.rngPool[this.rngPptr++] = seededRng.range(0, 256);
    this.rngPool[this.rngPptr++] = this.rngPool[2];
    this.rngPool[this.rngPptr++] = this.rngPool[3];
  }

  seedTime(isRandom, times, seededRng) {
    if (isRandom) {
      this.seedIntRandom(seededRng);
    } else {
      this.seedInt(times);
    }
  }

  initPool(randomEngine, currentSeed, randomSeedTime, seededRng) {
    if (this.rngPool === null) {
      this.rngPool = new Array();
      this.Prng = new SimplePRNG([currentSeed, currentSeed + 60000 * 10]);
      
      if (this.randomCall) {
        const random1 = randomEngine === 0 ? this.Prng.randomv8() : randomEngine === 1 ? this.Prng.randomFF() : this.Prng.randomFF2();
      }
      
      while (this.rngPptr < this.rngPsize) {
        const random = randomEngine === 0 ? this.Prng.randomv8() : randomEngine === 1 ? this.Prng.randomFF() : this.Prng.randomFF2();
        const t = Math.floor(65536 * random);
        this.rngPool[this.rngPptr++] = t >>> 8;
        this.rngPool[this.rngPptr++] = t & 255;
      }
      this.rngPptr = 0;
      this.seedTime(false, randomSeedTime, seededRng);
    }
  }

  getByte(randomEngine, currentSeed, randomSeedTime, randomSeedTime2, seededRng) {
    this.initPool(randomEngine, currentSeed, randomSeedTime, seededRng);
    if (this.rngState === null) {
      this.seedTime(false, randomSeedTime2, seededRng);
      this.rngState = new ArcFour();
      this.rngState.init(this.rngPool);
      this.rngPool.fill(0);
      this.rngPptr = 0;
    }
    return this.rngState.next();
  }

  getBytes(byteArray, randomCall, randomEngine, currentSeed, randomSeedTime, randomSeedTime2, seededRng) {
    this.randomCall = randomCall;
    if (randomCall) {
      this.resetPool();
    }
    this.getByte(randomEngine, currentSeed, randomSeedTime, randomSeedTime2, seededRng);
    for (let i = 0; i < byteArray.length; ++i) {
      byteArray[i] = this.getByte(randomEngine, currentSeed, randomSeedTime, randomSeedTime2, seededRng);
    }
  }
}

class ArcFour {
  constructor() {
    this.i = 0;
    this.j = 0;
    this.S = new Array(256).fill(0);
  }

  init(key) {
    let i, j = 0, t;
    for (i = 0; i < 256; ++i) {
      this.S[i] = i;
    }
    for (i = 0; i < 256; ++i) {
      j = (j + this.S[i] + key[i % key.length]) & 255;
      t = this.S[i];
      this.S[i] = this.S[j];
      this.S[j] = t;
    }
    this.i = 0;
    this.j = 0;
  }

  next() {
    let t;
    this.i = (this.i + 1) & 255;
    this.j = (this.j + this.S[this.i]) & 255;
    t = this.S[this.i];
    this.S[this.i] = this.S[this.j];
    this.S[this.j] = t;
    return this.S[(t + this.S[this.i]) & 255];
  }
}

function hash160(buffer) {
  const sha256 = crypto.createHash("sha256").update(buffer).digest();
  return crypto.createHash("ripemd160").update(sha256).digest();
}

function generateBitcoinAddress(publicKey) {
  const version = Buffer.from([0x00]);
  const publicKeyHash = hash160(publicKey);
  const address = bs58check.encode(Buffer.concat([version, publicKeyHash]));
  return address;
}

function generateBitcoinKeys(byteArray) {
  if (byteArray.length !== 32) {
    throw new Error("Private key must be 32 bytes.");
  }

  const privateKey = Buffer.from(byteArray);

  if (!secp256k1.privateKeyVerify(privateKey)) {
    throw new Error("Invalid private key.");
  }

  const uncompressedPublicKey = secp256k1.publicKeyCreate(privateKey, false);
  const compressedPublicKey = secp256k1.publicKeyCreate(privateKey, true);

  const uncompressedAddress = generateBitcoinAddress(uncompressedPublicKey);
  const compressedAddress = generateBitcoinAddress(compressedPublicKey);

  return {
    privateKey: privateKey.toString("hex"),
    uncompressedPublicKey: uncompressedPublicKey.toString("hex"),
    compressedPublicKey: compressedPublicKey.toString("hex"),
    uncompressedAddress,
    compressedAddress,
  };
}

function appendResult(runId, result) {
  const resultsDir = "results";
  if (!fs.existsSync(resultsDir)) {
    fs.mkdirSync(resultsDir, { recursive: true });
  }
  const resultsPath = path.join(resultsDir, `run-${runId}.ndjson`);
  fs.appendFileSync(resultsPath, JSON.stringify(result) + "\n");
}

function loadTargets(config) {
  const mode = config.targetMode || "set";
  const inMemoryTargets = config.targetAddresses || {};
  const exactSet = new Set(Object.keys(inMemoryTargets));

  if (config.targetFile) {
    const contents = fs.readFileSync(config.targetFile, "utf8");
    for (const line of contents.split(/\r?\n/)) {
      const value = line.trim();
      if (value) exactSet.add(value);
    }
  }

  if (mode === "bloom") {
    const bloom = new BloomFilter(config.bloomSizeBits, config.bloomHashCount);
    for (const address of exactSet) {
      bloom.add(address);
    }
    return {
      has(address) {
        return bloom.has(address) && exactSet.has(address);
      },
      count: exactSet.size,
      mode
    };
  }

  return {
    has(address) {
      return exactSet.has(address);
    },
    count: exactSet.size,
    mode: mode === "file" ? "file" : "set"
  };
}

function emitMatch(byteArray, currentSeed, pos, config, targets) {
  const { privateKey, compressedAddress, uncompressedAddress } = generateBitcoinKeys(byteArray);
  if (!targets.has(compressedAddress) && !targets.has(uncompressedAddress)) return;

  const result = {
    address: compressedAddress,
    privateKey,
    timestamp: currentSeed,
    cursor: pos.globalCursor,
    day: pos.day,
    offset: pos.offset,
    workerId: config.workerId,
    foundAt: new Date().toISOString(),
  };
  appendResult(config.runId, result);
  console.log(`[Worker ${config.workerId}] Match found: ${compressedAddress}`);

  if (config.telegramChatId && config.telegramSecret) {
    const axios = require("axios");
    axios
      .get(`https://api.telegram.org/bot${config.telegramChatId}:${config.telegramSecret}/sendMessage?chat_id=${config.telegramChatId}&text=${JSON.stringify(result)}`)
      .catch(console.error);
  }
}

function positionSeed(runSeed, day, offset) {
  const mixed = (BigInt(runSeed || 0) ^ (BigInt(day) << 32n) ^ BigInt(offset)) & 0xffffffffn;
  return Number(mixed);
}

function saveWorkerTelemetry(config, fields) {
  const stateDir = config.stateDir || "state";
  fs.mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, `run-${config.runId}-worker-${config.workerId}.json`);
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({
    source: "cursor",
    workerId: config.workerId,
    ...fields,
    lastUpdate: new Date().toISOString(),
  }, null, 2));
  fs.renameSync(temp, file);
}

function searchAt(pos, config, targets) {
  const seededRng = new SeededRandom(positionSeed(config.runSeed || 0, pos.day, pos.offset));
  const currentSeed = seededRng.range(config.startTs, config.endTs);
  const rng = new RNG();
  const byteArray = new Array(32);
  rng.getBytes(
    byteArray,
    (pos.iIdx + 1) % 5 === 0,
    config.algo,
    currentSeed,
    pos.timestamp,
    pos.timestamp + pos.jIdx,
    seededRng
  );

  const byteArray2 = [...byteArray];
  byteArray2[31] = byteArray2[31] + 1;

  try {
    emitMatch(byteArray, currentSeed, pos, config, targets);
    emitMatch(byteArray2, currentSeed, pos, config, targets);
  } catch (err) {
    if (err && err.message !== "Invalid private key.") {
      console.error(`[Worker ${config.workerId}] keygen error at day=${pos.day} offset=${pos.offset}:`, err.message);
    }
  }
  return 2;
}

async function runWorker(config) {
  const direction = normalizeDirection(config.direction);
  const anchorTs = config.anchorTs ?? config.startTs;
  const quiet = typeof config.onCursor === "function";
  const store = openCursorStore(config.runId, { stateDir: config.stateDir });
  const flags = { stop: false };
  let detachSignals = () => {};

  if (config.handleSignals !== false && require.main === module) {
    const onStop = () => {
      flags.stop = true;
    };
    process.on("SIGTERM", onStop);
    process.on("SIGINT", onStop);
    detachSignals = () => {
      process.off("SIGTERM", onStop);
      process.off("SIGINT", onStop);
    };
  }

  try {
    if (Array.isArray(config.ranges)) {
      store.seedRanges(config.ranges);
    } else {
      store.seedWindow({
        startTs: config.startTs,
        endTs: config.endTs,
        anchorTs,
        direction,
        chunkCursors: config.chunkCursors,
      });
    }

    const targets = quiet ? null : loadTargets(config);
    if (!quiet) {
      console.log(`[Worker ${config.workerId}] Loaded ${targets.count} targets using mode=${targets.mode}`);
      console.log(`[Worker ${config.workerId}] Claiming contiguous days ${direction} from anchor ${anchorTs}`);
    }

    const anchorDay = anchorDayIndex(config.startTs, config.endTs, anchorTs);
    const started = performance.now();
    let keysProcessed = 0;
    let lastLog = started;

    const result = await scanClaimedDays(store, {
      workerId: config.workerId,
      direction,
      anchorDay,
      leaseMs: config.leaseMs,
      startTs: config.startTs,
      checkpointEvery: config.checkpointEvery,
      checkpointIntervalMs: config.checkpointIntervalMs ?? 5000,
      yieldEvery: config.yieldEvery,
      shouldStop: () => flags.stop || (config.shouldStop && config.shouldStop()),
      onClaim(claim) {
        if (quiet) return;
        const resuming = claim.checked_offset > claim.start_offset;
        console.log(
          `[Worker ${config.workerId}] ${resuming ? "Resuming" : "Claimed"} day ${claim.day} at offset ${claim.checked_offset}/${claim.end_offset}`
        );
        saveWorkerTelemetry(config, {
          day: claim.day,
          offset: claim.checked_offset,
          keysProcessed,
          kps: 0,
          progress: store.readSummary().progress,
        });
      },
      onCursor(pos) {
        if (quiet) {
          config.onCursor(pos);
          return;
        }
        keysProcessed += searchAt(pos, config, targets);
        const now = performance.now();
        if (now - lastLog > 10000) {
          const elapsed = (now - started) / 1000;
          const kps = elapsed > 0 ? keysProcessed / elapsed : 0;
          console.log(`[Worker ${config.workerId}] Keys: ${keysProcessed} | KPS: ${kps.toFixed(2)} | day ${pos.day} offset ${pos.offset}`);
          lastLog = now;
        }
      },
      onCheckpoint(claim, offset) {
        if (quiet) return;
        const summary = store.readSummary();
        const elapsed = (performance.now() - started) / 1000;
        const kps = elapsed > 0 ? keysProcessed / elapsed : 0;
        console.log(`[Worker ${config.workerId}] day ${claim.day} offset ${offset} | run ${summary.progress.toFixed(2)}%`);
        saveWorkerTelemetry(config, {
          day: claim.day,
          offset,
          keysProcessed,
          kps,
          progress: summary.progress,
        });
        if (process.send) {
          process.send({
            type: "progress",
            workerId: config.workerId,
            day: claim.day,
            offset,
            keysProcessed,
            kps,
            progress: summary.progress,
          });
        }
      },
    });

    if (result.stopped) {
      if (!quiet) {
        console.log(`[Worker ${config.workerId}] Paused at day ${result.day} offset ${result.offset}`);
      }
      if (process.send) {
        process.send({ type: "paused", workerId: config.workerId, day: result.day, offset: result.offset });
      }
      return result;
    }

    const elapsed = (performance.now() - started) / 1000;
    const kps = elapsed > 0 ? keysProcessed / elapsed : 0;
    if (!quiet) {
      console.log(`[Worker ${config.workerId}] Completed. Total keys: ${keysProcessed}, KPS: ${kps.toFixed(2)}`);
    }
    if (process.send) {
      process.send({ type: "completed", workerId: config.workerId, keysProcessed, kps });
    }
    return result;
  } finally {
    detachSignals();
    store.close();
  }
}

if (require.main === module) {
  runWorker(JSON.parse(process.argv[2])).catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

module.exports = { runWorker, positionSeed };

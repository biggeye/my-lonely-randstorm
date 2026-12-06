#!/usr/bin/env python3
import sys
import json
import os
import time
import signal
import hashlib
from pathlib import Path

from cursor_store import CursorStore, anchor_day_index, cursor_index

try:
    import numpy as np
    from numba import cuda
    import secp256k1
except ImportError as e:
    print(f"Error: Missing required package: {e}", file=sys.stderr)
    print("Install with: pip install numpy numba pysecp256k1", file=sys.stderr)
    sys.exit(1)

def hash160(data):
    sha256_hash = hashlib.sha256(data).digest()
    ripemd160_hash = hashlib.new('ripemd160', sha256_hash).digest()
    return ripemd160_hash

def base58check_encode(payload):
    alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
    checksum = hashlib.sha256(hashlib.sha256(payload).digest()).digest()[:4]
    num = int.from_bytes(payload + checksum, 'big')
    encoded = ''
    while num > 0:
        num, remainder = divmod(num, 58)
        encoded = alphabet[remainder] + encoded
    for byte in payload:
        if byte == 0:
            encoded = '1' + encoded
        else:
            break
    return encoded

def generate_bitcoin_address(public_key_bytes):
    version = b'\x00'
    pubkey_hash = hash160(public_key_bytes)
    return base58check_encode(version + pubkey_hash)

def append_result(run_id, result):
    results_dir = Path("results")
    results_dir.mkdir(exist_ok=True)
    results_path = results_dir / f"run-{run_id}.ndjson"
    with open(results_path, 'a') as f:
        f.write(json.dumps(result) + '\n')

class SimplePRNG:
    def __init__(self, seed):
        self.seed = seed & 0xFFFFFFFF
        self.a = 1664525
        self.c = 1013904223
        self.m = 0x100000000
        
    def next(self):
        self.seed = (self.a * self.seed + self.c) % self.m
        return self.seed
    
    def next_float(self):
        return self.next() / self.m

def generate_private_key_bytes(cursor, run_seed, algo):
    prng = SimplePRNG(run_seed + cursor)
    
    byte_array = []
    for _ in range(32):
        byte_array.append(prng.next() & 0xFF)
    
    return bytes(byte_array)

def run_cuda_worker(config):
    run_id = config['runId']
    worker_id = config['workerId']
    algo = config['algo']
    start_ts = config['startTs']
    end_ts = config['endTs']
    anchor_ts = config.get('anchorTs', start_ts)
    direction = config.get('direction', 'forward')
    run_seed = config['runSeed']
    target_addresses = set(config.get('targetAddresses', {}).keys())
    checkpoint_interval_ms = config.get('checkpointIntervalMs', 5000)
    lease_ms = config.get('leaseMs', max(checkpoint_interval_ms * 3, 15000))
    anchor_day = anchor_day_index(start_ts, end_ts, anchor_ts)
    stop = {'requested': False}

    def request_stop(signum, _frame):
        stop['requested'] = True

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)

    # CUDA key generation is not the CPU ArcFour search, so it must not mark
    # the shared CPU day_cursor rows done. Resume state lives in its own file.
    store = CursorStore(run_id, suffix="-cuda")
    try:
        store.seed_window(start_ts, end_ts, anchor_ts, direction, config.get('chunkCursors'))
        print(f"[CUDA Worker {worker_id}] Claiming contiguous days {direction} from anchor {anchor_ts}")
        start_time = time.time()
        last_checkpoint_time = start_time
        last_progress_time = start_time
        keys_processed = 0
        batch_size = 10000

        while True:
            claim = store.claim_next(worker_id, direction, anchor_day, lease_ms)
            if claim is None:
                break
            offset = claim['checked_offset']
            end_offset = claim['end_offset']
            day = claim['day']
            start_offset = claim['start_offset']
            print(f"[CUDA Worker {worker_id}] day {day} at offset {offset}/{end_offset}")

            while offset < end_offset:
                if stop['requested']:
                    store.checkpoint(day, start_offset, offset, worker_id)
                    print(f"[CUDA Worker {worker_id}] Paused at day {day} offset {offset}")
                    return
                batch_end = min(offset + batch_size, end_offset)
                for cursor in range(offset, batch_end):
                    try:
                        private_key_bytes = generate_private_key_bytes(cursor_index(day, cursor), run_seed, algo)
                        privkey = secp256k1.PrivateKey(private_key_bytes)
                        pubkey_uncompressed = privkey.pubkey.serialize(compressed=False)
                        pubkey_compressed = privkey.pubkey.serialize(compressed=True)
                        addr_uncompressed = generate_bitcoin_address(pubkey_uncompressed)
                        addr_compressed = generate_bitcoin_address(pubkey_compressed)
                        if addr_compressed in target_addresses or addr_uncompressed in target_addresses:
                            result = {
                                'address': addr_compressed,
                                'privateKey': private_key_bytes.hex(),
                                'cursor': str(cursor_index(day, cursor)),
                                'day': day,
                                'offset': cursor,
                                'workerId': worker_id,
                                'foundAt': time.strftime('%Y-%m-%dT%H:%M:%S')
                            }
                            append_result(run_id, result)
                            print(f"[CUDA Worker {worker_id}] Match found: {addr_compressed}")
                        keys_processed += 2
                    except Exception:
                        keys_processed += 2
                offset = batch_end
                now = time.time()
                if now - last_progress_time > 10:
                    elapsed = now - start_time
                    kps = keys_processed / elapsed if elapsed > 0 else 0
                    print(f"[CUDA Worker {worker_id}] Keys: {keys_processed} | KPS: {kps:.2f} | day {day} offset {offset}")
                    last_progress_time = now
                if now - last_checkpoint_time > (checkpoint_interval_ms / 1000):
                    store.checkpoint(day, start_offset, offset, worker_id)
                    last_checkpoint_time = now

            store.checkpoint(day, start_offset, end_offset, worker_id)
            store.mark_done(day, start_offset, worker_id)

        elapsed = time.time() - start_time
        kps = keys_processed / elapsed if elapsed > 0 else 0
        print(f"[CUDA Worker {worker_id}] Completed. Total keys: {keys_processed}, KPS: {kps:.2f}")
    finally:
        store.close()

if __name__ == '__main__':
    if len(sys.argv) < 2:
        print("Usage: python cuda-worker.py '<config_json>'", file=sys.stderr)
        sys.exit(1)
    
    config = json.loads(sys.argv[1])
    run_cuda_worker(config)

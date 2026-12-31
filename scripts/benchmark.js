import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { loadConfig } from '../src/config.js';
import { initDatabase } from '../src/db.js';
import { createRide, getActiveRides } from '../src/services/rides.js';
import { findMatchesForRide, scoreRidePair } from '../src/services/matching.js';
import { listPrivateChatsForUser } from '../src/services/chat.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoshare-bench-'));
const dbPath = path.join(tmpDir, 'bench.db');
const config = loadConfig({ nodeEnv: 'test', dbPath, seedDemoData: false });
const db = initDatabase(dbPath, { seedDemoData: false });

try {
  // Seed 200 users & 500 rides spread across metro coordinates
  const insUser = db.prepare('INSERT INTO users (name, identifier, password_hash) VALUES (?, ?, ?)');
  const userIds = [];
  for (let i = 0; i < 200; i++) {
    userIds.push(Number(insUser.run(`User ${i}`, `u${i}@bench.local`, 'x:y').lastInsertRowid));
  }

  const baseLat = 19.01;
  const baseLng = 72.83;
  const rideIds = [];
  for (let i = 0; i < 500; i++) {
    const uid = userIds[i % userIds.length];
    const latOffset = (i % 20) * 0.01;
    const lngOffset = Math.floor(i / 20) * 0.008;
    const ride = createRide(
      db,
      uid,
      {
        source: `Hub ${i % 20}`,
        destination: `Zone ${i % 15}`,
        pickupLat: baseLat + latOffset,
        pickupLng: baseLng + lngOffset,
        destLat: baseLat + latOffset + 0.04,
        destLng: baseLng + lngOffset + 0.03,
        maxFellows: 3,
        estimatedFare: 120,
        departureTime: Date.now() + (i % 15) * 60_000,
      },
      config
    );
    rideIds.push(ride.id);
  }

  const targetRideId = rideIds[0];
  const allRides = db.prepare('SELECT r.*, u.name AS creator_name FROM rides r JOIN users u ON u.id = r.creator_id').all();
  const targetRow = allRides[0];

  // Naive full-scan matching
  const tNaive0 = performance.now();
  let naiveCompatible = 0;
  for (const r of allRides) {
    if (r.id === targetRow.id) continue;
    if (scoreRidePair(targetRow, r, config.matching).compatible) naiveCompatible++;
  }
  const naiveMs = performance.now() - tNaive0;

  // Grid-cell pre-filtered matching
  const tGrid0 = performance.now();
  const gridRes = findMatchesForRide(db, targetRideId, config, { persist: false });
  const gridMs = performance.now() - tGrid0;

  // Batched active rides listing (limit 100)
  const tList0 = performance.now();
  const listRes = getActiveRides(db, userIds[0], { limit: 100 });
  const listMs = performance.now() - tList0;

  // Private chat thread listing
  const tChat0 = performance.now();
  const chats = listPrivateChatsForUser(db, userIds[0]);
  const chatMs = performance.now() - tChat0;

  console.log(
    JSON.stringify(
      {
        dataset: { users: 200, rides: 500 },
        naiveScan: { evaluated: allRides.length - 1, compatible: naiveCompatible, durationMs: Number(naiveMs.toFixed(2)) },
        gridIndexed: {
          evaluated: gridRes.candidatesEvaluated,
          proposalsFound: gridRes.groups.length,
          durationMs: Number(gridMs.toFixed(2)),
          candidateReductionPct: Number((((allRides.length - 1 - gridRes.candidatesEvaluated) / (allRides.length - 1)) * 100).toFixed(1)),
        },
        activeRidesBatch100: { returned: listRes.rides.length, durationMs: Number(listMs.toFixed(2)) },
        privateChatsLookup: { returned: chats.length, durationMs: Number(chatMs.toFixed(2)) },
      },
      null,
      2
    )
  );
} finally {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

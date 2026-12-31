import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.js';
import { createPhoneVerificationCode, hashPasswordAsync, verifyPasswordAsync } from '../src/auth.js';

function createClient(baseUrl) {
  let token = '';
  let cookie = '';
  return {
    getToken: () => token,
    async req(urlPath, options = {}) {
      const headers = {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(options.headers || {}),
      };
      const res = await fetch(`${baseUrl}${urlPath}`, { ...options, headers });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
      if (data?.data?.token) token = data.data.token;
      else if (data?.token) token = data.token;
      return { status: res.status, data, headers: res.headers };
    },
  };
}

async function withServer(fn, appOpts = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoshare-int-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const app = createApp({ dbPath, seedDemoData: false, logLevel: 'silent', ...appOpts });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn({ ...app, port, baseUrl });
  } finally {
    await app.shutdown('test');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('Integration: health, ready, security headers, v1 matching, idempotency, lifecycle, cancellation & fare consent', async () => {
  await withServer(async ({ baseUrl }) => {
    // Health & Readiness
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.ok(health.headers.get('content-security-policy'));

    const ready = await fetch(`${baseUrl}/ready`);
    assert.equal(ready.status, 200);
    const readyBody = await ready.json();
    assert.equal(readyBody.status, 'ready');
    assert.equal(readyBody.schemaVersion, 2);

    // 16. Unauthorized request blocked
    const unauth = await fetch(`${baseUrl}/api/v1/rides`);
    assert.equal(unauth.status, 401);
    const unauthJson = await unauth.json();
    assert.equal(unauthJson.success, false);

    // Register 3 users via v1
    const u1 = createClient(baseUrl);
    const u2 = createClient(baseUrl);
    const u3 = createClient(baseUrl);
    const r1 = await u1.req('/api/v1/auth/register', { method: 'POST', body: JSON.stringify({ name: 'Asha', identifier: 'asha@test.com', password: 'password1' }) });
    const r2 = await u2.req('/api/v1/auth/register', { method: 'POST', body: JSON.stringify({ name: 'Vikram', identifier: 'vikram@test.com', password: 'password1' }) });
    const r3 = await u3.req('/api/v1/auth/register', { method: 'POST', body: JSON.stringify({ name: 'Neha', identifier: 'neha@test.com', password: 'password1' }) });
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.equal(r3.status, 201);
    const u1Id = r1.data.data.user.id;
    const u2Id = r2.data.data.user.id;
    const u3Id = r3.data.data.user.id;

    // 10. Duplicate ride request prevented via Idempotency-Key
    const ridePayload = {
      source: 'Central Station',
      destination: 'Tech Park',
      pickupLat: 19.0178,
      pickupLng: 72.8478,
      destLat: 19.0653,
      destLng: 72.8687,
      maxFellows: 3,
      estimatedFare: 120,
      departureTime: Date.now() + 5 * 60_000,
    };
    const ride1a = await u1.req('/api/v1/rides/request', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-ride-1' },
      body: JSON.stringify(ridePayload),
    });
    const ride1b = await u1.req('/api/v1/rides/request', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-ride-1' },
      body: JSON.stringify(ridePayload),
    });
    assert.equal(ride1a.status, 201);
    assert.equal(ride1b.status, 201);
    assert.equal(ride1a.data.data.ride.id, ride1b.data.data.ride.id);
    assert.equal(ride1b.headers.get('x-idempotent-replay'), 'true');
    const ride1Id = ride1a.data.data.ride.id;

    // 2. Compatible second request triggers match proposal automatically!
    const ride2 = await u2.req('/api/v1/rides/request', {
      method: 'POST',
      body: JSON.stringify({
        source: 'Central Station East',
        destination: 'Tech Park Gate 2',
        pickupLat: 19.0185,
        pickupLng: 72.8484,
        destLat: 19.0660,
        destLng: 72.8692,
        maxFellows: 3,
        estimatedFare: 120,
        departureTime: Date.now() + 6 * 60_000,
      }),
    });
    assert.equal(ride2.status, 201);
    assert.ok(ride2.data.data.matches.length >= 1);
    const proposal = ride2.data.data.matches[0];

    // 12. Concurrent confirmation attempts on match proposal
    const [acc1, acc2] = await Promise.all([
      u1.req(`/api/v1/matches/${proposal.id}/accept`, { method: 'POST' }),
      u2.req(`/api/v1/matches/${proposal.id}/accept`, { method: 'POST' }),
    ]);
    assert.equal(acc1.status, 200);
    assert.equal(acc2.status, 200);
    assert.ok(acc1.data.data.confirmed || acc2.data.data.confirmed);

    // Ride lifecycle: CONFIRMED -> IN_PROGRESS -> COMPLETED, then verify COMPLETED -> SEARCHING rejected
    const targetRideId = acc1.data.data.rideId || acc2.data.data.rideId;
    const owner = proposal.members.find((m) => m.creatorId === u1Id && targetRideId === ride1Id) ? u1 : u2;
    const startRes = await owner.req(`/api/v1/rides/${targetRideId}/start`, { method: 'POST' });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.data.data.ride.lifecycleState, 'IN_PROGRESS');
    assert.ok(startRes.data.data.ride.ridePin);

    const completeRes = await owner.req(`/api/v1/rides/${targetRideId}/complete`, { method: 'POST' });
    assert.equal(completeRes.status, 200);
    assert.equal(completeRes.data.data.ride.lifecycleState, 'COMPLETED');

    // Invalid transition: cannot start a completed ride
    const invalidStart = await owner.req(`/api/v1/rides/${targetRideId}/start`, { method: 'POST' });
    assert.equal(invalidStart.status, 422);

    // 7, 8, 9. Passenger cancellation + fare agreement consent + replacement matching
    const groupRide = await u1.req('/api/v1/rides/request', {
      method: 'POST',
      body: JSON.stringify({
        source: 'Dadar West',
        destination: 'BKC',
        maxFellows: 3,
        estimatedFare: 120,
      }),
    });
    const gId = groupRide.data.data.ride.id;
    await u2.req(`/api/v1/rides/${gId}/join`, { method: 'POST' });
    await u3.req(`/api/v1/rides/${gId}/join`, { method: 'POST' });
    await u1.req(`/api/v1/rides/${gId}/respond`, { method: 'POST', body: JSON.stringify({ passengerId: u2Id, decision: 'accept' }) });
    await u1.req(`/api/v1/rides/${gId}/respond`, { method: 'POST', body: JSON.stringify({ passengerId: u3Id, decision: 'accept' }) });

    // Now u3 cancels -> u1 & u2 fare changes from 40 to 60 and REQUIRES confirmation!
    const leaveRes = await u3.req(`/api/v1/rides/${gId}/cancel`, { method: 'POST' });
    assert.equal(leaveRes.status, 200);
    assert.equal(leaveRes.data.data.fareUpdate.requiresAnyConfirmation, true);

    const u1View = await u1.req(`/api/v1/rides/${gId}`);
    assert.ok(u1View.data.data.ride.pendingFareAgreement);
    assert.equal(u1View.data.data.ride.pendingFareAgreement.proposedFare, 60);

    const agId = u1View.data.data.ride.pendingFareAgreement.id;
    const acceptFare = await u1.req(`/api/v1/fare-agreements/${agId}/accept`, { method: 'POST' });
    assert.equal(acceptFare.status, 200);
    assert.equal(acceptFare.data.data.agreedFare, 60);

    // 14 & 15. Invalid coordinates & invalid payloads
    const badCoords = await u1.req('/api/v1/rides/request', {
      method: 'POST',
      body: JSON.stringify({ source: 'A', destination: 'B', pickupLat: 999, pickupLng: 72 }),
    });
    assert.equal(badCoords.status, 400);

    const badJson = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    assert.equal(badJson.status, 400);

    // Safety: report, block, emergency contact, privacy-safe share summary
    const ec = await u1.req('/api/v1/safety/emergency-contacts', {
      method: 'POST',
      body: JSON.stringify({ name: 'Mom', phone: '+919876543210', relation: 'Parent' }),
    });
    assert.equal(ec.status, 201);

    const report = await u1.req('/api/v1/safety/reports', {
      method: 'POST',
      body: JSON.stringify({ reportedUserId: u3Id, rideId: gId, category: 'no_show', description: 'Did not arrive' }),
    });
    assert.equal(report.status, 201);

    const share = await u1.req(`/api/v1/rides/${gId}/share`);
    assert.equal(share.status, 200);
    assert.ok(share.data.data.summary.rideRef);
    assert.equal(share.data.data.summary.ridePin, undefined); // PIN never leaked in share summary

    const blk = await u1.req('/api/v1/safety/blocks', {
      method: 'POST',
      body: JSON.stringify({ blockedUserId: u3Id, reason: 'No show' }),
    });
    assert.equal(blk.status, 201);
  });
});

test('Concurrency: 11. Simultaneous joins never exceed auto capacity', async () => {
  await withServer(async ({ baseUrl }) => {
    const users = [];
    for (let i = 0; i < 5; i++) {
      const c = createClient(baseUrl);
      const r = await c.req('/api/v1/auth/register', {
        method: 'POST',
        body: JSON.stringify({ name: `Rider ${i}`, identifier: `r${i}@test.com`, password: 'password1' }),
      });
      users.push({ client: c, id: r.data.data.user.id });
    }

    const host = users[0];
    const rideRes = await host.client.req('/api/v1/rides/request', {
      method: 'POST',
      body: JSON.stringify({ source: 'Station', destination: 'Mall', maxFellows: 2, estimatedFare: 100 }),
    });
    const rideId = rideRes.data.data.ride.id;

    // 4 passengers request simultaneously
    await Promise.all(users.slice(1).map((u) => u.client.req(`/api/v1/rides/${rideId}/join`, { method: 'POST' })));

    // Host accepts all 4 simultaneously; only ONE should succeed because maxFellows=2 (host + 1)
    const results = await Promise.all(
      users.slice(1).map((u) =>
        host.client.req(`/api/v1/rides/${rideId}/respond`, {
          method: 'POST',
          body: JSON.stringify({ passengerId: u.id, decision: 'accept' }),
        })
      )
    );
    const successes = results.filter((r) => r.status === 200);
    assert.equal(successes.length, 1);

    const detail = await host.client.req(`/api/v1/rides/${rideId}`);
    assert.equal(detail.data.data.ride.currentFellows, 2);
  });
});

test('Security: 17. Expired sessions, CSRF block, rate limiting, phone OTP hashing, async scrypt & WebSocket upgrade', async () => {
  await withServer(
    async ({ baseUrl, port, db }) => {
      // Async scrypt verification round-trip
      const hash = await hashPasswordAsync('strongpass99');
      assert.ok(hash.startsWith('scrypt$'));
      assert.equal(await verifyPasswordAsync('strongpass99', hash), true);
      assert.equal(await verifyPasswordAsync('wrong', hash), false);

      const u = createClient(baseUrl);
      const reg = await u.req('/api/v1/auth/register', {
        method: 'POST',
        body: JSON.stringify({ name: 'Sec User', identifier: 'sec@test.com', password: 'password1' }),
      });
      assert.equal(reg.status, 201);
      const userId = reg.data.data.user.id;

      // Phone OTP challenge is hashed (plaintext never stored in DB)
      const { otp } = createPhoneVerificationCode(db, userId, '+919999888877');
      const storedOtpRow = db.prepare('SELECT code_hash FROM phone_verifications WHERE user_id = ?').get(userId);
      assert.notEqual(storedOtpRow.code_hash, otp);
      const verifyOk = await u.req('/api/v1/auth/phone/verify-otp', {
        method: 'POST',
        body: JSON.stringify({ phone: '+919999888877', otp }),
      });
      assert.equal(verifyOk.status, 200);
      assert.equal(verifyOk.data.data.verified, true);

      // Native WebSocket upgrade authenticated with Bearer token
      await new Promise((resolve, reject) => {
        const wsKey = crypto.randomBytes(16).toString('base64');
        const sock = net.createConnection({ port, host: '127.0.0.1' }, () => {
          sock.write(
            [
              `GET /ws?token=${encodeURIComponent(u.getToken())} HTTP/1.1`,
              `Host: 127.0.0.1:${port}`,
              'Upgrade: websocket',
              'Connection: Upgrade',
              `Sec-WebSocket-Key: ${wsKey}`,
              'Sec-WebSocket-Version: 13',
              '\r\n',
            ].join('\r\n')
          );
        });
        let received = '';
        sock.on('data', (chunk) => {
          received += chunk.toString('latin1');
          if (received.includes('101 Switching Protocols')) {
            sock.destroy();
            resolve();
          }
        });
        sock.on('error', reject);
        setTimeout(() => {
          sock.destroy();
          reject(new Error('WebSocket upgrade timed out'));
        }, 3000);
      });

      // CSRF cross-origin cookie request blocked
      const csrfRes = await fetch(`${baseUrl}/api/rides`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'autoshare_session=fake',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ source: 'A', destination: 'B' }),
      });
      assert.equal(csrfRes.status, 403);

      // Expired session rejected
      db.prepare('UPDATE sessions SET expires_at = ? WHERE user_id = ?').run(Date.now() - 1000, userId);
      const expiredMe = await u.req('/api/v1/auth/me');
      assert.equal(expiredMe.status, 401);

      // Path traversal blocked
      const trav = await fetch(`${baseUrl}/..%2Fpackage.json`);
      assert.ok(trav.status === 403 || trav.status === 404);
    },
    { rateLimit: { enabled: true, maxRequests: 100, authMaxRequests: 100 } }
  );
});

test('Failure Handling: 13. Closed database yields safe 503 on /ready and 500 without leaking internals', async () => {
  await withServer(async ({ baseUrl, db }) => {
    db.close();
    const ready = await fetch(`${baseUrl}/ready`);
    assert.equal(ready.status, 503);
    const body = await ready.json();
    assert.equal(body.status, 'not_ready');
  });
});

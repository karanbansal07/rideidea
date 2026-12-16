import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.js';

function createClient(baseUrl) {
  let cookie = '';
  return {
    async req(urlPath, options = {}) {
      const headers = {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
        ...(options.headers || {}),
      };
      const res = await fetch(`${baseUrl}${urlPath}`, { ...options, headers });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        cookie = setCookie.split(';')[0];
      }
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
      return { status: res.status, data };
    },
  };
}

test('AutoShare private 1-on-1 chat, accept/reject, ratings, and posting duration/no-time-bound', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoshare-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const { server, db } = createApp({ dbPath });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Register Karan (Author), Meera (Passenger 1), Amit (Passenger 2)
    const karan = createClient(baseUrl);
    const kRes = await karan.req('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ name: 'Karan', identifier: 'karan@test.com', password: 'secret' }),
    });
    assert.equal(kRes.status, 201);
    const karanId = kRes.data.user.id;

    const meera = createClient(baseUrl);
    const mRes = await meera.req('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ name: 'Meera', identifier: 'meera@test.com', password: 'secret' }),
    });
    assert.equal(mRes.status, 201);
    const meeraId = mRes.data.user.id;

    const amit = createClient(baseUrl);
    const aRes = await amit.req('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ name: 'Amit', identifier: 'amit@test.com', password: 'secret' }),
    });
    assert.equal(aRes.status, 201);
    const amitId = aRes.data.user.id;

    // 2. Post a time-bound ride (30 mins) and a "No time bound" ride (null)
    const timedRes = await karan.req('/api/rides', {
      method: 'POST',
      body: JSON.stringify({
        source: 'Dadar Station',
        destination: 'Lower Parel',
        maxFellows: 3,
        estimatedFare: 150,
        departureLabel: 'Leaving Now',
        durationMinutes: 30,
      }),
    });
    assert.equal(timedRes.status, 201);
    const ride = timedRes.data.ride;
    assert.equal(ride.isTimeBound, true);
    assert.equal(ride.durationMinutes, 30);
    assert.ok(ride.expiresAt > Date.now());

    const noBoundRes = await karan.req('/api/rides', {
      method: 'POST',
      body: JSON.stringify({
        source: 'Andheri Station',
        destination: 'Powai',
        maxFellows: 2,
        estimatedFare: 100,
        departureLabel: 'In 10 mins',
        durationMinutes: null,
      }),
    });
    assert.equal(noBoundRes.status, 201);
    const noBoundRide = noBoundRes.data.ride;
    assert.equal(noBoundRide.isTimeBound, false);
    assert.equal(noBoundRide.expiresAt, null);

    // 3. Independent private 1-on-1 chat isolation
    const meeraRoom = `dm:${ride.id}:${meeraId}`;
    const amitRoom = `dm:${ride.id}:${amitId}`;

    const mMsg = await meera.req('/api/messages', {
      method: 'POST',
      body: JSON.stringify({ roomKey: meeraRoom, text: 'Hi Karan, Meera here near West Exit.' }),
    });
    assert.equal(mMsg.status, 201);

    const aMsg = await amit.req('/api/messages', {
      method: 'POST',
      body: JSON.stringify({ roomKey: amitRoom, text: 'Hello Karan, Amit here at East Gate.' }),
    });
    assert.equal(aMsg.status, 201);

    // Meera CANNOT read or post to Amit's private thread, and vice versa
    const meeraSnooping = await meera.req(`/api/messages?room=${amitRoom}`);
    assert.equal(meeraSnooping.status, 403);
    const amitSnooping = await amit.req(`/api/messages?room=${meeraRoom}`);
    assert.equal(amitSnooping.status, 403);
    const amitPostingToMeera = await amit.req('/api/messages', {
      method: 'POST',
      body: JSON.stringify({ roomKey: meeraRoom, text: 'Sneaky message' }),
    });
    assert.equal(amitPostingToMeera.status, 403);

    // Author (Karan) sees both independent private threads and replies to Meera only
    const karanChats = await karan.req('/api/chats');
    assert.equal(karanChats.status, 200);
    assert.ok(karanChats.data.chats.some((c) => c.roomKey === meeraRoom));
    assert.ok(karanChats.data.chats.some((c) => c.roomKey === amitRoom));

    const kReply = await karan.req('/api/messages', {
      method: 'POST',
      body: JSON.stringify({ roomKey: meeraRoom, text: 'Hey Meera, see you at West Exit!' }),
    });
    assert.equal(kReply.status, 201);

    const meeraChats = await meera.req('/api/chats');
    assert.equal(meeraChats.data.chats.length, 1);
    assert.equal(meeraChats.data.chats[0].roomKey, meeraRoom);

    // 4. Request to join + Author Accept / Reject
    const reqMeera = await meera.req(`/api/rides/${ride.id}/request`, { method: 'POST' });
    assert.equal(reqMeera.status, 200);
    assert.equal(reqMeera.data.ride.myRequestStatus, 'pending');
    assert.equal(reqMeera.data.ride.currentFellows, 1);

    const reqAmit = await amit.req(`/api/rides/${ride.id}/request`, { method: 'POST' });
    assert.equal(reqAmit.status, 200);
    assert.equal(reqAmit.data.ride.myRequestStatus, 'pending');

    // Non-author cannot accept/reject
    const unauthorizedAccept = await amit.req(`/api/rides/${ride.id}/respond`, {
      method: 'POST',
      body: JSON.stringify({ passengerId: amitId, decision: 'accept' }),
    });
    assert.equal(unauthorizedAccept.status, 403);

    // Author accepts Meera and rejects Amit
    const acceptMeera = await karan.req(`/api/rides/${ride.id}/respond`, {
      method: 'POST',
      body: JSON.stringify({ passengerId: meeraId, decision: 'accept' }),
    });
    assert.equal(acceptMeera.status, 200);
    assert.equal(acceptMeera.data.ride.currentFellows, 2);

    const rejectAmit = await karan.req(`/api/rides/${ride.id}/respond`, {
      method: 'POST',
      body: JSON.stringify({ passengerId: amitId, decision: 'reject' }),
    });
    assert.equal(rejectAmit.status, 200);
    assert.equal(rejectAmit.data.ride.currentFellows, 2);

    const amitCheck = await amit.req('/api/rides?source=Dadar');
    assert.equal(amitCheck.data.rides[0].myRequestStatus, 'rejected');

    // 5. User ratings (accepted co-riders can rate; rejected user cannot)
    const rateByRejected = await amit.req('/api/ratings', {
      method: 'POST',
      body: JSON.stringify({ rideId: ride.id, ratedUserId: karanId, score: 1 }),
    });
    assert.equal(rateByRejected.status, 403);

    const meeraRatesKaran = await meera.req('/api/ratings', {
      method: 'POST',
      body: JSON.stringify({ rideId: ride.id, ratedUserId: karanId, score: 5 }),
    });
    assert.equal(meeraRatesKaran.status, 201);
    assert.equal(meeraRatesKaran.data.ratingAvg, 5);
    assert.equal(meeraRatesKaran.data.ratingCount, 1);

    const karanMe = await karan.req('/api/auth/me');
    assert.equal(karanMe.data.user.ratingAvg, 5);
    assert.equal(karanMe.data.user.ratingCount, 1);

    // 6. Expiry hides timed ride when past expires_at while "No time bound" ride stays active
    db.prepare('UPDATE rides SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, ride.id);
    const afterExpiry = await karan.req('/api/rides');
    assert.ok(!afterExpiry.data.rides.some((r) => r.id === ride.id));
    assert.ok(afterExpiry.data.rides.some((r) => r.id === noBoundRide.id));

    // 7. When a ride becomes full (2/2 fellows on noBoundRide), it is automatically removed from GET /api/rides
    const reqFull = await meera.req(`/api/rides/${noBoundRide.id}/request`, { method: 'POST' });
    assert.equal(reqFull.status, 200);
    const acceptFull = await karan.req(`/api/rides/${noBoundRide.id}/respond`, {
      method: 'POST',
      body: JSON.stringify({ passengerId: meeraId, decision: 'accept' }),
    });
    assert.equal(acceptFull.status, 200);
    assert.equal(acceptFull.data.autoDeleted, true);
    assert.equal(acceptFull.data.ride.currentFellows, 2);

    const activeAfterFull = await karan.req('/api/rides');
    assert.ok(!activeAfterFull.data.rides.some((r) => r.id === noBoundRide.id));

    // Private chat and rating between accepted fellows still work after auto-removal from board
    const postFullMsg = await meera.req('/api/messages', {
      method: 'POST',
      body: JSON.stringify({ roomKey: `dm:${noBoundRide.id}:${meeraId}`, text: 'Awesome, see you at Andheri!' }),
    });
    assert.equal(postFullMsg.status, 201);

    // 8. Custom duration (e.g. 47 mins) + per-tab Bearer token auth
    assert.ok(kRes.data.token);
    assert.ok(mRes.data.token);
    const customRideRes = await fetch(`${baseUrl}/api/rides`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${kRes.data.token}`,
      },
      body: JSON.stringify({
        source: 'Bandra',
        destination: 'BKC',
        maxFellows: 2,
        estimatedFare: 80,
        durationMinutes: 47,
      }),
    });
    assert.equal(customRideRes.status, 201);
    const customData = await customRideRes.json();
    assert.equal(customData.ride.durationMinutes, 47);

    // Even if both Bearer tokens are tested in the same test process, each identifies its own user
    const meWithBearer = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${mRes.data.token}` },
    });
    const meBearerData = await meWithBearer.json();
    assert.equal(meBearerData.user.id, meeraId);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

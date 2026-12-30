import crypto from 'node:crypto';
import { acceptWebSocketUpgrade } from './ws.js';

export const DOMAIN_EVENTS = Object.freeze({
  RIDE_REQUEST_CREATED: 'RIDE_REQUEST_CREATED',
  MATCH_FOUND: 'MATCH_FOUND',
  PASSENGER_JOINED: 'PASSENGER_JOINED',
  PASSENGER_LEFT: 'PASSENGER_LEFT',
  RIDE_CONFIRMED: 'RIDE_CONFIRMED',
  FARE_UPDATED: 'FARE_UPDATED',
  RIDE_STARTED: 'RIDE_STARTED',
  RIDE_COMPLETED: 'RIDE_COMPLETED',
  RIDE_CANCELLED: 'RIDE_CANCELLED',
});

/**
 * Manages both Server-Sent Events (SSE) and native RFC 6455 WebSocket clients.
 * Includes proper keep-alive cleanup, duplicate-event IDs, and graceful closeAll().
 */
export class RealtimeHub {
  constructor() {
    this.sseClients = new Set();
    this.wsClients = new Set();
  }

  get connectionCount() {
    return this.sseClients.size + this.wsClients.size;
  }

  addClient(res, userId) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('event: connected\ndata: {"ok":true}\n\n');

    const client = { res, userId, keepAlive: null };
    client.keepAlive = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        this.removeClient(client);
        return;
      }
      try {
        res.write(': ping\n\n');
      } catch {
        this.removeClient(client);
      }
    }, 25_000);
    client.keepAlive.unref?.();

    this.sseClients.add(client);

    res.on('close', () => this.removeClient(client));
    res.on('error', () => this.removeClient(client));
    return client;
  }

  removeClient(client) {
    if (!client) return;
    if (client.keepAlive) {
      clearInterval(client.keepAlive);
      client.keepAlive = null;
    }
    this.sseClients.delete(client);
  }

  handleWsUpgrade(req, socket, user) {
    const conn = acceptWebSocketUpgrade(req, socket, user, {
      onClose: (c) => this.wsClients.delete(c),
      onMessage: (c, msg) => {
        if (msg?.type === 'subscribe' && typeof msg.channel === 'string') {
          c.send('subscribed', { channel: msg.channel.slice(0, 64) });
        }
      },
    });
    if (conn) this.wsClients.add(conn);
    return conn;
  }

  #enrichEnvelope(event, payload) {
    const eventId = crypto.randomUUID();
    return {
      eventId,
      event,
      ts: Date.now(),
      data: payload ?? {},
    };
  }

  broadcast(event, payload = {}) {
    const envelope = this.#enrichEnvelope(event, payload);
    const sseFrame = `id: ${envelope.eventId}\nevent: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;

    for (const client of this.sseClients) {
      try {
        client.res.write(sseFrame);
      } catch {
        this.removeClient(client);
      }
    }

    for (const ws of this.wsClients) {
      ws.send(event, { eventId: envelope.eventId, ts: envelope.ts, data: payload });
    }
  }

  /**
   * Sends a real-time event ONLY to the specified user IDs (e.g., author + single passenger).
   */
  sendToUsers(userIds, event, payload = {}) {
    const allowed = new Set(userIds);
    const envelope = this.#enrichEnvelope(event, payload);
    const sseFrame = `id: ${envelope.eventId}\nevent: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;

    for (const client of this.sseClients) {
      if (!allowed.has(client.userId)) continue;
      try {
        client.res.write(sseFrame);
      } catch {
        this.removeClient(client);
      }
    }

    for (const ws of this.wsClients) {
      if (!allowed.has(ws.userId)) continue;
      ws.send(event, { eventId: envelope.eventId, ts: envelope.ts, data: payload });
    }
  }

  /**
   * Cleanly closes all active SSE & WebSocket connections during graceful shutdown.
   */
  closeAll() {
    for (const client of [...this.sseClients]) {
      this.removeClient(client);
      try {
        client.res.end();
      } catch {
        // ignore close errors
      }
    }
    for (const ws of [...this.wsClients]) {
      ws.close(1001);
    }
    this.wsClients.clear();
  }
}

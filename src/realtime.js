/**
 * Manages Server-Sent Events (SSE) clients for real-time ride and private chat updates.
 */
export class RealtimeHub {
  constructor() {
    this.clients = new Set();
  }

  addClient(res, userId) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write('event: connected\ndata: {"ok":true}\n\n');

    const client = { res, userId };
    this.clients.add(client);

    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        this.removeClient(client, keepAlive);
      }
    }, 25000);

    res.on('close', () => {
      this.removeClient(client, keepAlive);
    });
  }

  removeClient(client, keepAlive) {
    clearInterval(keepAlive);
    this.clients.delete(client);
  }

  broadcast(event, payload) {
    const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.clients) {
      try {
        client.res.write(data);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  /**
   * Sends a real-time event ONLY to the specified user IDs (e.g., author + single passenger).
   */
  sendToUsers(userIds, event, payload) {
    const allowed = new Set(userIds);
    const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.clients) {
      if (!allowed.has(client.userId)) continue;
      try {
        client.res.write(data);
      } catch {
        this.clients.delete(client);
      }
    }
  }
}

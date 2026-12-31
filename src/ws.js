import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD_BYTES = 16 * 1024;

export function encodeWsFrame(payload, opcode = 0x1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

/**
 * Parses incoming RFC 6455 frames from a raw TCP buffer.
 * Returns { frames, rest } so partial frames remain buffered.
 */
export function decodeWsFrames(buffer) {
  const frames = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const byte1 = buffer[offset];
    const byte2 = buffer[offset + 1];
    const opcode = byte1 & 0x0f;
    const masked = Boolean(byte2 & 0x80);
    let payloadLen = byte2 & 0x7f;
    let headerLen = 2;

    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break;
      const bigLen = buffer.readBigUInt64BE(offset + 2);
      if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
        return { error: 'FRAME_TOO_LARGE', frames, rest: Buffer.alloc(0) };
      }
      payloadLen = Number(bigLen);
      headerLen = 10;
    }

    if (payloadLen > MAX_PAYLOAD_BYTES) {
      return { error: 'FRAME_TOO_LARGE', frames, rest: Buffer.alloc(0) };
    }

    const maskLen = masked ? 4 : 0;
    const totalLen = headerLen + maskLen + payloadLen;
    if (offset + totalLen > buffer.length) break;

    let payload = buffer.subarray(offset + headerLen + maskLen, offset + totalLen);
    if (masked) {
      const mask = buffer.subarray(offset + headerLen, offset + headerLen + 4);
      const unmasked = Buffer.alloc(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        unmasked[i] = payload[i] ^ mask[i % 4];
      }
      payload = unmasked;
    }

    frames.push({ opcode, payload });
    offset += totalLen;
  }

  return { frames, rest: buffer.subarray(offset), error: null };
}

/**
 * Performs the RFC 6455 HTTP Upgrade handshake on an authenticated socket.
 */
export function acceptWebSocketUpgrade(req, socket, user, { onClose, onMessage, heartbeatMs = 25_000 } = {}) {
  const key = req.headers['sec-websocket-key'];
  const version = req.headers['sec-websocket-version'];
  if (!key || version !== '13') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n')
  );

  let buffer = Buffer.alloc(0);
  let closed = false;
  let awaitingPong = false;

  const conn = {
    id: crypto.randomUUID(),
    userId: user.id,
    send(event, payload) {
      if (closed || socket.destroyed) return false;
      try {
        const frame = encodeWsFrame(JSON.stringify({ event, ...payload }));
        socket.write(frame);
        return true;
      } catch {
        close();
        return false;
      }
    },
    close(code = 1000) {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      try {
        const body = Buffer.alloc(2);
        body.writeUInt16BE(code, 0);
        socket.write(encodeWsFrame(body, 0x8));
      } catch {
        // ignore write errors during close
      }
      socket.destroy();
      onClose?.(conn);
    },
  };

  const heartbeat = setInterval(() => {
    if (closed || socket.destroyed) {
      conn.close();
      return;
    }
    if (awaitingPong) {
      conn.close(1001);
      return;
    }
    awaitingPong = true;
    try {
      socket.write(encodeWsFrame(Buffer.alloc(0), 0x9)); // Ping
    } catch {
      conn.close();
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  socket.on('data', (chunk) => {
    if (closed) return;
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > MAX_PAYLOAD_BYTES * 2) {
      conn.close(1009);
      return;
    }

    const { frames, rest, error } = decodeWsFrames(buffer);
    buffer = rest;
    if (error) {
      conn.close(1009);
      return;
    }

    for (const frame of frames) {
      if (frame.opcode === 0x8) {
        conn.close(1000);
        return;
      }
      if (frame.opcode === 0x9) {
        // Ping -> Pong
        try {
          socket.write(encodeWsFrame(frame.payload, 0xa));
        } catch {
          conn.close();
          return;
        }
      } else if (frame.opcode === 0xa) {
        awaitingPong = false;
      } else if (frame.opcode === 0x1) {
        try {
          const msg = JSON.parse(frame.payload.toString('utf8'));
          if (msg?.type === 'ping') {
            conn.send('pong', { ts: Date.now() });
          } else {
            onMessage?.(conn, msg);
          }
        } catch {
          conn.send('error', { code: 'INVALID_EVENT', message: 'Invalid JSON event payload.' });
        }
      }
    }
  });

  socket.on('close', () => conn.close());
  socket.on('error', () => conn.close());

  conn.send('connected', { ok: true, ts: Date.now(), connectionId: conn.id });
  return conn;
}

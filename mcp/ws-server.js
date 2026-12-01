'use strict';

const crypto = require('crypto');
const EventEmitter = require('events');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * Lightweight, zero-dependency RFC 6455 WebSocket connection wrapper
 * built directly on Node.js http.Server 'upgrade' sockets.
 */
class WebSocketConnection extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.url = req.url || '/';
    this.readyState = 1; // OPEN
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = null;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._cleanup(1006, ''));
    socket.on('end', () => this._cleanup(1000, ''));
    socket.on('error', (err) => {
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
      this._cleanup(1006, err.message);
    });
  }

  _cleanup(code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3; // CLOSED
    this.emit('close', code, reason);
  }

  _onData(chunk) {
    this._buffer = Buffer.concat([this._buffer, chunk]);

    while (this._buffer.length >= 2) {
      const firstByte = this._buffer[0];
      const secondByte = this._buffer[1];

      const fin = (firstByte & 0x80) !== 0;
      const opcode = firstByte & 0x0f;
      const masked = (secondByte & 0x80) !== 0;
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const high = this._buffer.readUInt32BE(2);
        const low = this._buffer.readUInt32BE(6);
        payloadLen = high * 0x100000000 + low;
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (this._buffer.length < totalLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = this._buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(this._buffer.subarray(offset, offset + payloadLen));
      this._buffer = this._buffer.subarray(totalLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      // Close frame
      let code = 1000;
      let reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString('utf8');
      }
      this.close(code, reason);
      return;
    }

    if (opcode === 0x9) {
      // Ping -> respond with Pong
      this._sendFrame(0xA, payload);
      this.emit('ping', payload);
      return;
    }

    if (opcode === 0xA) {
      // Pong
      this.emit('pong', payload);
      return;
    }

    if (opcode === 0x0) {
      // Continuation frame
      this._fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(this._fragments);
        const origOp = this._fragmentOpcode;
        this._fragments = [];
        this._fragmentOpcode = null;
        if (origOp === 0x1) {
          this.emit('message', full.toString('utf8'));
        } else {
          this.emit('message', full);
        }
      }
      return;
    }

    if (opcode === 0x1 || opcode === 0x2) {
      if (!fin) {
        this._fragmentOpcode = opcode;
        this._fragments = [payload];
        return;
      }
      if (opcode === 0x1) {
        this.emit('message', payload.toString('utf8'));
      } else {
        this.emit('message', payload);
      }
    }
  }

  _sendFrame(opcode, data) {
    if (this.readyState !== 1 || this.socket.destroyed) return;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const len = payload.length;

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
      const high = Math.floor(len / 0x100000000);
      const low = len >>> 0;
      header.writeUInt32BE(high, 2);
      header.writeUInt32BE(low, 6);
    }

    try {
      this.socket.write(Buffer.concat([header, payload]));
    } catch (_) {
      this._cleanup(1006, 'write error');
    }
  }

  send(data) {
    if (Buffer.isBuffer(data)) {
      this._sendFrame(0x2, data);
    } else {
      this._sendFrame(0x1, typeof data === 'string' ? data : JSON.stringify(data));
    }
  }

  ping(data = '') {
    this._sendFrame(0x9, data);
  }

  close(code = 1000, reason = '') {
    if (this.readyState === 3) return;
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this._sendFrame(0x8, payload);
    this.readyState = 3;
    try {
      this.socket.end();
    } catch (_) {}
    this.emit('close', code, reason);
  }
}

/**
 * Upgrade an incoming HTTP request to a WebSocketConnection.
 */
function upgradeWebSocket(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return null;
  }

  const acceptKey = crypto
    .createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');

  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey}`,
    '\r\n',
  ];

  socket.setNoDelay(true);
  socket.write(responseHeaders.join('\r\n'));

  return new WebSocketConnection(socket, req);
}

module.exports = { WebSocketConnection, upgradeWebSocket };

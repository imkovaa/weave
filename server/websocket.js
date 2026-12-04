// Serveur WebSocket (RFC 6455) minimal, sans dépendance : poignée de main, trames
// masquées, fragmentation, ping/pong et fermeture propre.

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa };

/** Termine la poignée de main HTTP et renvoie la connexion, ou null si la requête est invalide. */
export function acceptUpgrade(req, socket, head, { maxPayload = 8 * 1024 * 1024 } = {}) {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
  if (upgrade !== 'websocket' || typeof key !== 'string' || req.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return null;
  }
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  const ws = new WebSocketConnection(socket, maxPayload);
  if (head?.length) ws.feed(head);
  return ws;
}

export class WebSocketConnection extends EventEmitter {
  constructor(socket, maxPayload) {
    super();
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.closing = false;
    this.closed = false;
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.feed(chunk));
    socket.on('close', () => this.finish(1006));
    socket.on('error', () => this.finish(1006));
  }

  get open() {
    return !this.closing && !this.closed;
  }

  feed(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (!this.closing && this.parseFrame());
  }

  /** Lit une trame complète si elle est disponible. Renvoie false s'il faut attendre. */
  parseFrame() {
    const b = this.buffer;
    if (b.length < 2) return false;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let length = b[1] & 0x7f;
    let offset = 2;
    if (b[0] & 0x70) return this.fail(1002, 'reserved bits set');
    if (!masked) return this.fail(1002, 'client frames must be masked');
    if (length === 126) {
      if (b.length < 4) return false;
      length = b.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (b.length < 10) return false;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(this.maxPayload)) return this.fail(1009, 'message too big');
      length = Number(big);
      offset = 10;
    }
    if (length > this.maxPayload) return this.fail(1009, 'message too big');
    if (b.length < offset + 4 + length) return false;

    const mask = b.subarray(offset, offset + 4);
    const payload = Buffer.from(b.subarray(offset + 4, offset + 4 + length));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.buffer = b.subarray(offset + 4 + length);

    if (opcode >= 0x8) {
      if (!fin || length > 125) return this.fail(1002, 'invalid control frame');
      if (opcode === OP.close) {
        const code = length >= 2 ? payload.readUInt16BE(0) : 1000;
        this.close(code === 1005 || code === 1006 ? 1000 : code);
        return false;
      }
      if (opcode === OP.ping) this.sendFrame(OP.pong, payload);
      else if (opcode !== OP.pong) return this.fail(1002, 'unknown control opcode');
      return true;
    }

    if (opcode === OP.continuation) {
      if (!this.fragments.length) return this.fail(1002, 'unexpected continuation frame');
    } else if (opcode === OP.text || opcode === OP.binary) {
      if (this.fragments.length) return this.fail(1002, 'expected a continuation frame');
    } else {
      return this.fail(1002, 'unknown opcode');
    }
    this.fragmentBytes += payload.length;
    if (this.fragmentBytes > this.maxPayload) return this.fail(1009, 'message too big');
    this.fragments.push(payload);
    if (fin) {
      const message = Buffer.concat(this.fragments).toString('utf8');
      this.fragments = [];
      this.fragmentBytes = 0;
      this.emit('message', message);
    }
    return true;
  }

  sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  send(text) {
    if (this.open) this.sendFrame(OP.text, Buffer.from(text, 'utf8'));
  }

  close(code = 1000, reason = '') {
    if (this.closing || this.closed) return;
    this.closing = true;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    this.sendFrame(OP.close, body);
    this.socket.end();
    this.closeCode = code;
  }

  fail(code, reason) {
    this.close(code, reason);
    return false;
  }

  finish(code) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', this.closeCode ?? code);
  }
}

'use strict';
/**
 * ws.js — minimal WebSocket client (RFC 6455), zero deps.
 * Node 18 has no stable global WebSocket, and CDP needs one;
 * this implements exactly what CDP needs: text frames (any
 * size, fragmented), ping->pong, close. Client frames are
 * masked as the RFC requires.
 */
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { EventEmitter } = require('events');

function encodeFrame(payload, opcode) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const mask = crypto.randomBytes(4);
  let header;
  if (data.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | data.length;
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  header[0] = 0x80 | (opcode == null ? 0x1 : opcode); // FIN + opcode
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

/** Incremental frame parser. push(chunk) -> [{fin, opcode, payload}] */
function createFrameParser() {
  let buf = Buffer.alloc(0);
  return {
    push(chunk) {
      buf = Buffer.concat([buf, chunk]);
      const frames = [];
      while (true) {
        if (buf.length < 2) break;
        const fin = (buf[0] & 0x80) !== 0;
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < off + 2) break;
          len = buf.readUInt16BE(off); off += 2;
        } else if (len === 127) {
          if (buf.length < off + 8) break;
          len = Number(buf.readBigUInt64BE(off)); off += 8;
        }
        let mask = null;
        if (masked) {
          if (buf.length < off + 4) break;
          mask = buf.slice(off, off + 4); off += 4;
        }
        if (buf.length < off + len) break;
        let payload = buf.slice(off, off + len);
        if (mask) {
          payload = Buffer.from(payload);
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        }
        buf = buf.slice(off + len);
        frames.push({ fin, opcode, payload });
      }
      return frames;
    },
  };
}

class WsClient extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.parser = createFrameParser();
    this.fragments = [];
    socket.on('data', (chunk) => {
      for (const f of this.parser.push(chunk)) {
        if (f.opcode === 0x9) { this.socket.write(encodeFrame(f.payload, 0xa)); continue; } // ping->pong
        if (f.opcode === 0x8) { this.emit('close'); continue; }
        if (f.opcode === 0x1 || f.opcode === 0x2 || f.opcode === 0x0) {
          this.fragments.push(f.payload);
          if (f.fin) {
            const whole = Buffer.concat(this.fragments);
            this.fragments = [];
            this.emit('message', whole.toString('utf8'));
          }
        }
      }
    });
    socket.on('error', (e) => this.emit('error', e));
    socket.on('close', () => this.emit('close'));
  }
  send(text) { this.socket.write(encodeFrame(text, 0x1)); }
  close() {
    try { this.socket.write(encodeFrame(Buffer.alloc(0), 0x8)); } catch (_) { /* gone */ }
    try { this.socket.destroy(); } catch (_) { /* gone */ }
  }
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'wss:' ? https : http;
    const key = crypto.randomBytes(16).toString('base64');
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'wss:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13',
      },
    });
    req.on('upgrade', (res, socket) => resolve(new WsClient(socket)));
    req.on('response', (res) => reject(new Error('WebSocket upgrade refused: HTTP ' + res.statusCode)));
    req.on('error', reject);
    req.end();
  });
}

module.exports = { connectWs, encodeFrame, createFrameParser };

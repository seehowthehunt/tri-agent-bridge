import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function buildWsUpgradeRequest(host = 'localhost') {
  const key = crypto.randomBytes(16).toString('base64');
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  const text =
    `GET / HTTP/1.1\r\n` +
    `Host: ${host}\r\n` +
    `Upgrade: websocket\r\n` +
    `Connection: Upgrade\r\n` +
    `Sec-WebSocket-Key: ${key}\r\n` +
    `Sec-WebSocket-Version: 13\r\n\r\n`;
  return { text, accept };
}

function encodeClientFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '');
  const len = payload.length;
  const mask = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, masked]);
}

export function encodeWsText(str) {
  return encodeClientFrame(0x1, Buffer.from(str, 'utf8'));
}

export function encodeWsPong(payload = Buffer.alloc(0)) {
  return encodeClientFrame(0xA, payload);
}

export function encodeWsClose() {
  return encodeClientFrame(0x8, Buffer.alloc(0));
}

export class WsFrameDecoder {
  constructor({ upgraded = false, accept = null } = {}) {
    this.upgraded = upgraded;
    this.accept = accept;
    this.buf = Buffer.alloc(0);
    this.fragments = [];
  }

  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    const events = [];

    if (!this.upgraded) {
      const idx = this.buf.indexOf('\r\n\r\n');
      if (idx === -1) return events;
      const head = this.buf.subarray(0, idx).toString('latin1');
      this.buf = this.buf.subarray(idx + 4);
      if (!/^HTTP\/1\.1 101\b/i.test(head)) {
        throw new Error(`WebSocket upgrade failed: ${head.split('\r\n')[0]}`);
      }
      if (this.accept) {
        const m = /^Sec-WebSocket-Accept:\s*(.+)$/im.exec(head);
        if (!m || m[1].trim() !== this.accept) {
          throw new Error('WebSocket upgrade Sec-WebSocket-Accept mismatch.');
        }
      }
      this.upgraded = true;
      events.push({ type: 'open' });
    }

    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buf.length < 4) break;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) break;
        len = Number(this.buf.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buf.length < offset + maskLen + len) break;

      let payload = this.buf.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      }
      this.buf = this.buf.subarray(offset + maskLen + len);

      if (opcode === 0x8) {
        events.push({ type: 'close' });
      } else if (opcode === 0x9) {
        events.push({ type: 'ping', payload });
      } else if (opcode === 0xA) {
        events.push({ type: 'pong', payload });
      } else if (opcode === 0x1 || opcode === 0x0) {
        this.fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(this.fragments).toString('utf8');
          this.fragments = [];
          events.push({ type: 'text', text });
        }
      }
    }

    return events;
  }
}

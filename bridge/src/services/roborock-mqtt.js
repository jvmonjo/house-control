import net from 'node:net';
import tls from 'node:tls';

// Minimal MQTT 5 client over TLS/TCP for Roborock's broker (QoS 0 both ways,
// ping while idle, no external dependencies).

function varint(value) {
  const bytes = [];
  let n = value;
  do {
    let byte = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) byte |= 0x80;
    bytes.push(byte);
  } while (n > 0);
  return Buffer.from(bytes);
}

function binary(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const len = Buffer.allocUnsafe(2);
  len.writeUInt16BE(buf.length, 0);
  return Buffer.concat([len, buf]);
}

function mqttString(text) {
  return binary(Buffer.from(text, 'utf8'));
}

function buildPacket(header, body) {
  return Buffer.concat([Buffer.from([header]), varint(body.length), body]);
}

export const MQTTPacket = {
  varint,
  string: mqttString,
  binary,
  PINGREQ: Buffer.from([0xc0, 0x00]),
  DISCONNECT: Buffer.from([0xe0, 0x00]),

  connect({ clientId, username, password, keepAlive }) {
    const ka = Buffer.allocUnsafe(2);
    ka.writeUInt16BE(keepAlive & 0xffff, 0);
    const body = Buffer.concat([
      mqttString('MQTT'),
      Buffer.from([5, 0xc2]), // protocol level 5, user name + password + clean start
      ka,
      Buffer.from([0]), // empty properties
      mqttString(clientId),
      mqttString(username),
      binary(Buffer.from(password, 'utf8')),
    ]);
    return buildPacket(0x10, body);
  },

  subscribe({ packetId, topic }) {
    const id = Buffer.allocUnsafe(2);
    id.writeUInt16BE(packetId & 0xffff, 0);
    const body = Buffer.concat([
      id,
      Buffer.from([0]), // empty properties
      mqttString(topic),
      Buffer.from([0]), // QoS 0
    ]);
    return buildPacket(0x82, body);
  },

  publish({ topic, payload }) {
    const payloadBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const body = Buffer.concat([
      mqttString(topic),
      Buffer.from([0]), // empty properties
      payloadBuf,
    ]);
    return buildPacket(0x30, body);
  },

  puback(packetId) {
    const id = Buffer.allocUnsafe(2);
    id.writeUInt16BE(packetId & 0xffff, 0);
    return buildPacket(0x40, id);
  },

  parse(buffer) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (buf.length < 2) return { packet: null, rest: buf };
    let length = 0;
    let multiplier = 1;
    let index = 1;
    while (true) {
      if (index >= buf.length) return { packet: null, rest: buf };
      if (index > 4) throw new Error('Malformed MQTT packet length');
      const byte = buf[index];
      length += (byte & 0x7f) * multiplier;
      multiplier *= 128;
      index += 1;
      if ((byte & 0x80) === 0) break;
    }
    if (buf.length < index + length) return { packet: null, rest: buf };
    const body = buf.subarray(index, index + length);
    const rest = buf.subarray(index + length);
    const packet = decodeBody(buf[0], body);
    return { packet, rest };
  },
};

function decodeBody(header, body) {
  let at = 0;
  const u16 = () => {
    if (at + 2 > body.length) throw new Error('Malformed MQTT u16');
    const v = body.readUInt16BE(at);
    at += 2;
    return v;
  };
  const skipProperties = () => {
    let length = 0;
    let multiplier = 1;
    while (true) {
      if (at >= body.length) throw new Error('Malformed MQTT properties');
      const byte = body[at];
      at += 1;
      length += (byte & 0x7f) * multiplier;
      multiplier *= 128;
      if ((byte & 0x80) === 0) break;
    }
    if (at + length > body.length) throw new Error('Malformed MQTT properties length');
    at += length;
  };

  const packetType = header >> 4;
  switch (packetType) {
    case 2: // CONNACK
      if (body.length < 2) throw new Error('Malformed MQTT CONNACK');
      return { type: 'connack', reason: body[1] };
    case 3: { // PUBLISH
      const qos = (header >> 1) & 3;
      const topicLength = u16();
      if (at + topicLength > body.length) throw new Error('Malformed MQTT PUBLISH topic');
      const topic = body.subarray(at, at + topicLength).toString('utf8');
      at += topicLength;
      const packetId = qos > 0 ? u16() : null;
      skipProperties();
      return { type: 'publish', topic, payload: Buffer.from(body.subarray(at)), qos, packetId };
    }
    case 9: { // SUBACK
      const packetId = u16();
      skipProperties();
      return { type: 'suback', packetId, reasons: [...body.subarray(at)] };
    }
    case 13: // PINGRESP
      return { type: 'pingResponse' };
    case 14: // DISCONNECT
      return { type: 'disconnect', reason: body.length ? body[0] : 0 };
    default:
      return { type: 'other', packetType };
  }
}

export class MqttRefusedError extends Error {
  constructor(reason) {
    super(`Roborock MQTT connection refused (code ${reason})`);
    this.name = 'MqttRefusedError';
    this.code = 'MQTT_REFUSED';
    this.reason = reason;
  }
}

export class MqttClosedError extends Error {
  constructor() {
    super('The connection to Roborock closed.');
    this.name = 'MqttClosedError';
    this.code = 'MQTT_CLOSED';
  }
}

export class RoborockMQTT {
  constructor({ host, port, tls: useTls = true, clientId, username, password, keepAlive = 45, connectSocket = null }) {
    this.host = host;
    this.port = port;
    this.tls = useTls;
    this.clientId = clientId;
    this.username = username;
    this.password = password;
    this.keepAlive = keepAlive;
    this.connectSocket = connectSocket;

    this.onMessage = null;
    this.onClose = null;
    this.isOpen = false;

    this._socket = null;
    this._buffer = Buffer.alloc(0);
    this._connack = null;
    this._connackReason = null;
    this._subacks = new Map();
    this._subackReasons = new Map();
    this._nextPacketId = 1;
    this._pingTimer = null;
    this._lastHeard = Date.now();
  }

  async connect(timeoutMs = 10_000) {
    const socket = this.connectSocket ? await this.connectSocket() : await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(arg);
      };
      const s = this.tls
        ? tls.connect({ host: this.host, port: this.port, servername: this.host })
        : net.connect({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        s.destroy();
        done(reject, new Error("Roborock's server did not answer."));
      }, timeoutMs);
      timer.unref?.();
      s.once(this.tls ? 'secureConnect' : 'connect', () => done(resolve, s));
      s.once('error', (err) => done(reject, err));
      s.once('close', () => done(reject, new MqttClosedError()));
    });

    this._socket = socket;
    this.isOpen = true;
    this._lastHeard = Date.now();

    socket.on('data', (chunk) => this._onData(socket, chunk));
    socket.on('error', () => this._lost(socket));
    socket.on('close', () => this._lost(socket));

    let reason;
    try {
      await this._write(MQTTPacket.connect({
        clientId: this.clientId,
        username: this.username,
        password: this.password,
        keepAlive: this.keepAlive,
      }));
      reason = await this._waitConnack(timeoutMs);
    } catch (err) {
      this.close(false);
      throw err;
    }

    if (reason !== 0) {
      this.close(false);
      throw new MqttRefusedError(reason);
    }

    const intervalMs = Math.max(1000, Math.round((this.keepAlive * 1000) / 3));
    this._pingTimer = setInterval(() => {
      if (!this.isOpen || !this._socket) return;
      const quiet = Date.now() - this._lastHeard;
      if (quiet > this.keepAlive * 1500) {
        this._lost(this._socket);
        return;
      }
      if (quiet > this.keepAlive * (2000 / 3)) {
        this._write(MQTTPacket.PINGREQ).catch(() => {});
      }
    }, intervalMs);
    this._pingTimer.unref?.();
  }

  async subscribe(topic, timeoutMs = 10_000) {
    const id = this._nextPacketId;
    this._nextPacketId = this._nextPacketId >= 0xffff ? 1 : this._nextPacketId + 1;
    await this._write(MQTTPacket.subscribe({ packetId: id, topic }));
    const reasons = await this._waitSuback(id, timeoutMs);
    const refused = reasons.find((r) => r >= 0x80);
    if (refused != null) throw new MqttRefusedError(refused);
  }

  async publish(topic, payload) {
    await this._write(MQTTPacket.publish({ topic, payload }));
  }

  close(sendDisconnect = true) {
    const socket = this._socket;
    if (!socket) return;
    this._socket = null;
    this.isOpen = false;
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    try {
      if (sendDisconnect && !socket.destroyed) {
        socket.end(MQTTPacket.DISCONNECT);
      } else {
        socket.destroy();
      }
    } catch {
      socket.destroy();
    }
    this._failWaiters(new MqttClosedError());
  }

  _write(data) {
    return new Promise((resolve, reject) => {
      const socket = this._socket;
      if (!socket || !this.isOpen || socket.destroyed) {
        reject(new MqttClosedError());
        return;
      }
      socket.write(data, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  _onData(socket, chunk) {
    if (socket !== this._socket) return;
    this._lastHeard = Date.now();
    this._buffer = Buffer.concat([this._buffer, chunk]);
    try {
      while (true) {
        const { packet, rest } = MQTTPacket.parse(this._buffer);
        this._buffer = rest;
        if (!packet) break;
        this._handlePacket(packet);
      }
    } catch {
      this._lost(socket);
    }
  }

  _handlePacket(packet) {
    switch (packet.type) {
      case 'connack':
        if (this._connack) {
          const w = this._connack;
          this._connack = null;
          w.resolve(packet.reason);
        } else {
          this._connackReason = packet.reason;
        }
        break;
      case 'suback': {
        const w = this._subacks.get(packet.packetId);
        if (w) {
          this._subacks.delete(packet.packetId);
          w.resolve(packet.reasons);
        } else {
          this._subackReasons.set(packet.packetId, packet.reasons);
        }
        break;
      }
      case 'publish':
        if (packet.qos === 1 && packet.packetId != null) {
          this._write(MQTTPacket.puback(packet.packetId)).catch(() => {});
        }
        this.onMessage?.(packet.topic, packet.payload);
        break;
      case 'disconnect':
        this._lost(this._socket);
        break;
      default:
        break;
    }
  }

  _lost(socket) {
    if (!socket || socket !== this._socket) return;
    this.close(false);
    this.onClose?.();
  }

  _failWaiters(err) {
    if (this._connack) {
      const w = this._connack;
      this._connack = null;
      w.reject(err);
    }
    for (const w of this._subacks.values()) {
      w.reject(err);
    }
    this._subacks.clear();
  }

  _waitConnack(timeoutMs) {
    if (this._connackReason != null) {
      const r = this._connackReason;
      this._connackReason = null;
      return Promise.resolve(r);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._connack) {
          this._connack = null;
          reject(new Error("Roborock's server did not answer."));
        }
      }, timeoutMs);
      timer.unref?.();
      this._connack = {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
    });
  }

  _waitSuback(id, timeoutMs) {
    if (this._subackReasons.has(id)) {
      const r = this._subackReasons.get(id);
      this._subackReasons.delete(id);
      return Promise.resolve(r);
    }
    if (!this.isOpen) return Promise.reject(new MqttClosedError());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const w = this._subacks.get(id);
        if (w) {
          this._subacks.delete(id);
          reject(new Error("Roborock's server did not answer."));
        }
      }, timeoutMs);
      timer.unref?.();
      this._subacks.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
    });
  }
}

"use strict";

const crypto = require("crypto");
const dgram = require("dgram");

const DEFAULT_PORT = 54321;
const HELLO_PACKET = Buffer.from(
  "21310020ffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  "hex",
);
const HANDSHAKE_TTL_MS = 5 * 60 * 1000;

function md5(data) {
  return crypto.createHash("md5").update(data).digest();
}

function tokenBuffer(token) {
  const text = String(token || "").trim();
  if (!/^[0-9a-fA-F]{32}$/.test(text)) throw new Error("miIO token must be 32 hex characters");
  return Buffer.from(text, "hex");
}

function keyIv(token) {
  const key = md5(token);
  return { key, iv: md5(Buffer.concat([key, token])) };
}

function encryptPayload(payload, token) {
  const { key, iv } = keyIv(token);
  const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([cipher.update(Buffer.from(payload + "\0", "utf8")), cipher.final()]);
}

function decryptPayload(data, token) {
  const { key, iv } = keyIv(token);
  const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
  const plain = Buffer.concat([decipher.update(data), decipher.final()]);
  const end = plain.indexOf(0);
  return (end >= 0 ? plain.subarray(0, end) : plain).toString("utf8");
}

function udpRoundTrip(packet, ip, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch (_) {}
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error("timeout waiting for the device")), timeoutMs);
    socket.on("error", (err) => finish(err));
    socket.on("message", (msg) => finish(null, msg));
    socket.send(packet, 0, packet.length, port, ip, (err) => {
      if (err) finish(err);
    });
  });
}

class MiioLocal {
  constructor({ ip, token, port = DEFAULT_PORT, timeoutMs = 1500 }) {
    this.ip = ip;
    this.token = tokenBuffer(token);
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.deviceId = null;
    this.timestamp = 0;
    this.lastHandshake = 0;
    this.nextId = 100;
  }

  async handshake() {
    const response = await udpRoundTrip(HELLO_PACKET, this.ip, this.port, this.timeoutMs);
    if (response.length < 32 || response.readUInt16BE(0) !== 0x2131) {
      throw new Error("invalid miIO handshake response");
    }
    this.deviceId = response.subarray(8, 12);
    this.timestamp = response.readUInt32BE(12);
    this.lastHandshake = Date.now();
  }

  async ensureHandshake() {
    if (!this.deviceId || Date.now() - this.lastHandshake > HANDSHAKE_TTL_MS) {
      await this.handshake();
    }
  }

  buildPacket(payload) {
    const data = encryptPayload(JSON.stringify(payload), this.token);
    const header = Buffer.alloc(16);
    header.writeUInt16BE(0x2131, 0);
    header.writeUInt16BE(32 + data.length, 2);
    header.writeUInt32BE(0, 4);
    this.deviceId.copy(header, 8);
    header.writeUInt32BE((this.timestamp + 1) >>> 0, 12);
    const checksum = md5(Buffer.concat([header, this.token, data]));
    return Buffer.concat([header, checksum, data]);
  }

  parsePacket(packet) {
    if (packet.length < 32 || packet.readUInt16BE(0) !== 0x2131) {
      throw new Error("invalid miIO packet");
    }
    const header = packet.subarray(0, 16);
    const checksum = packet.subarray(16, 32);
    const data = packet.subarray(32);
    const expected = md5(Buffer.concat([header, this.token, data]));
    if (!checksum.equals(expected)) {
      throw new Error("invalid token or packet checksum");
    }
    const payload = JSON.parse(decryptPayload(data, this.token));
    this.timestamp = header.readUInt32BE(12);
    return payload;
  }

  async send(method, params = []) {
    await this.ensureHandshake();
    const id = this.nextId++;
    const packet = this.buildPacket({ id, method, params });
    const response = await udpRoundTrip(packet, this.ip, this.port, this.timeoutMs);
    const parsed = this.parsePacket(response);
    if (parsed.error) {
      throw new Error(parsed.error.message || `miIO error ${parsed.error.code}`);
    }
    return parsed.result;
  }

  async getProperties(properties) {
    const params = properties.map((p) => ({
      did: p.did || `${p.siid}.${p.piid}`,
      siid: p.siid,
      piid: p.piid,
    }));
    return this.send("get_properties", params);
  }

  async setProperties(properties) {
    const params = properties.map((p) => ({
      did: p.did || `${p.siid}.${p.piid}`,
      siid: p.siid,
      piid: p.piid,
      value: p.value,
    }));
    return this.send("set_properties", params);
  }
}

module.exports = {
  MiioLocal,
  DEFAULT_PORT,
  HELLO_PACKET,
  encryptPayload,
  decryptPayload,
  tokenBuffer,
};

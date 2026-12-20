"use strict";

const { test, describe, after } = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const dgram = require("node:dgram");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  MiioLocal,
  encryptPayload,
  decryptPayload,
} = require("../miot-local.js");
const {
  extractLocalDevices,
  mergeInventory,
  loadInventory,
  saveInventory,
} = require("../inventory.js");

const TOKEN = "0123456789abcdef0123456789abcdef";
const TOKEN_BUF = Buffer.from(TOKEN, "hex");
const DEVICE_ID = Buffer.from([0x12, 0x34, 0x56, 0x78]);

const dirs = [];
const previousDataDir = process.env.DOIMUS_DATA;
after(() => {
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function freshDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaomi-"));
  dirs.push(dir);
  process.env.DOIMUS_DATA = dir;
  return dir;
}

function buildResponse(id, result, tokenBuf = TOKEN_BUF, ts = 1001) {
  const data = encryptPayload(JSON.stringify({ id, result }), tokenBuf);
  const header = Buffer.alloc(16);
  header.writeUInt16BE(0x2131, 0);
  header.writeUInt16BE(32 + data.length, 2);
  header.writeUInt32BE(0, 4);
  DEVICE_ID.copy(header, 8);
  header.writeUInt32BE(ts, 12);
  const checksum = crypto.createHash("md5").update(Buffer.concat([header, tokenBuf, data])).digest();
  return Buffer.concat([header, checksum, data]);
}

async function startFakeDevice(handler, fixedPort = 0) {
  const socket = dgram.createSocket("udp4");
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(fixedPort, "127.0.0.1", resolve);
  });
  const port = socket.address().port;
  socket.on("message", (msg, rinfo) => {
    const reply = handler(msg);
    if (reply) socket.send(reply, 0, reply.length, rinfo.port, rinfo.address);
  });
  return { socket, port };
}

function fakeDeviceHandler(calls) {
  return (msg) => {
    if (msg.length === 32 && msg.readUInt16BE(0) === 0x2131) {
      const hello = Buffer.alloc(32);
      hello.writeUInt16BE(0x2131, 0);
      hello.writeUInt16BE(32, 2);
      DEVICE_ID.copy(hello, 8);
      hello.writeUInt32BE(1000, 12);
      return hello;
    }
    let payload;
    try {
      payload = JSON.parse(decryptPayload(msg.subarray(32), TOKEN_BUF));
    } catch (_) {
      return null;
    }
    calls.push(payload);
    if (payload.method === "get_properties") {
      return buildResponse(payload.id, [{ did: "2.1", siid: 2, piid: 1, code: 0, value: true }]);
    }
    if (payload.method === "set_properties") {
      return buildResponse(payload.id, [{ did: "2.1", siid: 2, piid: 1, code: 0 }]);
    }
    return buildResponse(payload.id, []);
  };
}

function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const step = () => {
      const value = predicate();
      if (value) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out"));
      setTimeout(step, 15);
    };
    step();
  });
}

describe("miIO local protocol", () => {
  test("handshakes, reads and writes MIoT properties", async () => {
    const calls = [];
    const { socket, port } = await startFakeDevice(fakeDeviceHandler(calls));
    const client = new MiioLocal({ ip: "127.0.0.1", port, token: TOKEN, timeoutMs: 1000 });
    const props = await client.getProperties([{ did: "2.1", siid: 2, piid: 1 }]);
    assert.deepStrictEqual(props, [{ did: "2.1", siid: 2, piid: 1, code: 0, value: true }]);
    assert.strictEqual(calls[0].method, "get_properties");
    assert.deepStrictEqual(calls[0].params, [{ did: "2.1", siid: 2, piid: 1 }]);

    await client.setProperties([{ did: "2.1", siid: 2, piid: 1, value: false }]);
    assert.strictEqual(calls[1].method, "set_properties");
    assert.strictEqual(calls[1].params[0].value, false);
    socket.close();
  });

  test("rejects an invalid token or checksum", async () => {
    const calls = [];
    const { socket, port } = await startFakeDevice(fakeDeviceHandler(calls));
    const wrong = "ffffffffffffffffffffffffffffffff";
    const client = new MiioLocal({ ip: "127.0.0.1", port, token: wrong, timeoutMs: 1000 });
    await assert.rejects(
      () => client.getProperties([{ did: "2.1", siid: 2, piid: 1 }]),
      /invalid token or packet checksum|timeout/,
    );
    socket.close();
  });
});

describe("Xiaomi local inventory", () => {
  test("extracts valid local devices and merges updates", () => {
    const cloud = [
      { did: "1", name: "Lamp", model: "yeelight.light", localip: "192.168.1.10", token: TOKEN },
      { did: "2", name: "No token", model: "x", localip: "192.168.1.11", token: "" },
      { did: "3", name: "No IP", model: "x", token: TOKEN },
    ];
    const extracted = extractLocalDevices(cloud);
    assert.strictEqual(extracted.length, 1);
    assert.strictEqual(extracted[0].ip, "192.168.1.10");

    const merged = mergeInventory(
      [{ did: "1", name: "Old", model: "m", ip: "192.168.1.9", token: TOKEN }, { did: "4", name: "Kept", model: "m", ip: "192.168.1.12", token: TOKEN }],
      extracted,
    );
    assert.strictEqual(merged.length, 2);
    assert.strictEqual(merged.find((d) => d.did === "1").name, "Lamp");
    assert.ok(merged.find((d) => d.did === "4"));
  });

  test("saves and loads the inventory with 0600 permissions", () => {
    freshDataDir();
    const entries = [{ did: "1", name: "Lamp", model: "m", ip: "192.168.1.10", token: TOKEN }];
    assert.strictEqual(saveInventory(entries), true);
    assert.deepStrictEqual(loadInventory(), entries);
    const mode = fs.statSync(require("../inventory.js").inventoryPath()).mode & 0o777;
    assert.strictEqual(mode, 0o600);
  });
});

describe("Xiaomi plugin local-only path", () => {
  test("registers from saved inventory and polls/controls over local UDP", async () => {
    freshDataDir();
    const calls = [];
    const { socket } = await startFakeDevice(fakeDeviceHandler(calls), 54321);
    const inventory = require("../inventory.js");
    assert.strictEqual(
      saveInventory([{ did: "device-1", name: "Desk Lamp", model: "yeelight.light", ip: "127.0.0.1", token: TOKEN }]),
      true,
    );

    const plugin = require("../index.js");
    const api = {
      registered: [],
      updates: [],
      logs: [],
      handlers: {},
      registerDevice(device) { this.registered.push(device); },
      updateDeviceState(id, state) { this.updates.push({ id, state: { ...state } }); },
      onAction(fn) { this.handlers.action = fn; },
      onCommand(fn) { this.handlers.command = fn; },
      log(level, message) { this.logs.push({ level, message }); },
    };
    delete require.cache[require.resolve("../index.js")];
    const pluginFresh = require("../index.js");

    try {
      await pluginFresh.start({ country: "DE", pollInterval: 120 }, api);
      await waitFor(() => api.updates.some((u) => u.id === "xiaomi-device-1" && u.state.on === true));
      const device = api.registered.find((d) => d.id === "xiaomi-device-1");
      assert.ok(device);
      assert.strictEqual(device.metadata.icon, "light");

      await api.handlers.command("xiaomi-device-1", "on", false);
      const last = api.updates.filter((u) => u.id === "xiaomi-device-1").at(-1);
      assert.strictEqual(last.state.on, false);
      assert.ok(calls.some((c) => c.method === "set_properties" && c.params[0].value === false));
    } finally {
      pluginFresh.stop();
      socket.close();
    }
    assert.ok(inventory.loadInventory().length === 1);
  });
});

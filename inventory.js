"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const INVENTORY_FILE = "doimus-xiaomi-devices.json";

function inventoryPath() {
  const dir = process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
  return path.join(dir, INVENTORY_FILE);
}

function isLocalDevice(entry) {
  return Boolean(
    entry &&
      entry.did &&
      entry.ip &&
      /^[0-9a-fA-F]{32}$/.test(String(entry.token || "")),
  );
}

function extractLocalDevices(cloudDevices) {
  const out = [];
  for (const dev of Array.isArray(cloudDevices) ? cloudDevices : []) {
    const did = dev && (dev.did || dev.id);
    const ip = dev && (dev.localip || dev.ip);
    const token = dev && dev.token;
    const entry = {
      did: did ? String(did) : "",
      name: dev && (dev.name || dev.alias || ""),
      model: dev && dev.model ? String(dev.model) : "",
      ip: ip ? String(ip) : "",
      token: token ? String(token) : "",
    };
    if (isLocalDevice(entry)) out.push(entry);
  }
  return out;
}

function mergeInventory(existing, fresh) {
  const byDid = new Map();
  for (const entry of Array.isArray(existing) ? existing : []) {
    if (isLocalDevice(entry)) byDid.set(entry.did, entry);
  }
  for (const entry of Array.isArray(fresh) ? fresh : []) {
    if (isLocalDevice(entry)) byDid.set(entry.did, entry);
  }
  return [...byDid.values()];
}

function loadInventory() {
  try {
    const raw = JSON.parse(fs.readFileSync(inventoryPath(), "utf8"));
    return Array.isArray(raw && raw.devices) ? raw.devices.filter(isLocalDevice) : [];
  } catch (_) {
    return [];
  }
}

function saveInventory(devices) {
  const file = inventoryPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ devices: devices || [] }), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  INVENTORY_FILE,
  inventoryPath,
  extractLocalDevices,
  mergeInventory,
  loadInventory,
  saveInventory,
};

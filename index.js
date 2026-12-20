const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { MiioLocal } = require("./miot-local");
const {
  loadInventory,
  saveInventory,
  extractLocalDevices,
  mergeInventory,
} = require("./inventory");

let savedApi = null;
let log = null;
let pollTimer = null;
let pollInFlight = false;
let restartTimer = null;
let currentConfig = null;
let deviceCount = 0;
const registeredDeviceIds = new Set();
let localClients = new Map();

function sessionFile() {
  const dir = process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
  return path.join(dir, "doimus-xiaomi-session.json");
}

function loadSession() {
  try {
    const raw = JSON.parse(fs.readFileSync(sessionFile(), "utf8"));
    return raw && raw.serviceToken && raw.ssecurity && raw.userId ? raw : null;
  } catch (_) {
    return null;
  }
}

function saveSession(cloud) {
  if (!cloud.serviceToken || !cloud.ssecurity || !cloud.userId) return;
  try {
    const file = sessionFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        serviceToken: cloud.serviceToken,
        ssecurity: cloud.ssecurity,
        userId: cloud.userId,
        region: cloud.region,
      }),
      { mode: 0o600 },
    );
    fs.renameSync(tmp, file);
  } catch (err) {
    log("warn", `Could not cache Xiaomi session: ${err.message}`);
  }
}

function scheduleRestart() {
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    module.exports.stop();
    module.exports.start(currentConfig, savedApi).catch((e) =>
      log("error", `Xiaomi restart after sign-in failed: ${e.message}`),
    );
  }, 500);
  restartTimer.unref();
}

const REGIONS = {
  CN: "https://api.home.mi.com",
  DE: "https://de.api.home.mi.com",
};

// Thin wrapper over the platform fetch. Replaces the hand-rolled node:https
// client. Query params are still built by withParams; fetch handles the JSON
// body, timeout, redirect and status handling. The body is parsed as JSON when
// it parses, and the raw text is kept otherwise.
async function request(url, options = {}) {
  const { method = "GET", body, timeout, followRedirects, acceptStatus } = options;
  const headers = { ...(options.headers || {}) };

  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body === undefined || body === null ? undefined : body,
      redirect: followRedirects === false ? "manual" : "follow",
      signal: timeout ? AbortSignal.timeout(timeout) : undefined,
    });
  } catch (err) {
    if (err && err.name === "TimeoutError") {
      throw new Error(`timeout of ${timeout}ms exceeded`);
    }
    throw err;
  }

  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch (_) {}

  const headersObj = Object.fromEntries(res.headers);
  if (typeof res.headers.getSetCookie === "function") {
    const cookies = res.headers.getSetCookie();
    if (cookies && cookies.length) {
      headersObj["set-cookie"] = cookies.length === 1 ? cookies[0] : cookies;
    }
  }

  const result = { status: res.status, headers: headersObj, data };
  const accept = acceptStatus || ((s) => s >= 200 && s < 300);
  if (!accept(result.status)) {
    throw new Error("Request failed with status code " + result.status);
  }
  return result;
}

function withParams(url, params) {
  const query = Object.entries(params)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return url + (url.includes("?") ? "&" : "?") + query;
}

class XiaomiCloud {
  constructor(region) {
    this.region = region;
    this.baseURL = REGIONS[region] || REGIONS.DE;
    this.serviceToken = null;
    this.ssecurity = null;
    this.userId = null;
  }

  async login(username, password) {
    const signInUrl = await this._getSignInUrl();
    if (!signInUrl) throw new Error("Failed to get sign in URL");

    const loginResp = await request(
      withParams(signInUrl, {
        user: username,
        hash: crypto.createHash("md5").update(password).digest("hex"),
        _json: true,
      }),
      { headers: { "User-Agent": "MiHome/6.0.0 (Android; 14)" } },
    );

    const raw = loginResp.data;
    const json = typeof raw === "string" ? this._extractJson(raw) : raw;
    if (!json || !json.token) {
      throw new Error(`Login failed: ${JSON.stringify({ code: json && json.code, message: json && (json.message || json.description || json.msg) })}`);
    }

    this.serviceToken = json.token;
    this.ssecurity = json.ssecurity;
    this.userId = json.userId;
  }

  async _getSignInUrl() {
    const res = await request(
      withParams("https://account.xiaomi.com/pass/serviceLogin", {
        sid: "xiaomiio",
        _json: true,
      }),
      {
        headers: { "User-Agent": "MiHome/6.0.0 (Android; 14)" },
        followRedirects: false,
        acceptStatus: (s) => s < 400,
      },
    );
    const raw = typeof res.data === "string" ? res.data : JSON.stringify(res.data);
    const json = this._extractJson(raw);
    return json ? json.location || json.passEndpoint || json.endpoint : null;
  }

  _extractJson(text) {
    try {
      const idx = text.indexOf("{");
      return idx >= 0 ? JSON.parse(text.slice(idx)) : null;
    } catch {
      return null;
    }
  }

  _signRequest(uri, data) {
    const nonce = crypto.randomBytes(12).toString("base64");
    const signedNonce = crypto.createHash("sha1").update(this.ssecurity + nonce).digest("base64");
    const body = JSON.stringify(data);
    const sign = crypto.createHash("sha1").update(uri + "?" + signedNonce + "&" + body).digest("base64");

    return {
      body,
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "MiHome/6.0.0 (Android; 14)",
        "x-xiaomi-protocal-flag-cli": "PROTOCAL-HTTP2",
        Cookie: `userId=${this.userId}; serviceToken=${this.serviceToken};`,
        "MIOT-ENCRYPT-ALGORITHM": "ENCRYPT-RC4",
        Nonce: nonce,
        SignedNonce: signedNonce,
        Signature: sign,
        Ssecurity: this.ssecurity,
      },
    };
  }

  async call(uri, data) {
    const { body, headers } = this._signRequest(uri, data);
    const res = await request(this.baseURL + uri, {
      method: "POST",
      headers,
      body,
      timeout: 15000,
    });
    return res.data;
  }

  async getDeviceList() {
    const data = await this.call("/v2/home/device_list", { getVirtualModel: true, getHuamiDevices: 0 });
    if (data && data.code === 0) return data.result.list || [];
    throw new Error(`Device list error: ${JSON.stringify(data)}`);
  }

  async getDeviceState(did) {
    const data = await this.call("/v2/device/get_state", [{ did, params: [] }]);
    if (data && data.code === 0) return data.result[0];
    return null;
  }

  async setProperty(did, siid, piid, value) {
    await this.call("/v2/device/set_properties", [{ did, siid, piid, value }]);
  }
}

const MODEL_TYPE_RULES = [
  ["light", ["light", "lamp", "bulb"]],
  ["switch", ["plug", "switch", "socket"]],
  ["vacuum", ["vacuum", "robot", "roborock"]],
  ["sensor", ["sensor", "temp", "humidity"]],
  ["lock", ["lock"]],
  ["blind", ["curtain", "blind"]],
  ["air_conditioner", ["ac", "aircon"]],
  ["thermostat", ["heater"]],
  ["fan", ["purifier", "air"]],
];

function mapType(model) {
  const m = (model || "").toLowerCase();
  for (const [type, keywords] of MODEL_TYPE_RULES) {
    if (keywords.some((k) => m.includes(k))) return type;
  }
  return "switch";
}

// poll() only ever writes `on`, so that is the only capability a device can
// actually report; brightness/power/color_temp were declared but never fed.
module.exports = {
  async start(config, api) {
    savedApi = api;
    currentConfig = config;
    log = (level, msg) => api.log(level, `[Xiaomi] ${msg}`);

    // Setup-time connection test: signs in with the config the plugin holds and
    // counts the account's devices. A wrong password is reported here with the
    // vendor's own words instead of surfacing later as "no devices".
    api.onAction(async (action, params = {}) => {
      if (action === "xiaomi.status") {
        if (deviceCount > 0) return { state: "linked", deviceCount };
        return { state: "waiting" };
      }
      if (action === "xiaomi.login") {
        const username = String(params.username || "").trim();
        const password = String(params.password || "");
        if (!username || !password) {
          return { ok: false, message: "Enter your Xiaomi Mi account email and password, then tap Sign in." };
        }
        const cfg = currentConfig || {};
        const probe = new XiaomiCloud(cfg.country || "DE");
        try {
          await probe.login(username, password);
          saveSession(probe);
          const devices = await probe.getDeviceList();
          const count = Array.isArray(devices) ? devices.length : 0;
          deviceCount = count;
          scheduleRestart();
          return { ok: true, message: `Signed in — ${count} device${count === 1 ? "" : "s"} found.` };
        } catch (err) {
          return { ok: false, message: `Xiaomi sign-in failed: ${err.message || err}` };
        }
      }
      if (action !== "testConfig") return undefined;
      const testCfg = api.getConfig();
      if (!testCfg.username || !testCfg.password) {
        return { ok: false, message: "Enter your Xiaomi Mi account email and password first." };
      }
      const probe = new XiaomiCloud(testCfg.country || "DE");
      try {
        await probe.login(testCfg.username, testCfg.password);
        const devices = await probe.getDeviceList();
        const count = Array.isArray(devices) ? devices.length : 0;
        return {
          ok: true,
          message: `Signed in — ${count} device${count === 1 ? "" : "s"}`,
        };
      } catch (err) {
        return { ok: false, message: err.message || String(err) };
      }
    });

    const cloud = new XiaomiCloud(config.country || "DE");

    // Prefer the cached session (the password is never persisted); fall
    // back to any credentials still in config for existing installs.
    let cloudReady = false;
    const cached = loadSession();
    if (cached && cached.region === cloud.region) {
      cloud.serviceToken = cached.serviceToken;
      cloud.ssecurity = cached.ssecurity;
      cloud.userId = cached.userId;
      cloudReady = true;
      log("info", "Using cached Xiaomi session");
    } else if (config.username && config.password) {
      try {
        await cloud.login(config.username, config.password);
        saveSession(cloud);
        cloudReady = true;
        log("info", "Logged into Mi Cloud");
      } catch (err) {
        log("warn", `Login failed: ${err.message}`);
      }
    }

    let devices = [];
    let cloudFetched = false;
    if (cloudReady) {
      try {
        devices = await cloud.getDeviceList();
        cloudFetched = true;
        deviceCount = devices.length;
        log("info", `Found ${devices.length} Xiaomi device(s)`);
      } catch (err) {
        log("warn", `Failed to get device list: ${err.message}`);
      }
    }

    if (cloudFetched) {
      const merged = mergeInventory(loadInventory(), extractLocalDevices(devices));
      saveInventory(merged);
    }

    let localOnly = false;
    if (!cloudFetched) {
      const saved = loadInventory();
      if (!saved.length) {
        if (!cloudReady) log("error", "Not signed in — use Sign in with Xiaomi above.");
        else log("error", "Failed to get device list and no saved local devices are available.");
        return;
      }
      localOnly = true;
      devices = saved.map((entry) => ({
        did: entry.did,
        name: entry.name,
        model: entry.model,
        localip: entry.ip,
        token: entry.token,
      }));
      deviceCount = devices.length;
      log("info", `Cloud unavailable — using ${devices.length} saved local device(s)`);
    }

    const localInventory = new Map(loadInventory().map((entry) => [entry.did, entry]));

    function localClientFor(record) {
      if (!record || !record.ip || !record.token) return null;
      let client = localClients.get(record.did);
      if (!client) {
        try {
          client = new MiioLocal({ ip: record.ip, token: record.token });
        } catch (err) {
          log("debug", `Local transport unavailable for ${record.did}: ${err.message}`);
          return null;
        }
        localClients.set(record.did, client);
      }
      return client;
    }

    async function pollLocal(record) {
      const client = localClientFor(record);
      if (!client) return null;
      const result = await client.getProperties([{ did: "2.1", siid: 2, piid: 1 }]);
      const entry = Array.isArray(result) ? result[0] : result;
      if (!entry || entry.value === undefined) return null;
      return { on: entry.value === true || entry.value === 1 };
    }

    const TYPE_ICONS = {
      light: "light",
      switch: "switch",
      fan: "fan",
      blind: "blind",
      lock: "lock",
      thermostat: "thermostat",
      air_conditioner: "thermostat",
      sensor: "sensor",
      vacuum: "switch",
    };

    for (const dev of devices) {
      const did = dev.did || dev.id;
      if (!did) continue;
      const deviceId = `xiaomi-${did}`;
      if (registeredDeviceIds.has(deviceId)) continue;

      const model = dev.model || "";
      const type = mapType(model);
      const name = dev.name || dev.alias || `Xiaomi ${did.slice(-6)}`;

      api.registerDevice({
        id: deviceId,
        name,
        type,
        capabilities: ["on"],
        state: { on: false },
        metadata: { icon: TYPE_ICONS[type] || "switch" },
      });
      registeredDeviceIds.add(deviceId);
      log("info", `Registered ${type}: ${name} (${model})`);
    }

    async function poll() {
      if (pollInFlight) return; // skip if the previous poll is still running
      pollInFlight = true;
      try {
        for (const dev of devices) {
          const did = dev.did || dev.id;
          if (!did) continue;
          const deviceId = `xiaomi-${did}`;
          const localRecord = localInventory.get(did);
          if (localRecord) {
            try {
              const localState = await pollLocal(localRecord);
              if (localState && Object.keys(localState).length > 0) {
                api.updateDeviceState(deviceId, localState);
                continue;
              }
            } catch (err) {
              log("debug", `Local poll failed for ${deviceId}: ${err.message}`);
              localClients.delete(did);
            }
          }
          if (localOnly || !cloudReady) continue;
          try {
            const state = await cloud.getDeviceState(did);
            if (!state) continue;

            const update = {};
            if (Array.isArray(state?.properties)) {
              for (const prop of state.properties) {
                if (prop.siid === 2 && prop.piid === 1) {
                  update.on = prop.value === true || prop.value === 1;
                }
              }
            }
            if (Object.keys(update).length > 0) {
              api.updateDeviceState(deviceId, update);
            }
          } catch (err) {
            log("debug", `Poll error for ${deviceId}: ${err.message}`);
          }
        }
      } finally {
        pollInFlight = false;
      }
    }

    await poll();

    const interval = (config.pollInterval || 120) * 1000;
    pollTimer = setInterval(poll, interval);
    pollTimer.unref();

    api.onCommand(async (deviceId, key, value) => {
      const did = deviceId.replace("xiaomi-", "");
      if (key !== "on") return;
      const localRecord = localInventory.get(did);
      if (localRecord) {
        try {
          const client = localClientFor(localRecord);
          if (client) {
            await client.setProperties([{ did: "2.1", siid: 2, piid: 1, value: value ? true : false }]);
            api.updateDeviceState(deviceId, { [key]: value });
            return;
          }
        } catch (err) {
          log("debug", `Local command failed for ${deviceId}: ${err.message}`);
          localClients.delete(did);
        }
      }
      if (localOnly || !cloudReady) {
        log("error", `Command error for ${deviceId}: device is not reachable locally and cloud is unavailable`);
        return;
      }
      try {
        await cloud.setProperty(did, 2, 1, value ? true : false);
        api.updateDeviceState(deviceId, { [key]: value });
      } catch (err) {
        log("error", `Command error for ${deviceId}: ${err.message}`);
      }
    });

    log("info", `Xiaomi plugin started with ${registeredDeviceIds.size} device(s)`);
  },

  stop() {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    deviceCount = 0;
    localClients.clear();
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    pollInFlight = false;
    registeredDeviceIds.clear();
  },

  setConfig(cfg) {
    this.stop();
    this.start(cfg, savedApi);
  },
};

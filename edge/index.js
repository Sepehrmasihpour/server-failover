/*
 * Poll the main host, isolate it after repeated failures, and bring up the VPS.
 * Persist each transition so retries can resume; on recovery, drain the VPS,
 * restore main, switch DNS back, and eventually delete the backup server.
 */

// Accept either a Node process environment or an edge-provided environment.
const settings = typeof env === "undefined" ? process.env : env;
const config = {
  apiKey: settings.MONITOR_API_KEY,
  arvanKey: settings.ARVAN_API_KEY,
  serverIp: settings.SERVER_IP,
  backupIp: settings.BACKUP_SERVER_IP,
  records: JSON.parse(settings.DNS_RECORDS),
  baleKey: settings.BALE_KEY,
  baleChatId: settings.BALE_CHAT_ID || settings.BALE_USERNAME,
};
const servers = "/ecc/v1/regions/" + encodeURIComponent(settings.ARVAN_REGION) + "/servers";
const origins = {main: settings.MAIN_URL, vps: settings.VPS_URL};

// Bound external requests and reject redirects so credentials are not forwarded.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok)
    throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  return response;
}

async function arvan(endpoint, options = {}) {
  // Authenticate all provider operations with the configured Arvan API key.
  const response = await request(`https://napi.arvancloud.ir${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Apikey ${config.arvanKey}`,
      Accept: "application/json",
      ...options.headers,
    },
  });
  if (response.status === 204) return {};
  const body = await response.text();
  return body ? JSON.parse(body) : {};
}

async function baleMessage(message) {
  // Bale expects the destination in chat_id, even when configured as a username.
  if (!config.baleKey || !config.baleChatId)
    throw new Error("Bale configuration is missing");
  const response = await request(
    `https://tapi.bale.ai/bot${config.baleKey}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: config.baleChatId, text: message }),
    }
  );
  if (!(await response.json()).ok) throw new Error("Bale rejected the message");
}


async function dns(target) {
  // Read each existing A record, change its IP, and verify the provider response.
  for (const [hostname, record] of Object.entries(config.records)) {
    const recordPath = `/cdn/4.0/domains/${encodeURIComponent(
      settings.DNS_ZONE
    )}/dns-records/${encodeURIComponent(record.id)}`;
    const current = (await arvan(recordPath)).data;
    if (
      !current ||
      current.type !== "A" ||
      !Array.isArray(current.value) ||
      current.value.length !== 1
    ) {
      throw new Error(`Unexpected A record response for ${record.id}`);
    }
    // Preserve supported existing settings rather than replacing the entire record.
    const body = {};
    for (const field of [
      "type",
      "name",
      "ttl",
      "cloud",
      "upstream_https",
      "ip_filter_mode",
      "ip_filter_count",
      "host_header",
      "geo_routing",
    ]) {
      if (current[field] !== undefined) body[field] = current[field];
    }
    body.value = current.value.map((value) => ({
      ...value,
      ip: target === "main" ? config.serverIp : config.backupIp,
    }));
    await arvan(recordPath, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const verified = (await arvan(recordPath)).data;
    if (verified.value[0].ip !== body.value[0].ip) throw Error("DNS verification failed");
    console.log(`Updated DNS record ${hostname}`);
  }
}


async function notify(message) {
  // Notifications are best-effort and do not roll back a completed transition.
  console.log(message);
  try {
    await baleMessage(message + " " + new Date().toLocaleString("fa-IR", {timeZone:"Asia/Tehran"}));
  } catch {
    console.error("Bale delivery failed");
  }
}

async function worker(role, path, method = "GET") {
  // Authenticate worker requests and ensure read responses identify the right host.
  const response = await request(origins[role] + path, {
    method, headers: {"X-API-Key": config.apiKey}, cache: "no-store"
  });
  const data = await response.json();
  if (method === "GET" && data.role !== role) throw Error("Wrong worker role");
  return data;
}

async function active(role, token) {
  // Activate a waiting host once, then poll until the requested token is healthy.
  const status = await worker(role, "/status");
  if (status.phase === "waiting") {
    await worker(role, "/control/activate?target=" + role + "&token=" + token, "POST");
    return false;
  }
  if (status.phase === "activate") return false;
  if (status.phase !== "active" || status.token !== token) throw Error("Unexpected worker state");
  const result = await worker(role, role === "main" ? "/health" : "/ready");
  return result.status === "ok" && result.token === token;
}

async function tick(state, save) {
  // Persist a new phase before announcing it so a restart can resume there.
  const move = async (phase, fields = {}) => {
    Object.assign(state, fields, {phase});
    await save(state);
    await notify("Failover phase: " + phase);
  };
  switch (state.phase) {
    case "main":
      // Count consecutive failed main checks; successful checks reset the counter.
      try {
        if (!await active("main", state.mainToken)) return;
        state.failures = 0;
      } catch {
        if (++state.failures >= 3) return move("fence");
        await save(state);
        return notify("Main check failed: " + state.failures);
      }
      return save(state);
    case "fence": {
      // Require the external isolation service to confirm main can no longer write.
      const response = await request(settings.FENCE_URL, {
        method: "POST", headers: {Authorization: "Bearer " + settings.FENCE_KEY}
      });
      if ((await response.json()).isolated !== true) throw Error("Main still writable");
      return move("create", {token: crypto.randomUUID().replaceAll("-", "")});
    }
    case "create": {
      // Reconcile by unique name before creating, including after an ambiguous POST.
      const name = "failover-" + state.token;
      const list = (await arvan(servers)).data;
      if (!Array.isArray(list)) throw Error("Invalid server list");
      let server = list.find(item => item.name === name);
      if (!server && !state.requested) {
        // Record the request first to avoid blindly creating duplicates on retry.
        await move("create", {requested: true});
        server = (await arvan(servers, {
          method: "POST", headers: {"Content-Type":"application/json"},
          body: JSON.stringify({...JSON.parse(settings.SERVER_CREATE_JSON), name})
        })).data;
      }
      if (!server?.id) throw Error("Creation pending; reconcile by name");
      return move("boot", {id: server.id});
    }
    case "boot":
      // Route traffic only once the VPS has activated and passed readiness checks.
      if (await active("vps", state.token)) {
        await dns("vps");
        await move("vps");
      }
      return;
    case "vps":
      // Wait for both an announcement via the VPS and a waiting main worker.
      if (!await active("vps", state.token)) return;
      try {
        if (!(await worker("vps", "/back-to-health")).recovered) return;
      } catch { return; }
      if ((await worker("main", "/status")).phase === "waiting") return move("drain");
      return;
    case "drain": {
      // Stop VPS applications and publish their final backup before failback.
      const status = await worker("vps", "/status");
      if (status.phase === "active")
        return worker("vps", "/control/drain?target=vps&token=" + state.token, "POST");
      if (status.phase === "drained" && status.batch)
        return move("restore", {mainToken: status.batch});
      if (status.phase !== "drain") throw Error("Drain interrupted");
      return;
    }
    case "restore":
      // Restore main using that final batch, then point DNS back to it.
      if (await active("main", state.mainToken)) {
        await dns("main");
        await move("cleanup", {after: Date.now() + Number(settings.DNS_GRACE_SECONDS) * 1000});
      }
      return;
    case "cleanup": {
      // Wait for DNS propagation and verify both main health and VPS identity.
      if (Date.now() < state.after || !await active("main", state.mainToken)) return;
      const path = servers + "/" + encodeURIComponent(state.id);
      const server = (await arvan(path)).data;
      if (server.name !== "failover-" + state.token) throw Error("Server identity mismatch");
      await arvan(path, {method:"DELETE"});
      return move("main", {failures:0, requested:false, id:null});
    }
    default: throw Error("Unknown phase");
  }
}

async function main() {
  // Validate settings and choose durable edge storage or a local state file.
  for (const url of [...Object.values(origins), settings.FENCE_URL])
    if (new URL(url).protocol !== "https:") throw Error("HTTPS required");
  if (!config.apiKey || !config.arvanKey || !settings.FENCE_KEY ||
      !config.serverIp || !config.backupIp || !settings.DNS_ZONE ||
      !Object.keys(config.records).length || Object.values(config.records).some(record => !record.id) ||
      !(Number(settings.DNS_GRACE_SECONDS) >= 0) ||
      !(Number(settings.CHECK_INTERVAL_SECONDS) >= 1)) throw Error("Invalid configuration");
  const fs = settings.STATE ? null : await import("node:fs/promises");
  const file = "edge-state.json";
  async function save(state) {
    // Use a temporary file and rename for local state updates.
    const body = JSON.stringify(state);
    if (!fs) return settings.STATE.put(file, body);
    await fs.writeFile(file + ".tmp", body);
    await fs.rename(file + ".tmp", file);
  }
  while (true) {
    // Reload saved state every cycle; report errors and retry on the next cycle.
    try {
      const raw = fs ? await fs.readFile(file, "utf8") : await settings.STATE.get(file);
      if (!raw) throw Error("Initialize controller state first");
      await tick(JSON.parse(raw), save);
    } catch (error) {
      await notify("Controller retry: " + (error.message.startsWith("HTTP ") ? error.message : error.name));
    }
    await sleep(Number(settings.CHECK_INTERVAL_SECONDS) * 1000);
  }
}

// Start the controller and avoid logging credentials from startup exceptions.
main().catch(() => console.error("Controller stopped: check settings"));

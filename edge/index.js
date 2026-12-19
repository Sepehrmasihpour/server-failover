const config = {
  apiKey: process.env.MONITOR_API_KEY,
  arvanKey: process.env.ARVAN_API_KEY,
  monitorUrl: new URL(
    process.env.MONITOR_URL || "https://monitor.sepehrtech.org/health"
  ),
  backupIp: process.env.BACKUP_SERVER_IP,
  serverIp: process.env.SERVER_IP,
  region: process.env.ARVAN_REGION,
  serverId: process.env.SERVER_ID,
  baleKey: process.env.BALE_KEY,
  baleChatId: process.env.BALE_CHAT_ID,
  records: {
    "sepehrtech.org": { id: "", region: Number },
    "www.sepehrtech.org": { id: "", region: Number },
    "designs.sepehrtech.org": { id: "", region: Number },
    "ssh.sepehrtech.org": { id: "", region: Number },
  },
  intervalMs: Number(process.env.CHECK_INTERVAL_SECONDS || 60) * 1000,
};
if (
  config.monitorUrl.protocol !== "https:" ||
  !config.apiKey ||
  !config.arvanKey ||
  !config.region ||
  !config.serverId ||
  !config.serverIp ||
  !config.backupIp ||
  !config.baleKey ||
  !config.baleChatId ||
  !Object.keys(config.records).length ||
  !Number.isFinite(config.intervalMs) ||
  config.intervalMs < 1000
)
  throw new Error("Invalid monitor URL, DNS records, or check interval");
for (const [hostname, record] of Object.entries(config.records))
  if (!record.id) throw new Error(`DNS record ID is missing for ${hostname}`);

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
  const response = await request(
    `https://tapi.bale.ai/bot${config.baleKey}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: config.baleChatId, text: message }),
    }
  );
  const result = await response.json();
  if (!result.ok) throw new Error("Bale rejected the message");
}

async function failover(state) {
  if (state === "serverDown") {
    const serverPath = `/ecc/v1/regions/${encodeURIComponent(
      config.region
    )}/servers/${encodeURIComponent(config.serverId)}`;
    let server = (await arvan(serverPath)).data;
    if (!server || typeof server.status !== "string")
      throw new Error("Unexpected server status response");
    if (server.status.toUpperCase() !== "ACTIVE") {
      await arvan(`${serverPath}/power-on`, { method: "POST" });
      for (let attempt = 0; attempt < 30; attempt++) {
        await sleep(10000);
        server = (await arvan(serverPath)).data;
        if (server && String(server.status).toUpperCase() === "ACTIVE") break;
      }
    }
    if (!server || String(server.status).toUpperCase() !== "ACTIVE")
      throw new Error("Backup server did not become active");
  }
  for (const [hostname, record] of Object.entries(config.records)) {
    const recordPath = `/cdn/4.0/domains/${encodeURIComponent(
      "sepehrtech.org"
    )}/dns-records/${encodeURIComponent(record.id)}`;
    const current = (await arvan(recordPath)).data;
    if (
      !current ||
      current.type !== "A" ||
      !Array.isArray(current.value) ||
      !current.value.length
    )
      throw new Error(`Unexpected A record response for ${record.id}`);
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
      ip: state === "serverUp" ? config.serverIp : config.backupIp,
    }));
    await arvan(recordPath, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    console.log(`Updated DNS record ${hostname}`);
  }
}
async function main() {
  let state = "serverUp";
  let pending = null;
  let failures = 0;
  let successes = 0;
  while (true) {
    if (pending !== null) {
      try {
        await failover(pending);
        state = pending;
        pending = null;
        failures = 0;
        successes = 0;
        console.log(`DNS transition completed: ${state}`);
        const time = new Intl.DateTimeFormat("fa-IR-u-ca-persian", {
          timeZone: "Asia/Tehran",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        }).format(new Date());
        const message =
          state === "serverDown"
            ? `سرور اصلی از دسترس خارج شد و DNS به سرور پشتیبان تغییر یافت.\nزمان تهران: ${time}`
            : `سرور اصلی دوباره در دسترس است و DNS به سرور اصلی بازگشت.\nزمان تهران: ${time}`;
        try {
          await baleMessage(message);
        } catch {
          console.error("Failed to send Bale notification");
        }
      } catch (error) {
        console.error(`DNS transition failed; will retry: ${error.message}`);
      }
    } else if (state === "serverUp") {
      if (failures < 3) {
        try {
          await request(config.monitorUrl, {
            headers: { "X-API-Key": config.apiKey },
          });
          failures = 0;
          console.log("Main server is healthy");
        } catch (error) {
          failures++;
          console.error(
            `Health check failed (${failures}/3): ${error.message}`
          );
        }
      }
      if (failures >= 3) {
        pending = "serverDown";
      }
    } else {
      if (successes < 3) {
        try {
          await request(config.monitorUrl, {
            headers: { "X-API-Key": config.apiKey },
          });
          successes++;
          console.log(`Health check succeeded (${successes}/3)`);
        } catch (error) {
          successes = 0;
          console.error(`Health check failed : ${error.message}`);
        }
      }
      if (successes >= 3) {
        pending = "serverUp";
      }
    }
    if (pending !== null && (failures === 3 || successes === 3)) {
      failures = 0;
      successes = 0;
      continue;
    }
    await sleep(config.intervalMs);
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

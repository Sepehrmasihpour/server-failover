const fs = require('node:fs/promises');
const path = require('node:path');
function required(name) {
  if (!process.env[name]) throw new Error(`Missing ${name}`);
  return process.env[name];
}
const config = {
  apiKey: required('MONITOR_API_KEY'), arvanKey: required('ARVAN_API_KEY'),
  monitorUrl: new URL(process.env.MONITOR_URL || 'https://monitor.sepehrtech.org/health'),
  backupIp: required('BACKUP_SERVER_IP'), region: required('ARVAN_REGION'),
  serverId: required('ARVAN_SERVER_ID'), records: JSON.parse(required('DNS_RECORDS_JSON')),
  intervalMs: Number(process.env.CHECK_INTERVAL_SECONDS || 60) * 1000,
  stateFile: path.resolve(process.env.STATE_FILE || './edge-state.json'),
};
if (config.monitorUrl.protocol !== 'https:' || !Array.isArray(config.records) || !config.records.length || !Number.isFinite(config.intervalMs) || config.intervalMs < 1000) throw new Error('Invalid monitor URL, DNS records, or check interval');
for (const record of config.records) if (!record.domain || !record.id) throw new Error('Each DNS record needs a domain and id');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function request(url, options = {}) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  return response;
}
async function arvan(endpoint, options = {}) {
  const response = await request(`https://napi.arvancloud.ir${endpoint}`, {
    ...options, headers: { Authorization: `Apikey ${config.arvanKey}`, Accept: 'application/json', ...options.headers },
  });
  if (response.status === 204) return {};
  const body = await response.text();
  return body ? JSON.parse(body) : {};
}
async function saveState(state) {
  const temporary = `${config.stateFile}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
  await fs.rename(temporary, config.stateFile);
}
async function loadState() {
  try {
    const state = JSON.parse(await fs.readFile(config.stateFile, 'utf8'));
    if (typeof state.failedOver !== 'boolean') throw new Error('Invalid state file');
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return { failedOver: false };
    throw error;
  }
}
async function failover() {
  const serverPath = `/ecc/v1/regions/${encodeURIComponent(config.region)}/servers/${encodeURIComponent(config.serverId)}`;
  let server = (await arvan(serverPath)).data;
  if (!server || typeof server.status !== 'string') throw new Error('Unexpected server status response');
  if (server.status.toUpperCase() !== 'ACTIVE') {
    await arvan(`${serverPath}/power-on`, { method: 'POST' });
    for (let attempt = 0; attempt < 30; attempt++) {
      await sleep(10000);
      server = (await arvan(serverPath)).data;
      if (server && String(server.status).toUpperCase() === 'ACTIVE') break;
    }
  }
  if (!server || String(server.status).toUpperCase() !== 'ACTIVE') throw new Error('Backup server did not become active');
  for (const record of config.records) {
    const recordPath = `/cdn/4.0/domains/${encodeURIComponent(record.domain)}/dns-records/${encodeURIComponent(record.id)}`;
    const current = (await arvan(recordPath)).data;
    if (!current || current.type !== 'A' || !Array.isArray(current.value) || !current.value.length) throw new Error(`Unexpected A record response for ${record.id}`);
    const body = {};
    for (const field of ['type', 'name', 'ttl', 'cloud', 'upstream_https', 'ip_filter_mode', 'ip_filter_count', 'host_header', 'geo_routing']) {
      if (current[field] !== undefined) body[field] = current[field];
    }
    body.value = current.value.map((value) => ({ ...value, ip: config.backupIp }));
    await arvan(recordPath, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    console.log(`Updated DNS record ${record.id}`);
  }
}
async function main() {
  const state = await loadState();
  let failures = 0;
  if (state.failedOver) {
    console.log('Failover already completed; reset the state file manually after restoring DNS.');
    return;
  }
  while (true) {
    if (failures < 3) {
      try {
        await request(config.monitorUrl, { headers: { 'X-API-Key': config.apiKey } });
        failures = 0;
        console.log('Main server is healthy');
      } catch (error) {
        failures++;
        console.error(`Health check failed (${failures}/3): ${error.message}`);
      }
    }
    if (failures >= 3) {
      try {
        await failover();
        state.failedOver = true;
        await saveState(state);
        console.log('Failover completed');
        return;
      } catch (error) {
        console.error(`Failover failed; will retry: ${error.message}`);
      }
    }
    await sleep(config.intervalMs);
  }
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });

# Server failover monitor

The worker checks an HTTP endpoint on the main service. The independent edge controller polls the worker; after three consecutive failures it powers on the ArvanCloud backup and changes the configured A records. It stops after failover. There is no automatic failback.

## Ubuntu worker

Install Docker with Compose, copy `.env.example` to `.env`, and set `MONITOR_API_KEY` to a long random ASCII secret (for example, generate one with `openssl rand -hex 32`). Set `MAIN_CHECK_URL` to a real endpoint that returns 2xx only when the main service is healthy. The example reaches a service on the Docker host; that service must listen on an address reachable from the Docker bridge, not only `127.0.0.1`. Do not point it at this monitor itself. Keep `.env` private.

Run `docker compose up -d --build`. The API listens on host `127.0.0.1:3100`. Configure your HTTPS reverse proxy for `monitor.sepehrtech.org` to forward to `http://127.0.0.1:3100`, and provision a valid TLS certificate. Do not expose port 3100 directly to the internet. The proxy should restrict access to the edge controller's IP when possible and avoid logging the API key. Test through HTTPS with `curl -H 'X-API-Key: YOUR_KEY' https://monitor.sepehrtech.org/health`. Responses are 200 for healthy, 503 for unhealthy, and 401 for an invalid key.

## Edge controller

Run the controller on a separate, reliable machine with Node.js 20.6 or newer. Copy `.env.example` to a private `.env` there, use the same `MONITOR_API_KEY`, and fill in the ArvanCloud credentials, backup server and DNS record IDs. `DNS_RECORDS_JSON` is a JSON array of `{ "domain": "zone-name", "id": "record-id" }` objects; include every A record to update. Use the DNS zone name as `domain`, not necessarily the individual hostname. Restrict the provider key's permissions to the needed server and DNS operations. Start with `node --env-file=.env edge/index.js` and use a process supervisor for continuous operation.

The integration assumes ArvanCloud accepts `Apikey` authentication, returns `data.status` as `ACTIVE` for a running server, and exposes A-record values as objects with an `ip` field. Confirm these details and the PUT payload against current ArvanCloud documentation before enabling production failover. Test with nonproduction resources first. A partial DNS update can occur if a later record fails; the controller retries all records. The controller saves completion in `edge-state.json` in its working directory. Keep this file persistent and run only one controller instance. After manually restoring the main server and DNS, remove the state file to rearm monitoring. API credentials must never be committed.

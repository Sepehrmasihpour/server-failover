# Server failover monitor

The worker checks an HTTP endpoint on the main service. The independent edge controller polls the worker; after three consecutive failures it powers on the ArvanCloud backup and changes the configured A records. After three consecutive successful checks it changes the records back to the main server.

## Ubuntu worker

Install Docker with Compose, copy `.env.example` to `.env`, and set `MONITOR_API_KEY` to a long random ASCII secret (for example, generate one with `openssl rand -hex 32`). Set `MAIN_CHECK_URL` to a real endpoint that returns 2xx only when the main service is healthy. The example reaches a service on the Docker host; that service must listen on an address reachable from the Docker bridge, not only `127.0.0.1`. Do not point it at this monitor itself. Keep `.env` private.

Run `docker compose up -d --build`. The API listens on host `127.0.0.1:3100`. Configure your HTTPS reverse proxy for `monitor.sepehrtech.org` to forward to `http://127.0.0.1:3100`, and provision a valid TLS certificate. Do not expose port 3100 directly to the internet. The proxy should restrict access to the edge controller's IP when possible and avoid logging the API key. Test through HTTPS with `curl -H 'X-API-Key: YOUR_KEY' https://monitor.sepehrtech.org/health`. Responses are 200 for healthy, 503 for unhealthy, and 401 for an invalid key.

## Edge controller

Run the controller on a separate, reliable machine with Node.js 20.6 or newer. Copy `edge/,env.example` to a private `edge/.env`, use the same `MONITOR_API_KEY` as the worker, and fill in the ArvanCloud credentials, server IPs, Bale bot token (`BALE_KEY`), and destination chat ID (`BALE_CHAT_ID`). Set each hardcoded record ID in `edge/index.js`; the records belong to the `sepehrtech.org` zone. Restrict the provider key's permissions to the needed server and DNS operations. From the project root, start with `node --env-file=edge/.env edge/index.js` and use a process supervisor for continuous operation. Keep `monitor.sepehrtech.org` pointed at the main server so recovery checks do not accidentally check the backup.

After a completed failover or failback, the controller sends a Bale notification with the transition and its Tehran time in the Persian calendar. A notification failure is logged and does not undo or repeat the DNS transition.

The integration assumes ArvanCloud accepts `Apikey` authentication, returns `data.status` as `ACTIVE` for a running server, and exposes A-record values as objects with an `ip` field. Confirm these details and the PUT payload against current ArvanCloud documentation before enabling production failover. Test with nonproduction resources first. A partial DNS update can occur if a later record fails; the controller retries all records. State is kept in memory, so every restart assumes DNS points to the main server; check DNS before restarting after a failover. Run only one controller instance. API credentials must never be committed.

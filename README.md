<!-- Deployment guide: explains worker setup, edge orchestration, and recovery. -->
# Server failover

This is a staging implementation. Use disposable databases and a test zone first. Starting the worker **stops every configured Compose stack** and waits for edge authorization. Do not start it on a production host before setting up the controller.

## Prepare both hosts

1. Install Docker with Compose. Copy .env.example to .env on both machines. Use ROLE=main on the original and ROLE=vps in the image. Generate a shared random MONITOR_API_KEY (at least 32 ASCII characters). Keep both files private.
2. Use identical PROJECTS_JSON on both machines. Each entry describes an existing Git checkout and Compose project under /srv/projects, its database, private backup bucket and HTTP health check reachable from the worker. Keep the same absolute paths, Compose project names and environment files. Refresh the image after inventory changes. Configuration and secrets are provisioned separately; only the controller's event database is in its backup.
3. SQLite needs a writable bind-mounted database directory. PostgreSQL uses pg_dump and pg_restore inside the named Compose service, not a copy of the volume. Provide a working pg_isready healthcheck, an existing dedicated database, local authentication and a role able to dump and recreate its objects. Prepare roles and extensions separately. Restoring uses --clean and may leave unrelated objects. Use one stack per entry.
4. Set restart: "no" on all managed services and recreate them before imaging. Only the worker and independent HTTPS proxy should auto-start. Mount read-only deploy keys and known_hosts under deploy-ssh; check that root in the worker trusts and can pull each checkout. The Docker socket gives host administrator privileges. Restrict write access to repositories and the control API.
5. Pre-create private buckets. Configure Arvan S3 endpoint, signing region and object keys. Set BALE_KEY and BALE_CHAT_ID on both workers and edge. BALE_USERNAME is passed as chat_id if no ID is given; test that destination, especially for private chats. No bot token is included.
6. Proxy two independent HTTPS origins to each host's 127.0.0.1:3100. Do not switch these names with application DNS. Disable caching and restrict access to edge, allowing the main host to POST /back-to-health on the VPS. All endpoints require X-API-Key. Start with `docker compose up -d --build`. GET /status should show waiting.

## Independent controller

Copy edge/,env.example to edge/.env. Use distinct fixed MAIN_URL and VPS_URL without trailing slashes. Configure real DNS record IDs, region, API key and SERVER_CREATE_JSON for your image, network, flavor and reserved backup IP. The create payload must arrange the configured IP and working VPS TLS origin. The controller supplies a unique server name. Verify Arvan's server list/create/delete formats, snapshot fields, A-record PUT schema and IP assignment in staging; these contracts are unconfirmed.

Supply an independent FENCE_URL accepting a bearer-authenticated POST. This infrastructure-specific hook must prevent the old main from writing to applications or backup storage, even during a partition, and return {"isolated":true} only after confirmation. It must allow a later restart into waiting mode with management connectivity. Without this hook promotion stops. Three missed probes alone cannot prove a server is off.

Run exactly one supervised Node 22 process from the repository root. **Only for initial setup** with authoritative data on main and DNS pointing there, create edge-state.json containing:
```json
{"phase":"main","failures":0,"mainToken":"local"}
```
Run `node --env-file=edge/.env edge/index.js`. Preserve state across restarts. An edge runtime instead needs a global env with STATE providing durable strongly consistent get/put of strings, the same initial edge-state.json key, and a singleton long-running loop. Arvan Edge support for these requirements is unverified.

## Handoff and checks

- Edge activates the waiting main. Git pulls are fast-forward only. An ordinary restart with the same activation marker keeps local writes. GET /health and /ready probe all project URLs. After the first successful probe, backups start and repeat at BACKUP_INTERVAL_SECONDS. Verify latest.json in CONTROL_BUCKET and download and restore a test set before enabling failover.
- Each complete set references per-project objects and SHA-256 checksums. A failed upload leaves the previous manifest in place. Snapshots are sequential, not transactionally synchronized across projects. Size temporary space for the whole set. Configure retention without removing objects referenced by the current manifest. Writes after the last published set can be lost during an outage.
- After three failed checks, edge isolates main and requests a VPS. It waits for restore, Compose build/start and /ready before switching DNS. An ambiguous create is reconciled by server name; investigate before manually resetting requested. Server discovery assumes the new instance appears on the returned list page.
- A rebooted main in waiting mode reports to the VPS. Edge checks GET /back-to-health and main /status, drains VPS apps, publishes a final set and activates main with that exact ID. Expect downtime during this transfer. After main passes health, edge switches DNS, waits DNS_GRACE_SECONDS and checks main and VPS identity before requesting deletion. Set grace above your DNS TTL.
- Failed startup or interrupted drain requires investigation. Preserve both disks and controller state. Inspect worker logs, current DNS, latest.json and actual server identity before retrying. Never reset state to local during recovery. Rehearse missing objects, failed builds, partial DNS updates and a controller restart in staging.

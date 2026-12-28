"""Run the authenticated worker, coordinate activation, and schedule backups.

Each host starts with its managed applications stopped. The edge controller
activates it, and a background thread backs up healthy active applications.
"""

import hmac
import json
import logging
import os
import re
import sqlite3
import subprocess
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException

from storage import Storage, backup, compose, restore

# Keep runtime coordination in memory; the activation marker survives restarts.
env = os.environ
log = logging.getLogger("uvicorn.error")
state = {"phase": "waiting", "reported": 0, "batch": None}
lock = threading.Lock()
marker = Path("/state/activation")


def alert(message):
    """Log an event and try to deliver it to the configured Bale recipient."""
    log.info("%s: %s", role, message)
    recipient = env.get("BALE_CHAT_ID") or env.get("BALE_USERNAME")
    if not recipient or not env.get("BALE_KEY"):
        return
    # Notification failure must not interrupt the failover operation.
    try:
        response = httpx.post(f"https://tapi.bale.ai/bot{env['BALE_KEY']}/sendMessage",
                              json={"chat_id": recipient, "text": f"{role}: {message}"}, timeout=8)
        if not response.json()["ok"]:
            raise ValueError()
    except Exception:
        log.error("Bale notification failed")


def inventory():
    """Validate configured projects and include the worker's own SQLite database."""
    projects = [{"name": "controller", "type": "sqlite", "path": "/state/history.db",
                 "bucket": env["CONTROL_BUCKET"]}]
    # Names identify manifest entries and must be safe as temporary filenames.
    for project in json.loads(env["PROJECTS_JSON"]):
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", project["name"]) or any(
                old["name"] == project["name"] for old in projects):
            raise ValueError("Invalid or duplicate project")
        if not project["health"].startswith(("http://", "https://")):
            raise ValueError("Missing project health URL")
        if not Path(project["dir"]).is_absolute() or not project["bucket"]:
            raise ValueError("Expected absolute project directory and bucket")
        if project["type"] == "postgres":
            if not all(project[key] for key in ("database", "service", "user")):
                raise ValueError("Missing PostgreSQL details")
        elif project["type"] != "sqlite" or not Path(project["path"]).is_absolute():
            raise ValueError("Expected PostgreSQL or absolute SQLite path")
        projects.append(project)
    return projects


def record(event):
    """Persist a small event history in the controller database."""
    with sqlite3.connect(projects[0]["path"]) as db:
        db.execute("CREATE TABLE IF NOT EXISTS events (at TEXT, role TEXT, event TEXT)")
        db.execute("INSERT INTO events VALUES (datetime('now'), ?, ?)", (role, event))


def snapshot():
    """Record and publish one complete set of database backups."""
    record("backup started")
    batch = backup(store, projects, role)
    record("published " + batch)
    return batch


def stop_apps():
    """Stop managed Compose projects while leaving this worker running."""
    for project in projects[1:]:
        compose(project, "stop")


def perform(action, token):
    """Drain the VPS or activate a host in a background thread."""
    try:
        alert(action + " started")
        stop_apps()
        if action == "drain":
            # Restart only PostgreSQL services so their data can be dumped.
            for project in projects[1:]:
                if project["type"] == "postgres":
                    compose(project, "up", "-d", "--wait", "--no-deps", project["service"])
            state["batch"] = snapshot()
            stop_apps()
            state["phase"] = "drained"
        else:
            # Update each checkout without creating merge commits or prompting.
            for project in projects[1:]:
                subprocess.run(["git", "pull", "--ff-only"], cwd=project["dir"],
                               check=True, timeout=300, env={"PATH": env["PATH"], "HOME": "/root",
                                                            "GIT_TERMINAL_PROMPT": "0"})
            # A repeated activation token preserves local changes after a restart.
            previous = marker.read_text() if marker.exists() else ""
            if token != "local" and previous != token:
                restore(store, projects, token if role == "main" else None)
            # Rename the marker after writing to avoid a partially written token.
            marker.with_suffix(".tmp").write_text(token)
            marker.with_suffix(".tmp").replace(marker)
            for project in projects[1:]:
                compose(project, "up", "-d", "--build", "--wait")
            record("activated " + token)
            state.update(phase="active", due=float("inf"), token=token)
        alert(action + " completed")
    except Exception as error:
        # Keep failed activations unavailable until an operator investigates.
        state["phase"] = "failed"
        alert(f"{action} failed: {type(error).__name__}")
    finally:
        lock.release()


def schedule(done):
    """Report main recovery and periodically back up the active host."""
    while not done.wait(5):
        # A waiting main announces its return to the currently active VPS.
        if state["phase"] == "waiting" and role == "main":
            try:
                httpx.post(env["VPS_URL"].rstrip("/") + "/back-to-health",
                           headers={"X-API-Key": key}, timeout=5, trust_env=False).raise_for_status()
            except httpx.HTTPError:
                pass
        # Serialize snapshots with activation and drain to avoid overlap.
        if state["phase"] == "active" and time.monotonic() >= state["due"] and lock.acquire(False):
            try:
                if state["phase"] == "active":
                    snapshot()
                    state["due"] = time.monotonic() + interval
            except Exception as error:
                state["due"] = time.monotonic() + min(interval, 60)
                alert(f"Backup failed: {type(error).__name__}")
            finally:
                lock.release()


@asynccontextmanager
async def lifespan(app):
    """Validate settings, stop applications, and start the scheduler at boot."""
    global role, projects, store, interval, key
    role, key = env["ROLE"], env["MONITOR_API_KEY"]
    interval = int(env.get("BACKUP_INTERVAL_SECONDS", "3600"))
    if role not in ("main", "vps") or len(key) < 32 or not key.isascii() or interval <= 0:
        raise RuntimeError("Invalid role, monitor key or interval")
    if not env["S3_ENDPOINT"].startswith("https://") or not env["VPS_URL"].startswith("https://"):
        raise RuntimeError("HTTPS required")
    projects, store = inventory(), Storage()
    # Applications remain stopped until the edge explicitly activates this host.
    stop_apps()
    done = threading.Event()
    threading.Thread(target=schedule, args=(done,), daemon=True).start()
    yield
    done.set()


def authenticate(x_api_key: str = Header(default="")):
    """Require the shared ASCII API key on every worker endpoint."""
    if not x_api_key.isascii() or not hmac.compare_digest(x_api_key, key):
        raise HTTPException(401)


# Expose only the endpoints below; interactive API documentation is disabled.
app = FastAPI(lifespan=lifespan, dependencies=[Depends(authenticate)],
              docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/status")
def status():
    """Expose the current role, activation phase, and backup generation."""
    return {"role": role, "phase": state["phase"], "batch": state["batch"],
            "token": state.get("token")}


@app.get("/health")
@app.get("/ready")
def health():
    """Report ready only when active and all configured health URLs succeed."""
    if state["phase"] != "active":
        raise HTTPException(503)
    try:
        for project in projects[1:]:
            response = httpx.get(project["health"], timeout=float(env.get("MAIN_CHECK_TIMEOUT_SECONDS", 5)),
                                 trust_env=False)
            response.raise_for_status()
    except httpx.HTTPError:
        raise HTTPException(503) from None
    # The first successful readiness check enables the initial scheduled backup.
    if state["due"] == float("inf"):
        state["due"] = time.monotonic()
    return {"status": "ok", **status()}


@app.post("/back-to-health")
def report():
    """Record a recovery announcement from the main host on the active VPS."""
    if role != "vps" or state["phase"] != "active":
        raise HTTPException(409)
    state["reported"] = time.monotonic()
    return {"ok": True}


@app.get("/back-to-health")
def recovery():
    """Let the edge see recent main-host announcements for 30 seconds."""
    if role != "vps" or not state["reported"] or time.monotonic() - state["reported"] > 30:
        raise HTTPException(503)
    return {"role": role, "recovered": True}


@app.post("/control/{action}")
def control(action: str, target: str, token: str):
    """Validate and start one activation or drain operation asynchronously."""
    if target != role or action not in ("activate", "drain"):
        raise HTTPException(400)
    if not re.fullmatch("[a-f0-9]{32}", token) and not (role == "main" and token == "local"):
        raise HTTPException(400)
    # Reject overlapping operations instead of blocking the API request.
    if not lock.acquire(False):
        raise HTTPException(409)
    if (action == "drain" and (role != "vps" or state["phase"] != "active")) or (
            action == "activate" and state["phase"] != "waiting"):
        lock.release()
        raise HTTPException(409)
    state["phase"] = action
    threading.Thread(target=perform, args=(action, token), daemon=True).start()
    return {"accepted": True}

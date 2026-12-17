import hmac
import os
from contextlib import asynccontextmanager

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException


@asynccontextmanager
async def lifespan(app: FastAPI):
    api_key = os.environ.get("MONITOR_API_KEY", "")
    check_url = os.environ.get("MAIN_CHECK_URL", "")
    if (
        not api_key
        or not api_key.isascii()
        or not check_url.startswith(("http://", "https://"))
    ):
        raise RuntimeError("MONITOR_API_KEY and a valid MAIN_CHECK_URL are required")
    app.state.api_key = api_key
    app.state.check_url = check_url
    app.state.client = httpx.AsyncClient(
        timeout=float(os.environ.get("MAIN_CHECK_TIMEOUT_SECONDS", "5")),
        follow_redirects=False,
        trust_env=False,
    )
    yield
    await app.state.client.aclose()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


def authenticate(x_api_key: str = Header(default="")):
    if not x_api_key.isascii() or not hmac.compare_digest(x_api_key, app.state.api_key):
        raise HTTPException(status_code=401, detail="Unauthorized")


@app.get("/health", dependencies=[Depends(authenticate)])
async def health():
    try:
        response = await app.state.client.get(app.state.check_url)
        if not 200 <= response.status_code < 300:
            raise HTTPException(status_code=503, detail="Main service unhealthy")
    except httpx.HTTPError:
        raise HTTPException(status_code=503, detail="Main service unhealthy") from None
    return {"status": "ok"}

import asyncio
import hmac
import os
import secrets
from contextlib import asynccontextmanager, suppress
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
import httpx
from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .chat_router import router as chat_router, warmup_litellm
from .config import PROJECT_ROOT, load_settings
from .notes_router import router as notes_router

APP_SESSION_TOKEN = secrets.token_urlsafe(32)

def _env_port(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if raw.isdigit() and 0 < int(raw) < 65536:
        return int(raw)
    return default


# Same port the server is started with (start.bat passes PORT to uvicorn). 5173 = Vite dev server.
SERVER_PORT = _env_port("PORT", 8000)
DEV_PORT = _env_port("VITE_PORT", 5173)
_LOCAL_HOSTS = ("127.0.0.1", "localhost", "[::1]")
ALLOWED_ORIGINS = [f"http://{h}:{p}" for p in (SERVER_PORT, DEV_PORT) for h in _LOCAL_HOSTS]
ALLOWED_HOSTNAMES = frozenset({"127.0.0.1", "localhost", "::1", "testserver"})

# Same policy as the Rust server: nothing is loaded from other hosts (remote images are shown as links).
CSP_HEADER = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self' 'unsafe-inline'; "
    "font-src 'self' data:; "
    "img-src 'self' data: blob:; "
    "connect-src 'self'; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "frame-ancestors 'none';"
)


def _host_name(host_header: str) -> str:
    """Host header -> host name without port. Handles IPv6 like "[::1]:8000"."""
    host = host_header.strip().lower()
    if host.startswith("["):
        end = host.find("]")
        return host[1:end] if end > 0 else ""
    return host.split(":", 1)[0]


class SecurityMiddleware:
    """Enforces session token auth on /api/*, blocks cross-site fetches, and adds security headers."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        method = scope.get("method", "GET").upper()
        headers = Headers(scope=scope)

        # DNS-rebinding guard: only answer requests addressed to a local host name.
        if _host_name(headers.get("host", "")) not in ALLOWED_HOSTNAMES:
            resp = JSONResponse({"detail": "허용되지 않은 호스트입니다."}, status_code=400)
            await resp(scope, receive, send)
            return

        if path.startswith("/api/") and method != "OPTIONS":
            sec_fetch_site = headers.get("sec-fetch-site", "").lower()
            if sec_fetch_site == "cross-site":
                resp = JSONResponse({"detail": "Cross-site API access is blocked."}, status_code=403)
                await resp(scope, receive, send)
                return

            is_asset_get = method == "GET" and path.startswith("/api/notes/assets/")
            if path not in ("/api/health", "/api/session") and not is_asset_get:
                provided = headers.get("x-studymd-token", "")
                if not provided or not hmac.compare_digest(provided, APP_SESSION_TOKEN):
                    resp = JSONResponse({"detail": "유효한 세션 토큰이 필요합니다."}, status_code=401)
                    await resp(scope, receive, send)
                    return

        async def send_with_security_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                mutable = MutableHeaders(scope=message)
                mutable.setdefault("X-Content-Type-Options", "nosniff")
                mutable.setdefault("X-Frame-Options", "DENY")
                mutable.setdefault("Referrer-Policy", "no-referrer")
                mutable.setdefault("Content-Security-Policy", CSP_HEADER)
                if path.startswith("/assets/"):
                    mutable.setdefault("Cache-Control", "public, max-age=31536000, immutable")
            await send(message)

        await self.app(scope, receive, send_with_security_headers)


class SSEAwareGZipMiddleware:
    """Apply GZip compression to regular HTTP responses while bypassing SSE streams."""

    def __init__(self, app: ASGIApp, minimum_size: int = 500) -> None:
        self.app = app
        self.gzip_middleware = GZipMiddleware(app, minimum_size=minimum_size)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        headers = Headers(scope=scope)
        accept = headers.get("accept", "")
        if path.endswith("/stream") or "text/event-stream" in accept:
            await self.app(scope, receive, send)
            return

        await self.gzip_middleware(scope, receive, send)


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.http_client = httpx.AsyncClient(
        timeout=httpx.Timeout(15.0, connect=5.0),
        limits=httpx.Limits(max_keepalive_connections=20, max_connections=50),
        follow_redirects=False,
    )
    warmup_task = asyncio.create_task(warmup_litellm())
    try:
        yield
    finally:
        if not warmup_task.done():
            warmup_task.cancel()
            with suppress(asyncio.CancelledError):
                await warmup_task
        await app.state.http_client.aclose()


app = FastAPI(title="StudyMD AI Backend", version="0.2.0", lifespan=lifespan)

app.add_middleware(SSEAwareGZipMiddleware, minimum_size=500)
app.add_middleware(SecurityMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "X-StudyMD-Token"],
)

app.include_router(notes_router)
app.include_router(chat_router)


@app.get("/api/health")
def health():
    settings = load_settings()
    return {
        "status": "ok",
        "engine": "python",
        "provider": settings.provider,
        "model": settings.model,
    }


@app.get("/api/session")
def get_session_token(request: Request):
    """Return session token only for browser same-origin or explicit allowed local dev origins."""
    sec_fetch_site = request.headers.get("sec-fetch-site", "").lower()
    origin = request.headers.get("origin", "")
    is_allowed_origin = bool(origin and origin in ALLOWED_ORIGINS)
    if sec_fetch_site != "same-origin" and not is_allowed_origin:
        raise HTTPException(status_code=403, detail="허용되지 않은 출처의 세션 요청입니다.")
    return JSONResponse(
        {"token": APP_SESSION_TOKEN},
        headers={"Cache-Control": "no-store"},
    )


FRONTEND_DIST = PROJECT_ROOT / "frontend" / "dist"
if FRONTEND_DIST.exists():
    assets_dir = FRONTEND_DIST / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    def _render_index_html() -> HTMLResponse:
        html = (FRONTEND_DIST / "index.html").read_text(encoding="utf-8")
        meta_tag = f'<meta name="studymd-token" content="{APP_SESSION_TOKEN}" />'
        if "</head>" in html:
            html = html.replace("</head>", f"  {meta_tag}\n  </head>", 1)
        else:
            html = meta_tag + html
        return HTMLResponse(
            content=html,
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/{full_path:path}")
    def serve_spa(full_path: str):
        dist_root = FRONTEND_DIST.resolve()
        if full_path:
            if "\\" in full_path or "\x00" in full_path or full_path.startswith("/") or ":" in full_path:
                raise HTTPException(status_code=400, detail="잘못된 경로입니다.")
            candidate = (dist_root / full_path).resolve()
            if not candidate.is_relative_to(dist_root):
                raise HTTPException(status_code=400, detail="잘못된 경로입니다.")
            if candidate.exists() and candidate.is_file() and candidate.name != "index.html":
                return FileResponse(str(candidate))
        return _render_index_html()

"""FastAPI entrypoint serving REST APIs and compiled frontend static bundle."""
from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .config import settings
from .db import init_db
from .errors import AppError
from .routers import auth_users, billing_admin, code_device, flow, quiz, rag
from .seed import seed_if_empty
from .services.scheduler import start_scheduler, stop_scheduler
from .services.simulator import start_simulator_worker, stop_simulator_worker


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    settings.refresh()
    settings.ensure_dirs()
    init_db()
    seed_if_empty()
    start_simulator_worker()
    start_scheduler()
    try:
        yield
    finally:
        stop_scheduler()
        stop_simulator_worker()


app = FastAPI(
    title="MicroPython AI Studio API",
    version="2.1.1",
    lifespan=lifespan,
)


@app.exception_handler(AppError)
async def app_error_handler(_: Request, exc: AppError) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content=exc.to_payload())


@app.exception_handler(HTTPException)
async def http_exception_handler(_: Request, exc: HTTPException) -> JSONResponse:
    if isinstance(exc.detail, dict) and "code" in exc.detail:
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": {"code": f"HTTP_{exc.status_code}", "message": str(exc.detail)}},
    )


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(_: Request, exc: RequestValidationError) -> JSONResponse:
    errs = [
        {"path": ".".join(str(p) for p in e.get("loc", [])), "message": str(e.get("msg", "参数错误"))}
        for e in exc.errors()
    ]
    return JSONResponse(
        status_code=422,
        content={
            "detail": {
                "code": "REQUEST_VALIDATION_ERROR",
                "message": "请求参数校验失败",
                "errors": errs,
            }
        },
    )


app.include_router(auth_users.router)
app.include_router(rag.router)
app.include_router(quiz.router)
app.include_router(flow.router)
app.include_router(code_device.router)
app.include_router(billing_admin.router)

# Serve built frontend SPA from frontend/dist (single-port, zero CORS, zero Node in production)
_dist_dir: Path = settings.frontend_dist_dir
if (_dist_dir / "assets").exists():
    app.mount("/assets", StaticFiles(directory=str(_dist_dir / "assets")), name="assets")


@app.get("/{full_path:path}")
def spa_fallback(full_path: str):
    if full_path.startswith("api/"):
        raise AppError(404, "NOT_FOUND", f"接口不存在: /{full_path}")
    dist = settings.frontend_dist_dir
    if not dist.exists():
        return JSONResponse(
            status_code=200,
            content={"message": "Backend running. Build frontend via `cd frontend && npm run build`."},
        )
    candidate = (dist / full_path).resolve()
    if full_path and candidate.is_file() and str(candidate).startswith(str(dist.resolve())):
        return FileResponse(str(candidate))
    index_file = dist / "index.html"
    if index_file.exists():
        return FileResponse(str(index_file))
    return JSONResponse(status_code=200, content={"message": "frontend/dist/index.html not found"})

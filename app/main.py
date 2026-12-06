"""FastAPI 应用入口。"""
import logging
import os
import uuid
from contextlib import asynccontextmanager

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import __version__
from .database import init_db
from .routers import auth, data_io, lookup, medications
from .services import auth as auth_service
from .services.scheduler import shutdown_scheduler, start_scheduler

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

_BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_STATIC_DIR = os.path.join(_BASE_DIR, "static")
_DATA_DIR = os.path.join(_BASE_DIR, "data")
_UPLOAD_DIR = os.path.join(_DATA_DIR, "uploads")
os.makedirs(_UPLOAD_DIR, exist_ok=True)

_ALLOWED_IMAGE_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
_MAX_UPLOAD_BYTES = 8 * 1024 * 1024  # 8MB


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    # 启动时把 4.7 万条条码库读进内存，免得第一次扫码多等几百毫秒
    try:
        from .services import barcode_catalog

        barcode_catalog.count()
    except Exception:
        pass
    start_scheduler()
    yield
    shutdown_scheduler()


app = FastAPI(
    title="家庭药品管理系统",
    description="扫码/手动录入家庭药品，管理库存、有效期与临期提醒。",
    version=__version__,
    lifespan=lifespan,
)

# 无需登录即可访问的接口（登录页要用的那几个）
_PUBLIC_API = {
    "/api/health",
    "/api/auth/state",
    "/api/auth/login",
    "/api/auth/register",
    "/api/auth/logout",
}

# 除白名单外，所有 /api/* 都要先登录；未登录返回 401，前端据此弹登录页
@app.middleware("http")
async def require_login(request: Request, call_next):
    path = request.url.path
    if path.startswith("/api/") and path not in _PUBLIC_API:
        if not auth_service.user_from_token(request.cookies.get(auth_service.COOKIE_NAME)):
            return JSONResponse({"detail": "请先登录"}, status_code=401)
    return await call_next(request)


app.include_router(auth.router)
app.include_router(medications.router)
app.include_router(data_io.router)
app.include_router(lookup.router)


@app.get("/api/health")
def health():
    https_enabled = os.getenv("HTTPS_ENABLED", "1").strip().lower() not in ("0", "false", "no", "off")
    https_active = os.getenv("FMM_HTTPS_ACTIVE", "0") == "1"
    try:
        https_port = int(os.getenv("HTTPS_PORT", "8443"))
    except ValueError:
        https_port = 8443
    return {
        "status": "ok",
        "service": "family-medication-manager",
        "version": __version__,
        # 浏览器只允许 https / localhost 调用摄像头，前端据此给出「换安全地址」入口
        "https_enabled": bool(https_enabled and https_active),
        "https_port": https_port,
    }


@app.post("/api/upload")
async def upload_image(file: UploadFile = File(...)):
    """本地上传药品照片（手机拍照），不依赖任何第三方 API。"""
    ext = os.path.splitext(file.filename or "")[1].lower()
    if ext not in _ALLOWED_IMAGE_EXT:
        raise HTTPException(status_code=400, detail="仅支持 jpg / png / webp / gif 图片")
    content = await file.read()
    if len(content) > _MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=400, detail="图片不能超过 8MB")
    if not content:
        raise HTTPException(status_code=400, detail="空文件")
    fname = f"{uuid.uuid4().hex}{ext}"
    with open(os.path.join(_UPLOAD_DIR, fname), "wb") as f:
        f.write(content)
    return {"url": f"/uploads/{fname}"}


class _NoCacheStatic(StaticFiles):
    """每次都回源校验（ETag 命中仍回 304），避免升级后浏览器继续跑旧版脚本。"""

    async def get_response(self, path: str, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response


_INDEX_FILE = os.path.join(_STATIC_DIR, "index.html")


def _index_response() -> FileResponse:
    # 首页同样不缓存，否则新版本上线后仍按旧页面加载旧脚本
    return FileResponse(_INDEX_FILE, headers={"Cache-Control": "no-cache"})


# 静态资源
app.mount("/static", _NoCacheStatic(directory=_STATIC_DIR), name="static")
app.mount("/uploads", StaticFiles(directory=_UPLOAD_DIR), name="uploads")


@app.get("/")
def index():
    return _index_response()


# 兜底：未匹配的前端路由返回首页（单页应用友好）
@app.get("/{full_path:path}")
def spa_fallback(full_path: str):
    if full_path.startswith("api/"):
        raise HTTPException(status_code=404, detail="Not Found")
    return _index_response()

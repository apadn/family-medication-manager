"""FastAPI 应用入口。"""
import logging
import os
import uuid
from contextlib import asynccontextmanager

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from . import __version__
from .database import init_db
from .routers import lookup, medications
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
    start_scheduler()
    yield
    shutdown_scheduler()


app = FastAPI(
    title="家庭药品管理系统",
    description="扫码/手动录入家庭药品，管理库存、有效期与临期提醒。",
    version="1.1.0",
    lifespan=lifespan,
)

app.include_router(medications.router)
app.include_router(lookup.router)


@app.get("/api/health")
def health():
    return {"status": "ok", "service": "family-medication-manager", "version": __version__}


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


# 静态资源
app.mount("/static", StaticFiles(directory=_STATIC_DIR), name="static")
app.mount("/uploads", StaticFiles(directory=_UPLOAD_DIR), name="uploads")


@app.get("/")
def index():
    return FileResponse(os.path.join(_STATIC_DIR, "index.html"))


# 兜底：未匹配的前端路由返回首页（单页应用友好）
@app.get("/{full_path:path}")
def spa_fallback(full_path: str):
    if full_path.startswith("api/"):
        raise HTTPException(status_code=404, detail="Not Found")
    return FileResponse(os.path.join(_STATIC_DIR, "index.html"))

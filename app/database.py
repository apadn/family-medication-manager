"""数据库连接与 Session 管理（SQLite）。"""
import os
import threading

from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import declarative_base, sessionmaker

# 数据目录：容器内为 /app/data，本地运行相对项目根 data/
_DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")
os.makedirs(_DATA_DIR, exist_ok=True)

DB_PATH = os.path.join(_DATA_DIR, "medication.db")
SQLALCHEMY_DATABASE_URI = f"sqlite:///{DB_PATH}"

engine = create_engine(
    SQLALCHEMY_DATABASE_URI,
    connect_args={"check_same_thread": False},
    future=True,
)

SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False, future=True)

Base = declarative_base()

_init_lock = threading.Lock()
_initialized = False


def get_db():
    """FastAPI 依赖：提供一个数据库会话。"""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def _ensure_columns():
    """给旧库补上后来新增的列，避免升级后读表报错。"""
    insp = inspect(engine)
    if "medications" not in insp.get_table_names():
        return
    columns = {col["name"] for col in insp.get_columns("medications")}
    if "shelf_life_months" not in columns:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE medications ADD COLUMN shelf_life_months INTEGER"))


def init_db():
    """建表并保证内置默认数据存在。

    HTTP 与 HTTPS 两个监听共用同一进程，lifespan 会各跑一次，
    这里加锁做成幂等，避免 create_all 并发冲突。
    """
    global _initialized
    with _init_lock:
        if _initialized:
            return
        # 延迟导入，避免循环依赖
        from . import models  # noqa: F401
        Base.metadata.create_all(bind=engine)
        _ensure_columns()
        _initialized = True

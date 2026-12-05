"""数据模型定义。"""
from datetime import datetime

from sqlalchemy import Column, Date, DateTime, Integer, String, Text

from .database import Base


class Medication(Base):
    """药品库存记录。"""

    __tablename__ = "medications"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(200), nullable=False, index=True)
    barcode = Column(String(64), index=True, default="")          # 商品条形码
    trace_code = Column(String(128), index=True, default="")      # 药品追溯码
    remark = Column(Text, default="")                             # 备注
    specification = Column(String(200), default="")               # 规格
    manufacturer = Column(String(200), default="")                # 生产厂家
    source = Column(String(200), default="")                      # 来源（购买渠道/医院等）
    production_date = Column(Date, nullable=True)                 # 生产日期
    shelf_life_months = Column(Integer, nullable=True)            # 保质期（月）
    expiry_date = Column(Date, nullable=True, index=True)         # 有效期/过期日期
    quantity = Column(Integer, default=1)                         # 库存数量
    image_url = Column(String(500), default="")                   # 药品图片
    open_state = Column(String(20), default="unopened")           # 开封状态 unopened/opened/finished
    opened_date = Column(Date, nullable=True)                     # 开封日期
    days_after_open = Column(Integer, nullable=True)              # 开封后可保存天数
    # 已推送过的提醒阈值（JSON 字符串，如 "[60, 30]"），用于去重，避免重复提醒
    notified_levels = Column(Text, default="[]")
    added_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class Setting(Base):
    """键值对配置（通知渠道、提醒规则、外部查询 API 等）。"""

    __tablename__ = "settings"

    key = Column(String(100), primary_key=True)
    value = Column(Text, default="")


class User(Base):
    """账号。用户名唯一，密码只保存加盐哈希。"""

    __tablename__ = "users"

    id = Column(Integer, primary_key=True, index=True)
    username = Column(String(64), unique=True, nullable=False, index=True)
    password_hash = Column(String(255), nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)
    last_login_at = Column(DateTime, nullable=True)


class AuthSession(Base):
    """登录会话，token 存放在 HttpOnly Cookie 中。"""

    __tablename__ = "auth_sessions"

    token = Column(String(64), primary_key=True)
    user_id = Column(Integer, nullable=False, index=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    expires_at = Column(DateTime, nullable=False, index=True)

"""账号与会话：密码哈希、登录态校验。

密码使用标准库 hashlib.scrypt 加盐哈希，不引入额外依赖。
"""
import hashlib
import hmac
import secrets
from datetime import datetime, timedelta
from typing import Optional

from fastapi import Depends, HTTPException, Request
from sqlalchemy.orm import Session as OrmSession

from ..database import SessionLocal
from ..models import AuthSession, User

COOKIE_NAME = "fmm_session"
SESSION_DAYS = 30

_SCRYPT_N = 2 ** 14
_SCRYPT_R = 8
_SCRYPT_P = 1


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=_SCRYPT_N, r=_SCRYPT_R, p=_SCRYPT_P, dklen=32)
    return f"scrypt${_SCRYPT_N}${_SCRYPT_R}${_SCRYPT_P}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, n, r, p, salt_hex, hash_hex = stored.split("$")
        if algo != "scrypt":
            return False
        dk = hashlib.scrypt(
            password.encode("utf-8"),
            salt=bytes.fromhex(salt_hex),
            n=int(n), r=int(r), p=int(p),
            dklen=len(hash_hex) // 2,
        )
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(dk.hex(), hash_hex)


def create_session(db: OrmSession, user: User) -> str:
    token = secrets.token_urlsafe(32)
    now = datetime.utcnow()
    db.add(AuthSession(token=token, user_id=user.id, created_at=now,
                       expires_at=now + timedelta(days=SESSION_DAYS)))
    user.last_login_at = now
    db.commit()
    return token


def drop_session(db: OrmSession, token: Optional[str]) -> None:
    if not token:
        return
    db.query(AuthSession).filter(AuthSession.token == token).delete()
    db.commit()


def purge_expired(db: OrmSession) -> None:
    db.query(AuthSession).filter(AuthSession.expires_at < datetime.utcnow()).delete()
    db.commit()


def user_from_token(token: Optional[str]) -> Optional[User]:
    """按 token 取用户；会话过期则顺手清理。"""
    if not token:
        return None
    db = SessionLocal()
    try:
        sess = db.get(AuthSession, token)
        if not sess:
            return None
        if sess.expires_at < datetime.utcnow():
            db.delete(sess)
            db.commit()
            return None
        return db.get(User, sess.user_id)
    finally:
        db.close()


def current_user(request: Request) -> User:
    """FastAPI 依赖：要求已登录。"""
    user = user_from_token(request.cookies.get(COOKIE_NAME))
    if not user:
        raise HTTPException(status_code=401, detail="请先登录")
    return user


def optional_user(request: Request) -> Optional[User]:
    return user_from_token(request.cookies.get(COOKIE_NAME))


def cookie_kwargs() -> dict:
    return {
        "key": COOKIE_NAME,
        "httponly": True,
        "samesite": "lax",
        "max_age": SESSION_DAYS * 24 * 3600,
        "path": "/",
    }


__all__ = [
    "COOKIE_NAME", "SESSION_DAYS", "hash_password", "verify_password",
    "create_session", "drop_session", "purge_expired", "user_from_token",
    "current_user", "optional_user", "cookie_kwargs",
]

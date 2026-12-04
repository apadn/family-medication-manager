"""账号相关接口：注册、登录、登出、当前用户、改密码。"""
import re

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import AuthSession, User
from ..schemas import LoginIn, PasswordChangeIn, RegisterIn, UserOut
from ..services import auth

router = APIRouter(prefix="/api/auth", tags=["auth"])

_USERNAME_RE = re.compile(r"^[A-Za-z0-9_\u4e00-\u9fa5.-]{2,32}$")


def _validate_username(username: str) -> str:
    username = (username or "").strip()
    if not _USERNAME_RE.match(username):
        raise HTTPException(status_code=400, detail="账号需 2-32 位，可用中英文、数字、下划线、点、短横线")
    return username


def _validate_password(password: str) -> str:
    if not password or len(password) < 6:
        raise HTTPException(status_code=400, detail="密码至少 6 位")
    if len(password) > 128:
        raise HTTPException(status_code=400, detail="密码过长")
    return password


@router.get("/state", response_model=dict)
def state(request: Request, db: Session = Depends(get_db)):
    """前端启动时调用：是否已有账号、当前是否已登录。"""
    has_users = db.query(User.id).first() is not None
    user = auth.optional_user(request)
    return {
        "has_users": has_users,
        "authenticated": user is not None,
        "username": user.username if user else None,
    }


@router.post("/register", response_model=UserOut, status_code=201)
def register(payload: RegisterIn, request: Request, response: Response, db: Session = Depends(get_db)):
    username = _validate_username(payload.username)
    password = _validate_password(payload.password)
    if db.query(User).filter(User.username == username).first():
        raise HTTPException(status_code=409, detail="该账号已被注册")
    user = User(username=username, password_hash=auth.hash_password(password))
    db.add(user)
    db.commit()
    db.refresh(user)
    token = auth.create_session(db, user)
    response.set_cookie(value=token, **auth.cookie_kwargs())
    return user


@router.post("/login", response_model=UserOut)
def login(payload: LoginIn, response: Response, db: Session = Depends(get_db)):
    username = (payload.username or "").strip()
    user = db.query(User).filter(User.username == username).first()
    if not user or not auth.verify_password(payload.password or "", user.password_hash):
        raise HTTPException(status_code=401, detail="账号或密码不正确")
    auth.purge_expired(db)
    token = auth.create_session(db, user)
    response.set_cookie(value=token, **auth.cookie_kwargs())
    return user


@router.post("/logout", status_code=204)
def logout(request: Request, response: Response, db: Session = Depends(get_db)):
    auth.drop_session(db, request.cookies.get(auth.COOKIE_NAME))
    response.delete_cookie(auth.COOKIE_NAME, path="/")
    return Response(status_code=204)


@router.get("/me", response_model=UserOut)
def me(user: User = Depends(auth.current_user)):
    return user


@router.post("/password", status_code=204)
def change_password(payload: PasswordChangeIn, request: Request, db: Session = Depends(get_db),
                    user: User = Depends(auth.current_user)):
    db_user = db.query(User).filter(User.id == user.id).first()
    if not db_user or not auth.verify_password(payload.old_password or "", db_user.password_hash):
        raise HTTPException(status_code=400, detail="原密码不正确")
    new_password = _validate_password(payload.new_password)
    db_user.password_hash = auth.hash_password(new_password)
    db.commit()
    # 改密后让其它设备的会话失效，只保留当前这条
    keep = request.cookies.get(auth.COOKIE_NAME)
    db.query(AuthSession).filter(
        AuthSession.user_id == db_user.id,
        AuthSession.token != (keep or ""),
    ).delete(synchronize_session=False)
    db.commit()
    return Response(status_code=204)


@router.get("/users", response_model=list[UserOut])
def list_users(db: Session = Depends(get_db), user: User = Depends(auth.current_user)):
    """家庭成员账号列表（只返回账号名与时间，不含任何凭据）。"""
    return db.query(User).order_by(User.created_at.asc()).all()


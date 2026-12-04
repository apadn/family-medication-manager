"""药品信息查询与设置、通知接口。"""
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from ..database import get_db
from ..schemas import LookupResult, SettingsIn, SettingsOut
from ..services import drug_lookup, notifier, settings_store
from ..services.scheduler import run_expiry_check

router = APIRouter(prefix="/api", tags=["lookup"])


@router.get("/lookup", response_model=LookupResult)
def lookup_drug(
    code: str = "",
    name: str = "",
    db: Session = Depends(get_db),
):
    """按条码/追溯码或名称查询药品信息（外部 API -> 内置库）。"""
    if not code and not name:
        raise HTTPException(status_code=400, detail="请提供 code 或 name")
    settings = settings_store.load_settings(db)
    return drug_lookup.lookup(
        code=code,
        name=name,
        api_template=settings.drug_lookup_api,
        openfda_enabled=settings.openfda_enabled,
    )


@router.get("/settings", response_model=SettingsOut)
def get_settings(db: Session = Depends(get_db)):
    return settings_store.load_settings(db)


@router.put("/settings", response_model=SettingsOut)
def update_settings(payload: SettingsIn, db: Session = Depends(get_db)):
    return settings_store.save_settings(db, payload.model_dump(exclude_unset=True))


@router.post("/notify/test")
def test_notify(db: Session = Depends(get_db)):
    """发送一条测试通知，验证渠道配置。"""
    settings = settings_store.load_settings(db)
    if not settings.notify_enabled:
        raise HTTPException(status_code=400, detail="通知未启用，请先在设置中开启")
    sent = notifier.dispatch(settings, "家庭药品管理系统测试通知", "这是一条测试消息，收到说明通知配置成功 ✅")
    if not sent:
        raise HTTPException(status_code=400, detail="未发送成功，请检查 Bark/Webhook 配置")
    return {"ok": True, "channels": sent}


@router.post("/notify/run-check")
def run_check_now(db: Session = Depends(get_db)):
    """立即执行一次过期检查（手动触发）。"""
    return run_expiry_check()

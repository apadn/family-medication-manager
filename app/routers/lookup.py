"""药品信息查询与设置、通知接口。"""
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import or_
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import Medication
from ..schemas import LookupResult, SettingsIn, SettingsOut
from ..services import barcode_catalog, drug_lookup, notifier, settings_store
from ..services.drug_lookup import normalize_code
from ..services.scheduler import run_expiry_check

router = APIRouter(prefix="/api", tags=["lookup"])


def _from_inventory(db: Session, code: str) -> Optional[LookupResult]:
    """药箱里扫过的码直接复用：省得同一个药第二次还要手填。

    只回填不会变的字段（名称、规格、厂家、来源、开封天数），
    有效期属于每一盒都不一样，交给扫到的 GS1 码或用户自己填。
    """
    parsed = normalize_code(code)
    values = {v for v in (code.strip(), parsed["barcode"], parsed["trace"]) if v}
    if not values:
        return None

    rows = (
        db.query(Medication)
        .filter(or_(Medication.barcode.in_(values), Medication.trace_code.in_(values)))
        .all()
    )
    if not rows:
        return None

    med = rows[0]
    result = LookupResult(
        found=True,
        source="inventory",
        name=med.name,
        specification=med.specification or "",
        manufacturer=med.manufacturer or "",
        source_channel=med.source or "",
        image_url=med.image_url or "",
        days_after_open=med.days_after_open,
        inventory_count=len(rows),
        message=f"药箱里已有 {len(rows)} 条记录，已按之前的信息填好",
    )
    result.barcode = parsed["barcode"]
    result.trace_code = parsed["trace"]
    result.code_type = "barcode" if parsed["barcode"] else ("trace" if parsed["trace"] else "")
    result.expiry_date = parsed["expiry"]
    result.batch_no = parsed["batch"]
    return result


@router.get("/lookup", response_model=LookupResult)
def lookup_drug(
    code: str = "",
    name: str = "",
    db: Session = Depends(get_db),
):
    """按条码/追溯码或名称查询药品信息（药箱历史 -> 内置条码库 -> 外部 API）。"""
    if not code and not name:
        raise HTTPException(status_code=400, detail="请提供 code 或 name")

    if code:
        inventory = _from_inventory(db, code)
        if inventory:
            return inventory

    settings = settings_store.load_settings(db)
    return drug_lookup.lookup(
        code=code,
        name=name,
        api_template=settings.drug_lookup_api,
        openfda_enabled=settings.openfda_enabled,
    )


@router.get("/catalog/search")
def search_catalog(q: str = "", limit: int = 8):
    """按药名在内置条码库里找候选，用于扫到陌生码时手动认药。"""
    keyword = (q or "").strip()
    if not keyword:
        return []
    return barcode_catalog.search(keyword, limit=min(max(limit, 1), 20))


@router.get("/catalog/common")
def common_catalog(per_group: int = 6):
    """按用途分组的常见药，扫不到时可以直接点选。"""
    return barcode_catalog.common_groups(per_group=min(max(per_group, 1), 20))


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

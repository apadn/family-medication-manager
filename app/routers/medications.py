"""药品库存 CRUD、检索、排序、筛选与统计。"""
import json
from collections import Counter
from datetime import date, datetime, timedelta
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import asc, desc
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import Medication
from ..schemas import MedicationCreate, MedicationOut, MedicationSuggestion, MedicationUpdate
from ..services import settings_store
from ..services.expiry import (
    days_left,
    effective_expiry,
    expiry_from_shelf_life,
    shelf_life_months as derive_months,
    status_of,
)

router = APIRouter(prefix="/api/medications", tags=["medications"])


def _fill_expiry(data: dict, production=None, months=None, expiry=None, derive_missing=False) -> dict:
    """补全有效期与保质期月数：二者填了任意一个，另一个就能推出来。"""
    prod = data.get("production_date", production)
    shelf = data.get("shelf_life_months", months)
    exp = data.get("expiry_date", expiry)
    shelf_set = "shelf_life_months" in data
    exp_set = "expiry_date" in data

    # 只有保质期（或只改了保质期）时，有效期按它算
    if shelf and (not exp or (shelf_set and not exp_set)):
        data["expiry_date"] = expiry_from_shelf_life(prod, shelf)
    # 有有效期没有保质期时，能对上整数月就补上月数
    elif exp and not shelf and (not shelf_set or derive_missing):
        data["shelf_life_months"] = derive_months(prod, exp)
    return data


def _drug_key(med: Medication) -> tuple:
    """同款判定：名称 + 规格。同一种药的不同盒规格一致，条码可能缺。"""
    return ((med.name or "").strip(), (med.specification or "").strip())


def _same_drug_count(db: Session, med: Medication) -> int:
    """同款药品一共有几条记录（每一盒一条，追溯码各不相同）。"""
    return (
        db.query(Medication)
        .filter(Medication.name == med.name, Medication.specification == med.specification)
        .count()
    )


def _to_out(med: Medication, threshold: int, same_count: int = 1) -> MedicationOut:
    out = MedicationOut.model_validate(med)
    out.same_drug_count = same_count
    eff = effective_expiry(med.expiry_date, med.opened_date, med.days_after_open, med.open_state)
    dl = days_left(eff)
    out.effective_expiry_date = eff
    out.expiry_days_left = dl
    if med.open_state == "opened" and med.opened_date and med.days_after_open:
        out.open_remaining_days = days_left(med.opened_date + timedelta(days=med.days_after_open))
    else:
        out.open_remaining_days = None
    if med.open_state == "finished":
        out.status = "finished"
    else:
        out.status = status_of(dl, threshold)
    return out


@router.get("", response_model=List[MedicationOut])
def list_medications(
    q: Optional[str] = Query(None, description="按名称/条码/追溯码模糊检索"),
    status: Optional[str] = Query(None, description="状态筛选 normal/expiring/expired/unknown"),
    sort: str = Query("expiry", description="排序字段 expiry/name/added"),
    order: str = Query("asc", description="升序 asc / 降序 desc"),
    db: Session = Depends(get_db),
):
    settings = settings_store.load_settings(db)
    threshold = settings.expiring_threshold_days

    query = db.query(Medication)
    if q:
        keyword = q.strip()
        # 名称做模糊匹配；条形码、追溯码是精确编码，使用精确匹配
        query = query.filter(
            (Medication.name.like(f"%{keyword}%"))
            | (Medication.barcode == keyword)
            | (Medication.trace_code == keyword)
        )

    # 排序
    if sort == "name":
        col = Medication.name
    elif sort == "added":
        col = Medication.added_at
    else:  # expiry 默认；无过期日期的排最后
        col = Medication.expiry_date

    if sort == "expiry":
        # SQLite 中 NULL 排序靠前，用 coalesce 处理让无过期日期的排后
        if order == "desc":
            query = query.order_by(Medication.expiry_date.is_(None), desc(Medication.expiry_date))
        else:
            query = query.order_by(Medication.expiry_date.is_(None), asc(Medication.expiry_date))
    else:
        query = query.order_by(desc(col) if order == "desc" else asc(col))

    meds = query.all()
    # 同款计数基于全部记录，不受搜索与状态筛选影响
    all_rows = meds if not q else db.query(Medication).all()
    same_counts = Counter(_drug_key(m) for m in all_rows)
    result = []
    for med in meds:
        out = _to_out(med, threshold, same_counts[_drug_key(med)])
        if status and status != "all" and out.status != status:
            continue
        result.append(out)
    return result


@router.get("/stats")
def stats(db: Session = Depends(get_db)):
    settings = settings_store.load_settings(db)
    threshold = settings.expiring_threshold_days
    meds = db.query(Medication).all()
    counts = {"total": len(meds), "normal": 0, "expiring": 0, "expired": 0, "unknown": 0, "total_quantity": 0}
    for med in meds:
        dl = days_left(med.expiry_date)
        st = status_of(dl, threshold)
        counts[st] = counts.get(st, 0) + 1
        counts["total_quantity"] += med.quantity or 0
    return counts


@router.get("/suggest", response_model=List[MedicationSuggestion])
def suggest_medications(
    q: str = Query(..., min_length=1, description="药名的任意片段，如首字"),
    limit: int = Query(6, ge=1, le=20),
    db: Session = Depends(get_db),
):
    """按药名找药箱里已有的同款药，手动录入时沿用上次填过的信息。

    只回药品本身的属性。生产日期、有效期、追溯码每盒都不同，
    不在这里给，免得把上一盒的日期套到这一盒上。
    """
    keyword = q.strip()
    if not keyword:
        return []
    rows = db.query(Medication).filter(Medication.name.like(f"%{keyword}%")).all()
    if not rows:
        return []

    groups: dict = {}
    for med in rows:
        groups.setdefault(_drug_key(med), []).append(med)

    lower = keyword.lower()
    ranked = []
    for (name, spec), members in groups.items():
        members.sort(key=lambda m: m.added_at or datetime.min, reverse=True)
        head = members[0]

        def first_text(attr: str) -> str:
            for m in members:
                value = getattr(m, attr, None)
                if value:
                    return value
            return ""

        def first_int(attr: str):
            for m in members:
                value = getattr(m, attr, None)
                if value not in (None, 0):
                    return value
            return None

        expiry = next((m.expiry_date for m in members if m.expiry_date), None)
        ranked.append((
            0 if name.lower().startswith(lower) else 1,
            head.added_at or datetime.min,
            MedicationSuggestion(
                name=name,
                specification=spec,
                manufacturer=first_text("manufacturer"),
                source=first_text("source"),
                barcode=first_text("barcode"),
                shelf_life_months=first_int("shelf_life_months"),
                days_after_open=first_int("days_after_open"),
                remark=first_text("remark"),
                image_url=first_text("image_url"),
                same_drug_count=len(members),
                last_expiry_date=expiry,
                last_added_at=head.added_at,
            ),
        ))

    # 首字命中的排在包含命中的前面，同档按最近添加排序（两次稳定排序）
    ranked.sort(key=lambda item: item[1], reverse=True)
    ranked.sort(key=lambda item: item[0])
    return [item[2] for item in ranked[:limit]]


@router.get("/{med_id}", response_model=MedicationOut)
def get_medication(med_id: int, db: Session = Depends(get_db)):
    med = db.query(Medication).filter(Medication.id == med_id).first()
    if not med:
        raise HTTPException(status_code=404, detail="药品不存在")
    threshold = settings_store.load_settings(db).expiring_threshold_days
    return _to_out(med, threshold, _same_drug_count(db, med))


@router.get("/{med_id}/same", response_model=List[MedicationOut])
def same_drug_boxes(med_id: int, db: Session = Depends(get_db)):
    """同款（名称 + 规格）的全部盒，按有效期从早到晚。"""
    med = db.query(Medication).filter(Medication.id == med_id).first()
    if not med:
        raise HTTPException(status_code=404, detail="药品不存在")
    rows = (
        db.query(Medication)
        .filter(Medication.name == med.name, Medication.specification == med.specification)
        .order_by(
            Medication.expiry_date.is_(None),
            asc(Medication.expiry_date),
            asc(Medication.id),
        )
        .all()
    )
    threshold = settings_store.load_settings(db).expiring_threshold_days
    return [_to_out(row, threshold, len(rows)) for row in rows]


@router.post("", response_model=MedicationOut, status_code=201)
def create_medication(payload: MedicationCreate, db: Session = Depends(get_db)):
    data = _fill_expiry(payload.model_dump(), derive_missing=True)
    med = Medication(**data)
    # 新记录，清空已提醒状态
    med.notified_levels = "[]"
    db.add(med)
    db.commit()
    db.refresh(med)
    threshold = settings_store.load_settings(db).expiring_threshold_days
    return _to_out(med, threshold, _same_drug_count(db, med))


@router.put("/{med_id}", response_model=MedicationOut)
def update_medication(med_id: int, payload: MedicationUpdate, db: Session = Depends(get_db)):
    med = db.query(Medication).filter(Medication.id == med_id).first()
    if not med:
        raise HTTPException(status_code=404, detail="药品不存在")
    data = payload.model_dump(exclude_unset=True)
    data = _fill_expiry(data, med.production_date, med.shelf_life_months, med.expiry_date)
    expiry_changed = "expiry_date" in data and data["expiry_date"] != med.expiry_date
    for key, value in data.items():
        setattr(med, key, value)
    # 有效期变化后重置提醒去重状态
    if expiry_changed:
        med.notified_levels = "[]"
    db.commit()
    db.refresh(med)
    threshold = settings_store.load_settings(db).expiring_threshold_days
    return _to_out(med, threshold, _same_drug_count(db, med))


@router.delete("/{med_id}", status_code=204)
def delete_medication(med_id: int, db: Session = Depends(get_db)):
    med = db.query(Medication).filter(Medication.id == med_id).first()
    if not med:
        raise HTTPException(status_code=404, detail="药品不存在")
    db.delete(med)
    db.commit()
    return None


@router.post("/{med_id}/consume", response_model=MedicationOut)
def consume_one(med_id: int, db: Session = Depends(get_db)):
    """快速消耗 1 个单位（盘点用）。"""
    med = db.query(Medication).filter(Medication.id == med_id).first()
    if not med:
        raise HTTPException(status_code=404, detail="药品不存在")
    if med.quantity and med.quantity > 0:
        med.quantity -= 1
        db.commit()
        db.refresh(med)
    threshold = settings_store.load_settings(db).expiring_threshold_days
    return _to_out(med, threshold, _same_drug_count(db, med))


@router.post("/{med_id}/open", response_model=MedicationOut)
def mark_opened(med_id: int, db: Session = Depends(get_db)):
    """标记为已开封，并把开封日期记为今天（若无）。"""
    med = db.query(Medication).filter(Medication.id == med_id).first()
    if not med:
        raise HTTPException(status_code=404, detail="药品不存在")
    med.open_state = "opened"
    if not med.opened_date:
        med.opened_date = date.today()
    # 状态变化，重置提醒去重
    med.notified_levels = "[]"
    db.commit()
    db.refresh(med)
    threshold = settings_store.load_settings(db).expiring_threshold_days
    return _to_out(med, threshold, _same_drug_count(db, med))


@router.post("/{med_id}/finish", response_model=MedicationOut)
def mark_finished(med_id: int, db: Session = Depends(get_db)):
    """标记为已用完。"""
    med = db.query(Medication).filter(Medication.id == med_id).first()
    if not med:
        raise HTTPException(status_code=404, detail="药品不存在")
    med.open_state = "finished"
    db.commit()
    db.refresh(med)
    threshold = settings_store.load_settings(db).expiring_threshold_days
    return _to_out(med, threshold, _same_drug_count(db, med))


@router.post("/{med_id}/unopened", response_model=MedicationOut)
def mark_unopened(med_id: int, db: Session = Depends(get_db)):
    """撤销开封/用完状态，恢复为未开封。"""
    med = db.query(Medication).filter(Medication.id == med_id).first()
    if not med:
        raise HTTPException(status_code=404, detail="药品不存在")
    med.open_state = "unopened"
    med.opened_date = None
    med.notified_levels = "[]"
    db.commit()
    db.refresh(med)
    threshold = settings_store.load_settings(db).expiring_threshold_days
    return _to_out(med, threshold, _same_drug_count(db, med))

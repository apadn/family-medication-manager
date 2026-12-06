"""药箱数据的导入导出（CSV）。"""
from datetime import date

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import Response
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import Medication
from ..services import data_io

router = APIRouter(prefix="/api/data", tags=["data"])


def _csv_response(content: bytes, filename: str) -> Response:
    return Response(
        content=content,
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
        },
    )


@router.get("/export")
def export_csv(db: Session = Depends(get_db)):
    """导出全部记录，一药一盒一行。"""
    rows = db.query(Medication).order_by(Medication.id).all()
    today = date.today().strftime("%Y%m%d")
    return _csv_response(data_io.build_csv(rows), f"family-medications-{today}.csv")


@router.get("/template")
def download_template():
    """导入用的模板，带两行示例。"""
    return _csv_response(data_io.build_template(), "family-medications-template.csv")


@router.post("/import")
async def import_csv(
    file: UploadFile = File(...),
    mode: str = Query("append", description="append 追加 / replace 先清空再导入"),
    db: Session = Depends(get_db),
):
    """导入 CSV；单行出错只跳过该行，其余照常入库。"""
    if mode not in ("append", "replace"):
        raise HTTPException(status_code=400, detail="mode 只能是 append 或 replace")
    raw = await file.read()
    try:
        rows, errors, total = data_io.parse_csv(raw)
    except data_io.ImportError_ as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    seen = set()
    if mode == "replace":
        db.query(Medication).delete()
    else:
        fields = (
            "name", "specification", "barcode", "trace_code", "production_date",
            "shelf_life_months", "expiry_date", "quantity", "open_state",
            "opened_date", "days_after_open", "remark", "image_url",
        )
        for med in db.query(Medication).all():
            seen.add(data_io.dedup_key({k: getattr(med, k) for k in fields}))

    added = skipped = 0
    for row in rows:
        key = data_io.dedup_key(row)
        if key in seen:
            skipped += 1
            continue
        seen.add(key)
        med = Medication(**row)
        med.notified_levels = "[]"
        db.add(med)
        added += 1
    try:
        db.commit()
    except Exception as exc:  # 写库失败就整批回滚，不留半份数据
        db.rollback()
        raise HTTPException(status_code=500, detail=f"写入失败：{exc}")

    return {
        "total": total,
        "added": added,
        "skipped": skipped,
        "failed": len(errors),
        "replaced": mode == "replace",
        "errors": errors[:20],
    }

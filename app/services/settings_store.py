"""设置的读取与写入（存于 settings 表）。"""
from typing import Dict

from sqlalchemy.orm import Session

from ..models import Setting
from ..schemas import SettingsOut

# 默认设置
DEFAULTS: Dict[str, str] = {
    "expiring_threshold_days": "60",
    "reminder_days": "60,30,7",
    "notify_enabled": "false",
    "bark_enabled": "false",
    "bark_server": "https://api.day.app",
    "bark_key": "",
    "webhook_enabled": "false",
    "webhook_url": "",
    "drug_lookup_api": "",
    "openfda_enabled": "true",
}

_BOOL_KEYS = {"notify_enabled", "bark_enabled", "webhook_enabled", "openfda_enabled"}
_INT_KEYS = {"expiring_threshold_days"}


def _to_bool(value: str) -> bool:
    return str(value).strip().lower() in ("1", "true", "yes", "on")


def load_settings(db: Session) -> SettingsOut:
    """读取全部设置，缺失项用默认值补齐。"""
    rows = {s.key: s.value for s in db.query(Setting).all()}
    merged = {**DEFAULTS, **rows}
    return SettingsOut(
        expiring_threshold_days=int(merged["expiring_threshold_days"] or 60),
        reminder_days=merged["reminder_days"],
        notify_enabled=_to_bool(merged["notify_enabled"]),
        bark_enabled=_to_bool(merged["bark_enabled"]),
        bark_server=merged["bark_server"],
        bark_key=merged["bark_key"],
        webhook_enabled=_to_bool(merged["webhook_enabled"]),
        webhook_url=merged["webhook_url"],
        drug_lookup_api=merged["drug_lookup_api"],
        openfda_enabled=_to_bool(merged["openfda_enabled"]),
    )


def get_raw(db: Session, key: str) -> str:
    row = db.query(Setting).filter(Setting.key == key).first()
    if row is not None:
        return row.value
    return DEFAULTS.get(key, "")


def save_settings(db: Session, data: dict) -> SettingsOut:
    """保存设置；只处理传入的字段。"""
    for key, value in data.items():
        if value is None or key not in DEFAULTS:
            continue
        if isinstance(value, bool):
            str_value = "true" if value else "false"
        else:
            str_value = str(value)
        row = db.query(Setting).filter(Setting.key == key).first()
        if row is None:
            db.add(Setting(key=key, value=str_value))
        else:
            row.value = str_value
    db.commit()
    return load_settings(db)


def reminder_levels(db: Session) -> list[int]:
    """解析提醒阈值列表，返回降序的整数天列表。"""
    raw = get_raw(db, "reminder_days") or DEFAULTS["reminder_days"]
    levels: list[int] = []
    for part in raw.split(","):
        part = part.strip()
        if part.isdigit():
            levels.append(int(part))
    return sorted(set(levels), reverse=True)

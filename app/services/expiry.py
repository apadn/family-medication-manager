"""过期计算与状态判定。"""
from datetime import date, timedelta
from typing import Optional


def days_left(expiry: Optional[date], today: Optional[date] = None) -> Optional[int]:
    """距离过期还剩多少天；无过期日期返回 None。负数表示已过期。"""
    if not expiry:
        return None
    today = today or date.today()
    return (expiry - today).days


def effective_expiry(
    expiry_date: Optional[date],
    opened_date: Optional[date],
    days_after_open: Optional[int],
    open_state: str = "unopened",
) -> Optional[date]:
    """考虑开封后有效期的实际过期日。

    有些药品（如碘伏、眼药水、糖浆）开封后只在限定天数内可用，
    因此实际过期日 = min(瓶身有效期, 开封日期 + 开封后可保存天数)。
    """
    candidates = []
    if expiry_date:
        candidates.append(expiry_date)
    if open_state == "opened" and opened_date and days_after_open:
        candidates.append(opened_date + timedelta(days=days_after_open))
    if not candidates:
        return None
    return min(candidates)


def status_of(days: Optional[int], threshold: int = 60) -> str:
    """根据剩余天数返回状态：expired / expiring / normal / unknown。"""
    if days is None:
        return "unknown"
    if days < 0:
        return "expired"
    if days <= threshold:
        return "expiring"
    return "normal"

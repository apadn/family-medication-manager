"""过期提醒定时任务（APScheduler）。"""
import json
import logging
from datetime import date

from apscheduler.schedulers.background import BackgroundScheduler

from ..database import SessionLocal
from ..models import Medication
from . import notifier, settings_store
from .expiry import days_left

logger = logging.getLogger("scheduler")
_scheduler: BackgroundScheduler | None = None


def run_expiry_check() -> dict:
    """检查所有临期/过期药品并按提醒阈值推送；返回统计信息。"""
    db = SessionLocal()
    pushed = 0
    try:
        settings = settings_store.load_settings(db)
        levels = settings_store.reminder_levels(db)
        if not settings.notify_enabled or not levels:
            return {"checked": 0, "pushed": 0, "message": "通知未启用或未配置提醒阈值"}

        today = date.today()
        meds = db.query(Medication).filter(Medication.expiry_date.isnot(None)).all()
        for med in meds:
            dl = days_left(med.expiry_date, today)
            if dl is None:
                continue
            # 已过期：每天提醒一次（用 -1 标记）
            matched_level = None
            if dl < 0:
                matched_level = -1
            else:
                for lv in levels:  # 降序，先命中较大的阈值
                    if dl <= lv:
                        matched_level = lv
                        break
            if matched_level is None:
                continue

            try:
                notified = set(json.loads(med.notified_levels or "[]"))
            except Exception:
                notified = set()
            if matched_level in notified:
                continue

            if dl < 0:
                title = "药品已过期提醒"
                body = (
                    f"{med.name} 已过期 {abs(dl)} 天\n"
                    f"规格：{med.specification or '—'}\n"
                    f"数量：{med.quantity}\n"
                    f"过期日期：{med.expiry_date}"
                )
            else:
                title = f"药品临期提醒（剩余 {dl} 天）"
                body = (
                    f"{med.name} 还有 {dl} 天过期\n"
                    f"规格：{med.specification or '—'}\n"
                    f"数量：{med.quantity}\n"
                    f"有效期至：{med.expiry_date}"
                )

            sent = notifier.dispatch(settings, title, body)
            if sent:
                notified.add(matched_level)
                med.notified_levels = json.dumps(sorted(notified))
                pushed += 1
                logger.info("已推送 %s 的临期提醒到 %s", med.name, sent)
        db.commit()
        return {"checked": len(meds), "pushed": pushed}
    finally:
        db.close()


def start_scheduler():
    """启动后台定时任务：每天 09:00 检查一次临期药品。"""
    global _scheduler
    if _scheduler is not None:
        return _scheduler
    _scheduler = BackgroundScheduler(timezone="Asia/Shanghai")
    _scheduler.add_job(
        run_expiry_check,
        trigger="cron",
        hour=9,
        minute=0,
        id="daily_expiry_check",
        replace_existing=True,
    )
    _scheduler.start()
    logger.info("过期提醒定时任务已启动（每天 09:00）")
    return _scheduler


def shutdown_scheduler():
    global _scheduler
    if _scheduler is not None:
        _scheduler.shutdown(wait=False)
        _scheduler = None

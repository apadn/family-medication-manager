"""通知服务：Bark、Webhook。"""
import logging
from typing import List

import requests

logger = logging.getLogger("notifier")


def send_bark(server: str, key: str, title: str, body: str) -> bool:
    if not key:
        return False
    server = (server or "https://api.day.app").rstrip("/")
    url = f"{server}/{key}"
    try:
        resp = requests.post(
            url,
            json={"title": title, "body": body, "group": "家庭药品管理", "icon": ""},
            timeout=8,
        )
        resp.raise_for_status()
        return True
    except Exception as exc:  # noqa: BLE001
        logger.warning("Bark 通知发送失败: %s", exc)
        return False


def send_webhook(url: str, title: str, body: str) -> bool:
    if not url:
        return False
    try:
        resp = requests.post(
            url,
            json={"title": title, "body": body, "content": body, "msgtype": "text"},
            timeout=8,
        )
        resp.raise_for_status()
        return True
    except Exception as exc:  # noqa: BLE001
        logger.warning("Webhook 通知发送失败: %s", exc)
        return False


def dispatch(settings, title: str, body: str) -> List[str]:
    """根据设置发送到所有已启用的渠道，返回成功的渠道名。"""
    if not settings.notify_enabled:
        return []
    sent: List[str] = []
    if settings.bark_enabled and settings.bark_key:
        if send_bark(settings.bark_server, settings.bark_key, title, body):
            sent.append("bark")
    if settings.webhook_enabled and settings.webhook_url:
        if send_webhook(settings.webhook_url, title, body):
            sent.append("webhook")
    return sent

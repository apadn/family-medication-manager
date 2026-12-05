"""内置药品条码库：4.7 万条 69 码，离线即时查询。

数据来源是公开整理的药品条码数据集（`app/data/drug_barcodes.csv.gz`），
字段有通用名（含商品名）、注册规格、生产企业、批准文号、剂型、处方药标记、适应症。
整个文件 2.3MB，解析后常驻内存，查询是字典命中，不联网、不占配额。

首次查询时才加载，避免用户不开扫码也要付这份内存。
"""
import csv
import gzip
import io
import os
import threading
from typing import Optional

_CSV_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "drug_barcodes.csv.gz"
)

_lock = threading.Lock()
_index: Optional[dict] = None
_loaded = False


def _load() -> dict:
    global _index, _loaded
    if _loaded:
        return _index or {}
    with _lock:
        if _loaded:
            return _index or {}
        index = {}
        try:
            with gzip.open(_CSV_PATH, "rb") as raw:
                reader = csv.DictReader(io.TextIOWrapper(raw, encoding="utf-8"))
                for row in reader:
                    code = (row.get("barcode") or "").strip()
                    if code:
                        index[code] = row
        except Exception:
            index = {}
        _index = index
        _loaded = True
    return _index


def _candidates(code: str) -> list:
    """同一个码可能以 EAN-13 / UPC-12 / GTIN-14 三种形态出现，都试一遍。"""
    code = (code or "").strip()
    if not code or not code.isdigit():
        return []
    out = [code]
    stripped = code.lstrip("0")
    if stripped and stripped not in out:
        out.append(stripped)
    if len(stripped) == 12:
        out.append("0" + stripped)
    if len(stripped) == 13:
        out.append("0" + stripped)
    return out


def lookup(code: str) -> Optional[dict]:
    """按条码查一条记录，查不到返回 None。"""
    index = _load()
    if not index:
        return None
    for candidate in _candidates(code):
        row = index.get(candidate)
        if row:
            return row
    return None


def count() -> int:
    return len(_load())

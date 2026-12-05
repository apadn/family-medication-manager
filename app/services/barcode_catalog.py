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
import re
import threading
from typing import Optional

_CSV_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "drug_barcodes.csv.gz"
)

_lock = threading.Lock()
_index: Optional[dict] = None
_loaded = False
_common_cache: dict = {}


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


def search(keyword: str, limit: int = 8) -> list:
    """按药名模糊搜索，给「扫到了但库里没这个码」的场景兜底。

    以短名优先（“布洛芬缓释胶囊”比“布洛芬缓释胶囊(XX牌)”更像用户要的），
    同名同规格只留一条，避免一屏全是不同批号的重复项。
    """
    text = (keyword or "").strip()
    if not text:
        return []
    index = _load()
    if not index:
        return []

    needle = text.lower()
    hits = []
    for code, row in index.items():
        name = (row.get("name") or "").strip()
        if not name:
            continue
        low = name.lower()
        if needle in low:
            hits.append((0 if low.startswith(needle) else 1, len(name), code, row))
            if len(hits) > 4000:      # 关键词太宽泛时先收住，排序后再截断
                break

    hits.sort(key=lambda item: (item[0], item[1]))
    out = []
    seen = set()
    for _, _, code, row in hits:
        name = (row.get("name") or "").strip()
        spec = (row.get("spec") or "").strip()
        key = (name, spec)
        if key in seen:
            continue
        seen.add(key)
        out.append(
            {
                "barcode": code,
                "name": name,
                "spec": spec,
                "manufacturer": (row.get("manufacturer") or "").strip(),
                "approval": (row.get("approval") or "").strip(),
            }
        )
        if len(out) >= max(1, limit):
            break
    return out


def count() -> int:
    return len(_load())


# 常见药按用途分组：扫到库里没有的码时，让人不必手打药名也能选到常用品种。
# 关键词都是库里的通用名，取每组前几条不同厂家的记录。
COMMON_GROUPS = (
    (
        "hypertension",
        "降压药",
        ("苯磺酸氨氯地平片", "硝苯地平控释片", "硝苯地平缓释片", "厄贝沙坦片", "缬沙坦胶囊",
         "氯沙坦钾片", "替米沙坦片", "酒石酸美托洛尔片", "富马酸比索洛尔片", "培哚普利片", "吲达帕胺片"),
    ),
    (
        "cold",
        "感冒药",
        ("感冒灵颗粒", "复方氨酚烷胺胶囊", "氨咖黄敏胶囊", "连花清瘟胶囊", "双黄连口服液",
         "抗病毒口服液", "维C银翘片", "氨酚黄那敏颗粒"),
    ),
    (
        "fever",
        "退烧止痛",
        ("布洛芬缓释胶囊", "布洛芬混悬液", "对乙酰氨基酚片", "阿司匹林肠溶片", "双氯芬酸钠缓释片"),
    ),
    (
        "cough",
        "止咳化痰",
        ("盐酸氨溴索口服溶液", "氢溴酸右美沙芬口服液", "川贝枇杷糖浆", "急支糖浆", "肺力咳合剂"),
    ),
    (
        "stomach",
        "肠胃药",
        ("蒙脱石散", "奥美拉唑肠溶胶囊", "铝碳酸镁咀嚼片", "双歧杆菌三联活菌胶囊", "多潘立酮片"),
    ),
    (
        "allergy",
        "抗过敏",
        ("氯雷他定片", "盐酸西替利嗪片", "依巴斯汀片"),
    ),
)


def common_groups(per_group: int = 6) -> list:
    """按用途分组返回常见药，每组若干条，供未命中时点选。"""
    cache_key = max(1, per_group)
    if cache_key in _common_cache:
        return _common_cache[cache_key]

    index = _load()
    if not index:
        return []

    keyword_group = {}
    keyword_rank = {}
    for gi, (_, _, keywords) in enumerate(COMMON_GROUPS):
        for rank, kw in enumerate(keywords):
            keyword_group[kw] = gi
            keyword_rank[kw] = rank
    ordered = sorted(keyword_group, key=len, reverse=True)

    buckets = [[] for _ in COMMON_GROUPS]
    for code, row in index.items():
        name = (row.get("name") or "").strip()
        if not name:
            continue
        for kw in ordered:
            if kw in name:
                gi = keyword_group[kw]
                buckets[gi].append((keyword_rank[kw], len(name), code, row))
                break

    out = []
    limit = max(1, per_group)
    for gi, (gid, label, _) in enumerate(COMMON_GROUPS):
        buckets[gi].sort(key=lambda item: (item[0], item[1]))
        items = []
        seen = set()
        for _, _, code, row in buckets[gi]:
            name = (row.get("name") or "").strip()
            # 同一通用名只留一条，让一组里能看到几个不同品种
            generic = re.sub(r"[（(].*?[)）]", "", name).strip()
            if generic in seen:
                continue
            seen.add(generic)
            items.append(
                {
                    "barcode": code,
                    "name": name,
                    "spec": (row.get("spec") or "").strip(),
                    "manufacturer": (row.get("manufacturer") or "").strip(),
                    "approval": (row.get("approval") or "").strip(),
                }
            )
            if len(items) >= limit:
                break
        out.append({"id": gid, "name": label, "items": items})
    _common_cache[cache_key] = out
    return out

"""药品信息查询服务。

查询优先级：
1. 若设置了外部药品查询 API（drug_lookup_api），优先联网查询；
   支持 GET，模板中的 {code} / {name} 会被替换。
2. 回退到内置药品库（app/data/drugs_db.json），主要覆盖常见药品的名称检索与演示条码。
3. 都没有命中则返回 found=False，由前端引导用户手动录入。
"""
import json
import os
from datetime import date
from typing import Optional

import requests

from ..schemas import LookupResult

_BUILTIN_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "drugs_db.json")
_builtin_cache: Optional[list] = None


def _load_builtin() -> list:
    global _builtin_cache
    if _builtin_cache is None:
        try:
            with open(_BUILTIN_PATH, "r", encoding="utf-8") as f:
                _builtin_cache = json.load(f)
        except Exception:
            _builtin_cache = []
    return _builtin_cache


def _parse_date(value) -> Optional[date]:
    if not value:
        return None
    if isinstance(value, date):
        return value
    text = str(value).strip().replace("/", "-").replace(".", "-")
    for fmt in ("%Y-%m-%d", "%Y-%m", "%Y%m%d"):
        try:
            from datetime import datetime
            dt = datetime.strptime(text, fmt)
            return dt.date()
        except ValueError:
            continue
    return None


# 外部 API 返回字段的候选名，做宽松映射
_FIELD_ALIASES = {
    "name": ["name", "drug_name", "drugName", "goods_name", "goodsName", "title", "药品名称", "通用名"],
    "specification": ["specification", "spec", "规格", "规格型号", "package"],
    "manufacturer": ["manufacturer", "factory", "producer", "company", "生产厂家", "生产厂商", "厂家"],
    "image_url": ["image_url", "image", "img", "picture", "pic", "图片", "药品图片"],
    "production_date": ["production_date", "produced_date", "prod_date", "生产日期"],
    "expiry_date": ["expiry_date", "expire_date", "exp_date", "有效期", "过期日期", "有效期至"],
    "source_channel": ["source", "channel", "来源", "药品来源"],
    "remark": ["remark", "note", "description", "备注", "说明"],
}


def _pick(data: dict, key: str) -> str:
    for alias in _FIELD_ALIASES.get(key, []):
        if alias in data and data[alias]:
            return str(data[alias])
    return ""


def _from_external(api_template: str, code: str = "", name: str = "") -> Optional[LookupResult]:
    if not api_template:
        return None
    url = api_template.replace("{code}", requests.utils.quote(code or "")).replace(
        "{name}", requests.utils.quote(name or "")
    )
    try:
        resp = requests.get(url, timeout=8)
        resp.raise_for_status()
        payload = resp.json()
    except Exception:
        return None

    # 兼容 {data:{...}}、{result:{...}} 或直接 {...}
    obj = payload
    for wrapper in ("data", "result", "item"):
        if isinstance(obj, dict) and isinstance(obj.get(wrapper), dict):
            obj = obj[wrapper]
            break
    if isinstance(obj, list):
        obj = obj[0] if obj else {}
    if not isinstance(obj, dict) or not obj:
        return None

    name_val = _pick(obj, "name")
    if not name_val and not _pick(obj, "specification"):
        return None
    return LookupResult(
        found=True,
        source="external",
        name=name_val or name,
        barcode=code if code.isdigit() else "",
        trace_code=code if not code.isdigit() else "",
        specification=_pick(obj, "specification"),
        manufacturer=_pick(obj, "manufacturer"),
        source_channel=_pick(obj, "source_channel"),
        production_date=_parse_date(_pick(obj, "production_date")),
        expiry_date=_parse_date(_pick(obj, "expiry_date")),
        image_url=_pick(obj, "image_url"),
        remark=_pick(obj, "remark"),
        message="已从外部药品数据库获取",
    )


def _from_builtin_by_code(code: str) -> Optional[dict]:
    for drug in _load_builtin():
        codes = [str(c) for c in drug.get("barcodes", [])]
        if code in codes:
            return drug
    return None


def _from_builtin_by_name(name: str) -> Optional[dict]:
    if not name:
        return None
    key = name.strip()
    # 先精确
    for drug in _load_builtin():
        if drug.get("name") == key:
            return drug
    # 再模糊（包含）
    for drug in _load_builtin():
        if key and key in drug.get("name", ""):
            return drug
    return None


def _builtin_to_result(drug: dict, code: str = "", name: str = "") -> LookupResult:
    return LookupResult(
        found=True,
        source="builtin",
        name=drug.get("name", name),
        barcode=code if code.isdigit() else "",
        trace_code=code if not code.isdigit() else "",
        specification=drug.get("specification", ""),
        manufacturer=drug.get("manufacturer", ""),
        source_channel=drug.get("channel", ""),
        production_date=None,
        expiry_date=None,
        image_url=drug.get("image_url", ""),
        remark=drug.get("remark", ""),
        days_after_open=drug.get("days_after_open"),
        message="已从内置药品库获取",
    )


def _first(value) -> str:
    """OpenFDA 的字段多为列表，取第一个非空值。"""
    if isinstance(value, list):
        return str(value[0]) if value else ""
    return str(value) if value else ""


def _from_openfda(name: str) -> Optional[LookupResult]:
    """内置公益免费源：美国 FDA OpenFDA 公开药品数据库。

    - 完全免费、无需 key，但只收录美国上市药品，对进口药/英文名有效；
    - 只按名称查询，且名称需含英文字母（纯中文名查不到，直接跳过）；
    - 网络不稳定时静默失败并回退，保证不拖慢整体查询。
    """
    import re

    if not name or not re.search(r"[A-Za-z]", name):
        return None
    q = name.strip().replace('"', "")
    url = "https://api.fda.gov/drug/label.json"
    params = {"search": f'openfda.brand_name:"{q}" OR openfda.generic_name:"{q}"', "limit": 1}
    try:
        resp = requests.get(
            url, params=params, timeout=6, headers={"User-Agent": "family-med-manager/1.0"}
        )
        if resp.status_code != 200:
            return None
        data = resp.json()
    except Exception:
        return None

    results = data.get("results") or []
    if not results:
        return None
    item = results[0]
    of = item.get("openfda", {}) or {}
    brand = _first(of.get("brand_name"))
    generic = _first(of.get("generic_name"))
    name_val = brand or generic or name
    manufacturer = _first(of.get("manufacturer_name"))
    dosage_form = _first(of.get("dosage_form"))
    active = _first(item.get("active_ingredient"))
    remark = _first(item.get("description")) or active
    if remark and len(remark) > 300:
        remark = remark[:300].rstrip() + "…"
    return LookupResult(
        found=True,
        source="openfda",
        name=name_val,
        barcode="",
        trace_code="",
        specification=dosage_form,
        manufacturer=manufacturer,
        source_channel="",
        production_date=None,
        expiry_date=None,
        image_url="",
        remark=remark,
        message="已从 OpenFDA 公开药品库（美国上市药品）获取",
    )


def lookup(
    code: str = "",
    name: str = "",
    api_template: str = "",
    openfda_enabled: bool = True,
) -> LookupResult:
    """综合查询链：外部自定义 API -> 内置离线库 -> OpenFDA 免费公开库。"""
    code = (code or "").strip()
    name = (name or "").strip()

    # 1. 用户自定义外部 API（用户明确配置，优先级最高）
    if api_template:
        ext = _from_external(api_template, code=code, name=name)
        if ext:
            return ext

    # 2. 内置离线库（本地、快、对常见药品/中文名命中率高）
    if code:
        drug = _from_builtin_by_code(code)
        if drug:
            return _builtin_to_result(drug, code=code)

    if name:
        drug = _from_builtin_by_name(name)
        if drug:
            return _builtin_to_result(drug, name=name)

    # 3. OpenFDA 公益免费源（补充进口药/英文名）
    if openfda_enabled and name:
        of = _from_openfda(name)
        if of:
            return of

    return LookupResult(
        found=False,
        source="none",
        name=name,
        barcode=code if code.isdigit() else "",
        trace_code=code if code and not code.isdigit() else "",
        message="未查询到该药品信息，可手动补充",
    )

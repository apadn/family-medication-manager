"""药品信息查询服务。

查询优先级：
1. 药箱历史（在 routers/lookup.py 里先查）：同一个码扫过一次，下次直接带出名称、规格、厂家。
2. 若设置了外部药品查询 API（drug_lookup_api），优先联网查询；
   支持 GET，模板中的 {code} / {name} 会被替换。
3. 回退到内置药品库（app/data/drugs_db.json），覆盖常见药品的名称检索。
4. 都没有命中则返回 found=False，由前端引导用户手动录入。

扫到的原始串会先做归一化：GS1 码（DataMatrix/QR）能解析出 GTIN、有效期、批号，
普通条形码与 20 位药品追溯码按长度区分，分别落到 barcode / trace_code 字段。
"""
import json
import os
import re
from datetime import date, datetime
from typing import Optional

import requests

from ..schemas import LookupResult

_BUILTIN_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "drugs_db.json")
_builtin_cache: Optional[list] = None

# GS1 应用标识符：定长与变长
_GS1_FIXED = {"01": 14, "02": 14, "11": 6, "13": 6, "15": 6, "17": 6, "20": 2}
_GS1_VARIABLE = {"10", "21", "30", "37"}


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
            dt = datetime.strptime(text, fmt)
            return dt.date()
        except ValueError:
            continue
    return None


def classify_code(code: str) -> str:
    """区分条形码与追溯码。

    - 8 / 12 / 13 / 14 位纯数字：EAN-8、UPC-A、EAN-13、GTIN-14，属于商品条形码；
    - 20 位纯数字（以及更长）：药品追溯码 / 电子监管码；
    - 含字母的串：按追溯码处理。
    """
    text = (code or "").strip()
    if not text:
        return ""
    if text.isdigit():
        if len(text) in (8, 12, 13, 14):
            return "barcode"
        return "trace" if len(text) >= 16 else "barcode"
    return "trace"


def parse_gs1(text: str) -> dict:
    """解析 GS1 元素串，返回 {AI: 值}。

    药盒上的 DataMatrix / 二维码常带 01(GTIN)、17(有效期)、10(批号)，
    原始串形如 01069012345678901725123110ABC123，字段间可能夹着 GS(\\x1d)。
    """
    raw = (text or "").strip()
    if raw.startswith("]") and len(raw) > 3:      # 去掉 ]d2 / ]Q3 / ]C1 这类符号标识
        raw = raw[3:]
    if len(raw) < 16 or not raw[:2].isdigit():
        return {}

    out = {}
    i = 0
    while i < len(raw):
        if raw[i] == "\x1d":
            i += 1
            continue
        ai = raw[i:i + 2]
        if len(ai) < 2 or not ai.isdigit():
            break
        if ai in _GS1_FIXED:
            length = _GS1_FIXED[ai]
            value = raw[i + 2:i + 2 + length]
            if len(value) < length:
                break
            out[ai] = value
            i += 2 + length
        elif ai in _GS1_VARIABLE:
            end = raw.find("\x1d", i + 2)
            if end == -1:
                end = len(raw)
            out[ai] = raw[i + 2:end]
            i = end
        else:
            break

    return out if out.get("01") else {}


def _gs1_expiry(value: str) -> Optional[date]:
    if not value or len(value) != 6 or not value.isdigit():
        return None
    year = int(value[:2])
    try:
        return date((2000 if year < 50 else 1900) + year, int(value[2:4]), int(value[4:6]))
    except ValueError:
        return None


def _strip_gs1_parens(text: str) -> str:
    """去掉 GS1 人眼可读的括号，形如 (01)0690…(17)270331(10)B01。"""
    if "(" not in text or ")" not in text:
        return text
    return re.sub(r"[()]", "", text)


def _merged_parts(text: str) -> tuple:
    """从合并码或带参数的二维码里抽出商品条码与 20 位追溯码。

    药盒上「三码合一」时，扫出来可能是 6901234567890 与 8123… 拼在一起，
    也可能是一段带 ?code= 的网址。能捞到 69 开头的 13 位就按商品条码查。
    """
    barcode = ""
    trace = ""
    found = re.search(r"(?<!\d)(69\d{11})(?!\d)", text)
    if found:
        barcode = found.group(1)
    serial = re.search(r"(?<!\d)(\d{20})(?!\d)", text)
    if serial:
        trace = serial.group(1)
    return barcode, trace


def normalize_code(code: str) -> dict:
    """把扫到的原始串拆成条码 / 追溯码 / 有效期 / 批号。"""
    raw = (code or "").strip()
    parsed = {"barcode": "", "trace": "", "expiry": None, "batch": ""}
    if not raw:
        return parsed

    gs1 = parse_gs1(_strip_gs1_parens(raw))
    if gs1:
        gtin = gs1.get("01", "")
        parsed["barcode"] = gtin.lstrip("0") or gtin
        parsed["expiry"] = _gs1_expiry(gs1.get("17", ""))
        parsed["batch"] = gs1.get("10", "")
        # 序列号（21）就是这一盒的追溯码，留着能区分同批不同盒
        parsed["trace"] = gs1.get("21", "")
        return parsed

    barcode, trace = _merged_parts(raw)
    if barcode:
        parsed["barcode"] = barcode
        parsed["trace"] = trace
        return parsed

    if trace:
        parsed["trace"] = trace
        return parsed

    if classify_code(raw) == "barcode":
        parsed["barcode"] = raw
    else:
        parsed["trace"] = raw
    return parsed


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


def _builtin_to_result(drug: dict, name: str = "") -> LookupResult:
    return LookupResult(
        found=True,
        source="builtin",
        name=drug.get("name", name),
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


def _from_catalog(code: str) -> Optional[LookupResult]:
    """内置药品条码库（4.7 万条 69 码），离线即时命中。"""
    from . import barcode_catalog

    row = barcode_catalog.lookup(code)
    if not row:
        return None

    approval = (row.get("approval") or "").strip()
    if approval and not approval.startswith("国药准字"):
        approval = "国药准字" + approval

    notes = []
    if approval:
        notes.append(approval)
    form = (row.get("form") or "").strip()
    if form:
        notes.append(form)
    if (row.get("otc") or "").strip() == "1":
        notes.append("处方药")
    indication = (row.get("indication") or "").strip()
    if indication:
        notes.append(indication[:24] + ("…" if len(indication) > 24 else ""))

    return LookupResult(
        found=True,
        source="catalog",
        name=(row.get("name") or "").strip(),
        specification=(row.get("spec") or "").strip(),
        manufacturer=(row.get("manufacturer") or "").strip(),
        remark=" · ".join(notes),
        message="已从内置药品条码库查到",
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


def _miss_reason(parsed: dict, raw: str) -> str:
    """没查到时，把“为什么查不到”说清楚，用户才知道下一步做什么。"""
    from . import barcode_catalog

    text = (raw or "").strip()
    if "://" in text or text.lower().startswith("www."):
        return "扫到的是网页二维码，不是药品条码，改扫包装上的条形码"
    if parsed.get("trace"):
        return (
            "扫到的是药品追溯码：它只标识这一盒，不含药名。"
            "改扫包装上的条形码（69 开头 13 位）就能带出信息；"
            "也可以按名称查一下，填过一次后同码自动带出"
        )
    total = barcode_catalog.count()
    if not total:
        return "内置条码库没有加载，镜像可能不完整；可以按名称查一下先填上"
    return f"内置条码库 {total:,} 条里没有这个码，可以按名称查一下"


def lookup(
    code: str = "",
    name: str = "",
    api_template: str = "",
    openfda_enabled: bool = True,
) -> LookupResult:
    """综合查询链：内置条码库 -> 自定义 API -> 内置离线库 -> OpenFDA。"""
    code = (code or "").strip()
    name = (name or "").strip()
    parsed = normalize_code(code)
    barcode = parsed["barcode"]
    trace = parsed["trace"]

    result: Optional[LookupResult] = None

    # 1. 内置药品条码库（4.7 万条，离线即时命中，不联网）
    if barcode:
        result = _from_catalog(barcode)

    # 2. 用户自定义外部 API（没本地数据时再联网）
    if result is None and api_template:
        result = _from_external(api_template, code=code, name=name)

    # 3. 内置离线库（本地、快、对常见药品/中文名命中率高）
    if result is None and (barcode or trace):
        drug = _from_builtin_by_code(barcode or trace) or _from_builtin_by_code(code)
        if drug:
            result = _builtin_to_result(drug)

    if result is None and name:
        drug = _from_builtin_by_name(name)
        if drug:
            result = _builtin_to_result(drug, name=name)

    # 4. OpenFDA 公益免费源（补充进口药/英文名）
    if result is None and openfda_enabled and name:
        result = _from_openfda(name)

    if result is None:
        result = LookupResult(
            found=False,
            source="none",
            name=name,
            message=_miss_reason(parsed, code),
        )

    # 统一用归一化后的码回填，避免把 20 位追溯码塞进条形码字段
    result.barcode = barcode
    result.trace_code = trace
    result.code_type = "barcode" if barcode else ("trace" if trace else "")
    if not result.batch_no:
        result.batch_no = parsed["batch"]
    if not result.expiry_date:
        result.expiry_date = parsed["expiry"]
    return result

"""药箱数据的 CSV 导入导出。

导出的表格就是一份能直接用 Excel /  Numbers / WPS 打开的普通 CSV：
首行中文表头，一药一盒一行。导入时同时认中文表头与英文字段名，
日期接受 2025-01-10、2025/1/10、20250110 等常见写法。
"""
import calendar
import csv
import io
import re
from datetime import date, datetime
from typing import List, Optional, Tuple

from .expiry import expiry_from_shelf_life, shelf_life_months as derive_months

# 导出列：顺序固定，表头用中文。导入按表头名匹配，顺序随意
COLUMNS: List[Tuple[str, str]] = [
    ("药品名称", "name"),
    ("规格", "specification"),
    ("生产厂家", "manufacturer"),
    ("来源", "source"),
    ("商品条码", "barcode"),
    ("追溯码", "trace_code"),
    ("生产日期", "production_date"),
    ("保质期(月)", "shelf_life_months"),
    ("有效期至", "expiry_date"),
    ("库存数量", "quantity"),
    ("开封状态", "open_state"),
    ("开封日期", "opened_date"),
    ("开封后可用天数", "days_after_open"),
    ("备注", "remark"),
    ("图片", "image_url"),
    ("添加时间", "added_at"),
]

# 导入时认的别名，全部小写比较
ALIASES = {
    "name": {"药品名称", "药名", "名称", "药名名称", "name", "drug_name", "drugname"},
    "specification": {"规格", "规格型号", "specification", "spec"},
    "manufacturer": {"生产厂家", "厂家", "生产企业", "manufacturer", "maker", "factory"},
    "source": {"来源", "购买渠道", "渠道", "source"},
    "barcode": {"商品条码", "条形码", "条码", "barcode", "ean", "gtin"},
    "trace_code": {"追溯码", "药品追溯码", "电子监管码", "trace_code", "tracecode", "trace"},
    "production_date": {"生产日期", "生产时间", "production_date", "production"},
    "shelf_life_months": {"保质期(月)", "保质期", "保质期月数", "有效期(月)", "shelf_life_months", "shelf_life", "shelflife"},
    "expiry_date": {"有效期至", "有效期", "失效日期", "到期日", "expiry_date", "expiry", "expire_date"},
    "quantity": {"库存数量", "数量", "库存", "quantity", "qty", "count"},
    "open_state": {"开封状态", "状态", "open_state", "state"},
    "opened_date": {"开封日期", "开封时间", "opened_date"},
    "days_after_open": {"开封后可用天数", "开封后天数", "开封后有效天数", "days_after_open"},
    "remark": {"备注", "说明", "remark", "note", "comment"},
    "image_url": {"图片", "图片地址", "image_url", "image"},
    "added_at": {"添加时间", "录入时间", "added_at"},
}

OPEN_STATE_TEXT = {"unopened": "未开封", "opened": "已开封", "finished": "已用完"}
OPEN_STATE_ALIASES = {
    "未开封": "unopened", "未开": "unopened", "全新": "unopened", "unopened": "unopened",
    "已开封": "opened", "开封": "opened", "使用中": "opened", "opened": "opened",
    "已用完": "finished", "用完": "finished", "已吃完": "finished", "finished": "finished",
}

_HEADER_INDEX = {name.lower(): field for field, names in ALIASES.items() for name in names}

# Excel 把长数字转成科学计数法后无法还原，遇到就明确报错而不是塞个错码进去
_SCI_RE = re.compile(r"^[+-]?\d(?:\.\d+)?[eE]\+?\d+$")


class ImportError_(Exception):
    """整份文件无法解析（例如缺表头）。"""


def _fmt(value) -> str:
    if value is None:
        return ""
    if isinstance(value, datetime):
        return value.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, date):
        return value.strftime("%Y-%m-%d")
    return str(value)


def build_csv(rows) -> bytes:
    """rows 为 Medication 实例；输出带 BOM 的 UTF-8，Excel 打开不乱码。"""
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\r\n")
    writer.writerow([header for header, _ in COLUMNS])
    for med in rows:
        line = []
        for _, field in COLUMNS:
            if field == "open_state":
                line.append(OPEN_STATE_TEXT.get(getattr(med, field, ""), "未开封"))
            else:
                line.append(_fmt(getattr(med, field, None)))
        writer.writerow(line)
    return ("\ufeff" + buf.getvalue()).encode("utf-8")


def build_template() -> bytes:
    """一份只含表头与两行示例的模板，供用户照着填。"""
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\r\n")
    writer.writerow([header for header, _ in COLUMNS])
    writer.writerow([
        "苯磺酸氨氯地平片", "5mg*28片", "辉瑞制药", "医院", "6902401045076", "",
        "2025-03-10", "36", "2028-03-10", "1", "未开封", "", "", "每日一次，每次一片", "", "",
    ])
    writer.writerow([
        "布洛芬缓释胶囊", "0.3g*20粒", "中美史克", "药店", "", "81234567890123456789",
        "2024-06-01", "24", "2026-06-01", "2", "已开封", "2026-11-20", "30", "", "", "",
    ])
    return ("\ufeff" + buf.getvalue()).encode("utf-8")


def _decode(raw: bytes) -> str:
    for enc in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    raise ImportError_("文件编码无法识别，请另存为 UTF-8 或 ANSI 编码的 CSV")


def _sniff(text: str) -> str:
    first = text.splitlines()[0] if text.splitlines() else ""
    counts = {",": first.count(","), ";": first.count(";"), "\t": first.count("\t")}
    best = max(counts, key=lambda k: counts[k])
    return best if counts[best] else ","


_DATE_SEP_RE = re.compile(r"[./年月\-]")
_EXCEL_EPOCH = date(1899, 12, 30)


def parse_date(value: str) -> Optional[date]:
    """尽量宽容地解析日期；空值返回 None，认不出抛 ValueError。"""
    text = (value or "").strip().replace("　", " ")
    if not text:
        return None
    # 去掉时间部分与「日」字
    text = text.split(" ")[0].split("T")[0].rstrip("日")
    # 2027 年 1 月这种只有年月，按该月最后一天算到期
    m = re.fullmatch(r"(\d{4})\s*[年./\-]\s*(\d{1,2})\s*月?", text)
    if m:
        year, month = int(m.group(1)), int(m.group(2))
        if not 1 <= month <= 12:
            raise ValueError(f"月份不合法：{value}")
        return date(year, month, calendar.monthrange(year, month)[1])
    if re.fullmatch(r"\d{8}", text):
        try:
            return date(int(text[:4]), int(text[4:6]), int(text[6:]))
        except ValueError:
            raise ValueError(f"日期不合法：{value}")
    if re.fullmatch(r"\d{5}(\.\d+)?", text):
        # Excel 日期序列号（如 45726）
        return date.fromordinal(_EXCEL_EPOCH.toordinal() + int(float(text)))
    parts = [p for p in _DATE_SEP_RE.split(text) if p != ""]
    if len(parts) == 3:
        year, month, day = (int(p) for p in parts)
        if year < 100:
            year += 2000
        try:
            return date(year, month, day)
        except ValueError:
            raise ValueError(f"日期不合法：{value}")
    raise ValueError(f"日期格式认不出：{value}")


def _clean(value) -> str:
    if value is None:
        return ""
    return str(value).replace("\u200b", "").strip()


def _clean_code(value: str, label: str) -> str:
    text = re.sub(r"\s+", "", value or "")
    if _SCI_RE.fullmatch(text):
        raise ValueError(f"{label}被 Excel 转成了科学计数法，请先把该列设为文本再导出")
    return text


def _to_int(value: str, label: str) -> Optional[int]:
    text = _clean(value).replace("片", "").replace("盒", "").replace("袋", "")
    if not text:
        return None
    try:
        return int(float(text))
    except ValueError:
        raise ValueError(f"{label}不是数字：{value}")


def parse_csv(raw: bytes) -> Tuple[List[dict], List[dict], int]:
    """解析为待入库的字段字典。

    返回 (rows, errors, total)。单行有问题只记错误，不影响其他行入库。
    """
    if len(raw) > 5 * 1024 * 1024:
        raise ImportError_("文件超过 5MB，请拆分后再导入")
    text = _decode(raw)
    if not text.strip():
        raise ImportError_("文件是空的")

    reader = csv.reader(io.StringIO(text), delimiter=_sniff(text))
    records = [r for r in reader if any(_clean(c) for c in r)]
    if not records:
        raise ImportError_("文件里没有数据行")

    header = records[0]
    mapping = {}
    for idx, cell in enumerate(header):
        field = _HEADER_INDEX.get(_clean(cell).lower())
        if field and field not in mapping:
            mapping[field] = idx
    if "name" not in mapping:
        raise ImportError_("第一行需要是表头，且至少包含「药品名称」这一列")

    rows: List[dict] = []
    errors: List[dict] = []
    for line_no, record in enumerate(records[1:], start=2):
        get = lambda field: _clean(record[mapping[field]]) if field in mapping and mapping[field] < len(record) else ""
        try:
            name = get("name")
            if not name:
                raise ValueError("药品名称为空")
            production = parse_date(get("production_date"))
            expiry = parse_date(get("expiry_date"))
            months = _to_int(get("shelf_life_months"), "保质期")
            quantity = _to_int(get("quantity"), "库存数量")
            days_open = _to_int(get("days_after_open"), "开封后可用天数")
            if months is not None and months <= 0:
                months = None
            if expiry and not months and production:
                months = derive_months(production, expiry)
            elif months and not expiry:
                expiry = expiry_from_shelf_life(production, months)
            if quantity is None:
                quantity = 1
            state_text = get("open_state")
            if not state_text:
                state = "unopened"
            elif state_text.lower() in OPEN_STATE_ALIASES:
                state = OPEN_STATE_ALIASES[state_text.lower()]
            elif state_text in OPEN_STATE_ALIASES:
                state = OPEN_STATE_ALIASES[state_text]
            else:
                raise ValueError(f"开封状态认不出：{state_text}")

            added = None
            if get("added_at"):
                try:
                    added = datetime.fromisoformat(get("added_at").replace("/", "-"))
                except ValueError:
                    added = None

            rows.append({
                "name": name,
                "specification": get("specification"),
                "manufacturer": get("manufacturer"),
                "source": get("source"),
                "barcode": _clean_code(get("barcode"), "商品条码"),
                "trace_code": _clean_code(get("trace_code"), "追溯码"),
                "production_date": production,
                "shelf_life_months": months,
                "expiry_date": expiry,
                "quantity": max(0, quantity),
                "open_state": state,
                "opened_date": parse_date(get("opened_date")),
                "days_after_open": days_open if (days_open or 0) > 0 else None,
                "remark": get("remark"),
                "image_url": get("image_url"),
                "added_at": added,
            })
        except ValueError as exc:
            errors.append({"row": line_no, "message": str(exc)})
    return rows, errors, len(records) - 1


def dedup_key(row: dict) -> tuple:
    """判断「同一盒」：优先追溯码，其次条码 + 生产日期，都没有码时按整行内容。

    整行内容一致才算重复，改过数量、备注的行会被当成另一盒留下来。
    """
    trace = (row.get("trace_code") or "").strip()
    if trace:
        return ("trace", trace)
    barcode = (row.get("barcode") or "").strip()
    production = row.get("production_date")
    if barcode:
        return ("barcode", barcode, str(production or ""))
    return (
        "copy",
        (row.get("name") or "").strip(),
        (row.get("specification") or "").strip(),
        str(production or ""),
        str(row.get("expiry_date") or ""),
        str(row.get("shelf_life_months") or ""),
        str(row.get("quantity") or ""),
        row.get("open_state") or "",
        str(row.get("opened_date") or ""),
        str(row.get("days_after_open") or ""),
        (row.get("remark") or "").strip(),
        (row.get("image_url") or "").strip(),
    )

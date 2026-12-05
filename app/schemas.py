"""Pydantic 请求/响应模型。"""
from datetime import date, datetime
from typing import Optional

from pydantic import BaseModel, ConfigDict, Field


class MedicationBase(BaseModel):
    name: str = Field(..., description="药品名称")
    barcode: str = ""
    trace_code: str = ""
    remark: str = ""
    specification: str = ""
    manufacturer: str = ""
    source: str = ""
    production_date: Optional[date] = None
    shelf_life_months: Optional[int] = None
    expiry_date: Optional[date] = None
    quantity: int = 1
    image_url: str = ""
    open_state: str = "unopened"          # unopened / opened / finished
    opened_date: Optional[date] = None
    days_after_open: Optional[int] = None


class MedicationCreate(MedicationBase):
    pass


class MedicationUpdate(BaseModel):
    name: Optional[str] = None
    barcode: Optional[str] = None
    trace_code: Optional[str] = None
    remark: Optional[str] = None
    specification: Optional[str] = None
    manufacturer: Optional[str] = None
    source: Optional[str] = None
    production_date: Optional[date] = None
    shelf_life_months: Optional[int] = None
    expiry_date: Optional[date] = None
    quantity: Optional[int] = None
    image_url: Optional[str] = None
    open_state: Optional[str] = None
    opened_date: Optional[date] = None
    days_after_open: Optional[int] = None


class MedicationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    barcode: str = ""
    trace_code: str = ""
    remark: str = ""
    specification: str = ""
    manufacturer: str = ""
    source: str = ""
    production_date: Optional[date] = None
    shelf_life_months: Optional[int] = None
    expiry_date: Optional[date] = None
    quantity: int = 1
    image_url: str = ""
    open_state: str = "unopened"
    opened_date: Optional[date] = None
    days_after_open: Optional[int] = None
    added_at: datetime
    updated_at: datetime
    # 计算字段
    expiry_days_left: Optional[int] = None
    status: str = "unknown"      # normal / expiring / expired / finished / unknown
    effective_expiry_date: Optional[date] = None   # 实际过期日（考虑开封后）
    open_remaining_days: Optional[int] = None      # 开封后剩余天数
    same_drug_count: int = 1                       # 同款药品在药箱里的记录数（每盒一条）


class MedicationSuggestion(BaseModel):
    """手动录入时的历史药品候选：同类药沿用上次填过的信息。"""
    name: str
    specification: str = ""
    manufacturer: str = ""
    source: str = ""
    barcode: str = ""
    shelf_life_months: Optional[int] = None
    days_after_open: Optional[int] = None
    remark: str = ""
    image_url: str = ""
    same_drug_count: int = 1
    last_expiry_date: Optional[date] = None
    last_added_at: Optional[datetime] = None


class LookupResult(BaseModel):
    """药品信息查询结果（用于扫码后回填表单）。"""
    found: bool = False
    source: str = ""             # 数据来源：inventory / external / builtin / openfda / none
    code_type: str = ""          # 扫到的码属于 barcode 还是 trace
    name: str = ""
    barcode: str = ""
    trace_code: str = ""
    batch_no: str = ""           # 批号（GS1 码里带的话）
    specification: str = ""
    manufacturer: str = ""
    source_channel: str = ""     # 药品来源渠道
    production_date: Optional[date] = None
    expiry_date: Optional[date] = None
    image_url: str = ""
    remark: str = ""
    days_after_open: Optional[int] = None
    inventory_count: int = 0     # 药箱里已有的记录条数
    same_drug_count: int = 0     # 同款药品的记录数（含每一盒）
    already_saved: bool = False  # 扫到的追溯码已经在药箱里
    saved_id: Optional[int] = None
    message: str = ""


class SettingsIn(BaseModel):
    """设置项（全部可选，按需更新）。"""
    # 临期判定阈值（天）
    expiring_threshold_days: Optional[int] = None
    # 到期提醒阈值列表，逗号分隔字符串，如 "60,30,7"
    reminder_days: Optional[str] = None
    # 通知开关
    notify_enabled: Optional[bool] = None
    # Bark
    bark_enabled: Optional[bool] = None
    bark_server: Optional[str] = None
    bark_key: Optional[str] = None
    # Webhook
    webhook_enabled: Optional[bool] = None
    webhook_url: Optional[str] = None
    # 外部药品查询 API 模板，如 https://xx/api?code={code}
    drug_lookup_api: Optional[str] = None
    # 内置公益免费源：OpenFDA 开关
    openfda_enabled: Optional[bool] = None


class SettingsOut(BaseModel):
    expiring_threshold_days: int = 60
    reminder_days: str = "60,30,7"
    notify_enabled: bool = False
    bark_enabled: bool = False
    bark_server: str = "https://api.day.app"
    bark_key: str = ""
    webhook_enabled: bool = False
    webhook_url: str = ""
    drug_lookup_api: str = ""
    openfda_enabled: bool = True


class RegisterIn(BaseModel):
    username: str
    password: str


class LoginIn(BaseModel):
    username: str
    password: str


class PasswordChangeIn(BaseModel):
    old_password: str
    new_password: str


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    username: str
    created_at: Optional[datetime] = None
    last_login_at: Optional[datetime] = None

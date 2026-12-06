# 家庭药品管理系统

一个可通过 **Docker 一键部署** 的家庭药品管理网页应用：手机摄像头扫码入库、联网获取药品信息、库存与有效期管理、临期/过期智能提醒。

## 功能特性

- **账号登录**：首次访问需注册账号，未登录无法查看或修改任何药品数据；密码加盐哈希（scrypt）保存，不存明文。
- **多种入库方式**：扫描药品包装上的**追溯码 / 商品条形码**（摄像头实时识别，或拍一张照片识别），也支持手动输入编码与药品名称。
- **扫码自动填表**：GS1 码（DataMatrix / 二维码）可直接解析出 GTIN、有效期、批号；扫过的药品会记在药箱里，同一个码再扫自动带出名称、规格、厂家。同一种药的多盒各记一条，追溯码单独保存；扫到已经入库的那盒会直接定位过去，不会重复添加。
- **药品信息查询**：优先请求外部药品数据 API，回退内置常见药品库；自动回填名称、规格、生产厂家、来源、日期、图片等。手工录入时填了生产日期和保质期月数，有效期会自动算好。
- **手工录入沿用历史**：药名输入第一个字就列出药箱里已有的同类药，点一下带出规格、厂家、来源、条码、开封天数与备注；生产日期、有效期、追溯码仍按这一盒填。
- **库存管理**：直观展示每种药品的库存数量、有效期、剩余天数与剩余比例进度条，临期（默认 ≤60 天）标黄、过期标红。卡片上带条形码与追溯码（点一下复制），同款多盒标出「同款 N 盒」。
- **检索与排序**：按名称 / 条码 / 追溯码模糊搜索；按有效期、名称、添加时间排序；按状态（正常 / 临期 / 已过期）筛选；「合并同款」把同款多盒收成一条，展开即看每一盒，其余药不再被挤出屏幕。
- **随时盘点**：卡片上直接 +1 / −1 调整数量；点卡片进入详情，看全部字段与同款每一盒的到期日、追溯码，可在详情里直接切到另一盒或进编辑。
- **开封管理**：支持「未开封 / 已开封 / 已用完」标记；碘伏、滴眼液等可设置开封后可用天数，系统按「开封日期 + 天数」自动计算实际过期日并提前提醒。
- **本地拍照存图**：药品图片支持手机直接拍照上传，保存在本地 `data/uploads`，**不依赖任何第三方 API**。
- **CSV 导入导出**：设置里导出全部记录为 CSV（一药一盒一行，中文表头），也能导入同样格式；按追溯码、条码 + 生产日期或整行内容判重，已有的跳过。UTF-8 / GBK 都能读，导入前可选清空现有记录。
- **智能提醒**：接入 **Bark** 与 **Webhook**，可自定义到期前 30 天、60 天等多档提醒；内容包含药品名称、规格、数量、过期日期。每天 09:00 自动检查，也可手动触发。
- **数据持久化**：SQLite 数据库挂载到宿主机 `./data`，容器重建不丢数据。
- **平台自适应界面**：桌面端为 macOS 风格（侧边栏导航 + 工具栏 + 表格化列表，宽屏两列），手机端为 iOS 风格（大标题、分组卡片、底部弹出的表单），均支持深色模式。

## 快速开始（Docker）

```bash
docker run -d --name family-medication-manager -p 8000:8000 -p 8443:8443 \
  -v "$PWD/data:/app/data" --restart unless-stopped \
  ghcr.io/apadn/family-medication-manager:latest
```

也可以从源码构建：

```bash
# 1. 进入项目目录
cd 家庭药品管理系统

# 2. 构建并启动
docker compose up -d --build

# 3. 打开浏览器访问
#    电脑：http://localhost:8000
#    手机：http://<电脑局域网IP>:8000   （需与电脑同一 WiFi）
```

首次打开会要求创建账号，注册后自动登录。

### 摄像头与 HTTPS

浏览器只允许 **https 页面**或 **localhost** 调用摄像头，所以手机（以及用局域网 IP 访问的电脑）必须走 https：

- 容器启动时会在 `data/certs/` 自动生成自签名证书，并额外监听 **8443** 端口。
- 手机访问 `https://<电脑局域网IP>:8443`，首次提示证书不受信任，点「继续访问」即可；登录状态与 8000 端口共用。
- 用 http 打开时点「扫一扫」，弹窗里会给出「用安全连接打开」按钮，一键跳到 https 地址。
- 已经挂在 Nginx / Traefik 等 HTTPS 反向代理后面的，直接用代理域名访问即可，可设 `HTTPS_ENABLED=0` 关掉内置 8443。
- 没有摄像头权限时，可以用「拍照 / 选图」把药盒拍下来识别，或手动输入编码。

### 常用命令

```bash
docker compose logs -f          # 查看日志
docker compose restart          # 重启
docker compose down             # 停止并移除容器（数据保留在 ./data）
```

## 账号

- 首次访问为注册页，创建账号后进入主界面；之后每次打开需登录。
- 同一台设备上的账号共用同一个家庭药箱，药品不按账号隔离。
- 登录状态保存在 HttpOnly Cookie 中，有效期 30 天。
- 改密码：设置 → 账号 → 输入当前密码与新密码，其它设备的登录会同时失效。

## 数据持久化

- 数据库文件：`./data/medication.db`
- 配置（通知渠道、提醒规则等）保存在数据库 `settings` 表
- 账号与会话保存在 `users`、`auth_sessions` 表
- 自签名证书：`./data/certs/`
- 备份：直接复制 `./data/medication.db` 即可

## 使用说明

0. **注册登录**：首次打开创建账号，之后用该账号登录。
1. **扫码入库**：点「扫一扫」→ 药盒上的条形码 / 追溯码放进取景框 → 自动识别并弹出药品信息卡片 → 点「填入并添加」核对保存。
   支持一维条码、20 位追溯码、二维码与 DataMatrix；「三码合一」的码里带 GTIN，扫一个就能出药名、规格、厂家。追溯码带批号、有效期时会一并填进表单。
   条形码与追溯码并排时优先取条形码；没查到时卡片会说明原因，可按药名搜一条填上（填过一次后同码自动带出）。
   识别不出来时点「拍照 / 选图」拍一张，或直接在弹窗底部输入编码查询。
2. **手动添加**：点「＋ 手动添加」填写信息。
3. **检索**：顶部搜索框输入药品名称 / 条码 / 追溯码。
4. **盘点**：卡片上 `−` / `＋` 调整数量，`✏️` 编辑，`🗑️` 删除。
5. **设置**：右上角 ⚙️ 配置提醒阈值、Bark、Webhook、外部查询 API。

## 国内药品不用 API 也能管理

主要面向国产药品时，**不配置任何 API 也能顺畅使用**：

1. **内置离线库**：已收录一批常见国产药（含碘伏、滴眼液、感冒药、中成药等），按名称或演示条码即可带出规格、厂家、说明及「开封后有效期」。
2. **手机拍照存图**：药品图片用手机直接拍照上传，保存在本地 `data/uploads`，不依赖任何图片 API。
3. **手动录入 + 自动提醒**：名称、规格、有效期等手动填写后，临期 / 过期 / 开封后过期提醒全部在本地完成。
4. **自定义扩充**：按 `app/data/drugs_db.json` 的格式可自行加入自家常备药，字段 `days_after_open` 用于标注开封后可用天数。

## 通知配置

### Bark（iOS）
- 服务器：`https://api.day.app`（自建可改）
- Key：Bark App 中获取的设备 Key
- 开启「过期提醒推送」并至少启用 Bark

### Webhook（通用）
- 填写接收地址，系统以 `POST JSON` 发送：
  ```json
  { "title": "药品临期提醒（剩余 30 天）", "body": "布洛芬缓释胶囊 还有 30 天过期\n规格：0.3g*20粒\n数量：2\n有效期至：2026-01-01" }
  ```
- 可用于企业微信机器人、钉钉机器人、n8n、自建服务等。

### 提醒规则
- **临期判定阈值**：控制列表中标黄的天数（默认 60 天）。
- **提前提醒天数**：多档，如 `60,30,7`，表示在剩余 60、30、7 天各推送一次（每档只推一次，去重）。已过期药品每天提醒一次。

## 药品查询数据源（查询链）

系统按以下优先级查询药品信息，任一命中即返回：

1. **药箱历史**——同一个条码 / 追溯码扫过一次并保存后，下次直接带出名称、规格、厂家、来源（有效期按新扫到的码或手动填写，不沿用旧记录）。
2. **内置药品条码库**——`app/data/drug_barcodes.csv.gz`，4.7 万条 69 码，含通用名、商品名、注册规格、生产企业、批准文号、剂型与适应症。完全离线，扫码即出，不联网也不消耗任何配额。
3. **自定义外部 API**（设置里配置）——可对接阿里健康追溯码、数脉等需 key 的服务。
4. **内置离线库**（`app/data/drugs_db.json`）——常见药品，支持中文名检索。
5. **OpenFDA 免费公开库**（默认开启）——完全免费、无需 key，只覆盖美国上市药品，适合进口药 / 英文名。

条码库只读压缩包，2.3 MB，首次查询时加载进内存，之后是字典命中，单次不到 1 毫秒。数据来自公开整理的 [药品条码数据集](https://github.com/EricLiuCN/barcode)，如发现某条记录不准，直接改 `drug_barcodes.csv.gz` 里的对应行即可。

### 扫到了却查不到时

- **20 位追溯码**（药品电子监管码）：码里带 GTIN（三码合一、GS1 DataMatrix）时能直接出药名；纯追溯码只标识单盒，查不到药名。批号、有效期会从 GS1 的 10 / 17 带出来，药名按包装补一次即可。
- **网页二维码**：扫到的是厂商的查询链接，不是药品条码。
- **条码不在库内**：内置库是公开整理的存量数据，新上市的药可能没有。卡片里先按用途点「降压药 / 感冒药 / 退烧止痛 / 止咳化痰 / 肠胃药 / 抗过敏」，直接选常见品种；也可以按药名搜一条填上。保存后这个码下次自动带出。

### 关于联网数据源

- **国家药监局（NMPA）**：数据权威，但只有网页查询，无公开免费 REST API，反爬强，不适合内置。
- **商业药品条码接口**（无码科技、阿里健康、数脉等）：覆盖最全，但都要 appid / key，按调用计费，不适合个人部署。需要时自行封装后填入「自定义 API」。
- **OpenFDA**：真正开箱即用的公益免费药品 API，系统已内置（可在设置中关闭）。

### 自定义外部 API 接入格式

在「设置 → 药品查询数据源 → 自定义外部 API」填写地址模板：

```
https://your-api.com/drug?code={code}
```

- 支持占位符 `{code}`、`{name}`，请求方式为 GET。
- 接口返回 JSON，字段名宽松匹配，常见别名均可识别：
  - 名称：`name` / `drug_name` / `goods_name` / `药品名称`
  - 规格：`specification` / `spec` / `规格`
  - 厂家：`manufacturer` / `factory` / `生产厂家`
  - 图片：`image_url` / `image` / `img`
  - 生产日期 / 有效期：`production_date`、`expiry_date`（支持 `YYYY-MM-DD`、`YYYY-MM` 等）
- 也兼容 `{"data": {...}}`、`{"result": {...}}` 包裹结构。

## 项目结构

```
家庭药品管理系统/
├── docker-compose.yml
├── Dockerfile
├── requirements.txt
├── .env.example
├── README.md
├── data/                    # 运行时数据（SQLite），挂载持久化
├── app/
│   ├── main.py              # FastAPI 应用
│   ├── serve.py             # 启动入口：HTTP + HTTPS 监听、自签名证书
│   ├── database.py          # 数据库连接
│   ├── models.py            # ORM 模型
│   ├── schemas.py           # 请求/响应模型
│   ├── routers/
│   │   ├── auth.py          # 注册 / 登录 / 登出 / 改密码
│   │   ├── medications.py   # 药品 CRUD / 检索 / 排序 / 统计
│   │   └── lookup.py        # 药品查询 / 设置 / 通知
│   ├── services/
│   │   ├── auth.py          # 密码哈希与会话校验
│   │   ├── drug_lookup.py   # 条码解析 + 查询链
│   │   ├── barcode_catalog.py  # 内置 4.7 万条药品条码库
│   │   ├── notifier.py      # Bark / Webhook
│   │   ├── settings_store.py
│   │   ├── expiry.py        # 过期计算
│   │   └── scheduler.py     # 每日临期检查
│   └── data/
│       ├── drugs_db.json        # 内置常见药品（按名称）
│       └── drug_barcodes.csv.gz # 内置条码库（4.7 万条 69 码）
└── static/
    ├── index.html
    ├── css/style.css
    ├── js/{app.js, scanner.js}
    └── vendor/                      # 本地化解码库（zxing + html5-qrcode）
```

## 本地开发（不用 Docker）

```bash
pip install -r requirements.txt
python -m app.serve            # 同时开 8000（http）与 8443（https）
```

只调试接口、不需要摄像头时也可以 `uvicorn app.main:app --reload --port 8000`。

## API 概览

除 `/api/auth/register`、`/api/auth/login`、`/api/auth/state`、`/api/health` 外，所有接口都需要登录。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/auth/state` | 是否已有账号、当前登录状态 |
| POST | `/api/auth/register` | 注册并登录 |
| POST | `/api/auth/login` | 登录 |
| POST | `/api/auth/logout` | 退出登录 |
| POST | `/api/auth/password` | 修改密码 |
| GET | `/api/medications` | 列表（q/status/sort/order 参数） |
| GET | `/api/medications/stats` | 统计概览 |
| GET | `/api/medications/suggest` | 按药名找已有同款药（q/limit），供手工录入沿用 |
| POST | `/api/medications` | 新增 |
| PUT | `/api/medications/{id}` | 更新 |
| DELETE | `/api/medications/{id}` | 删除 |
| GET | `/api/medications/{id}/same` | 同款（名称 + 规格）的全部盒 |
| POST | `/api/medications/{id}/consume` | 数量 -1 |
| POST | `/api/medications/{id}/open` | 标记已开封（记录开封日期） |
| POST | `/api/medications/{id}/finish` | 标记已用完 |
| POST | `/api/medications/{id}/unopened` | 撤销开封 / 恢复未开封 |
| POST | `/api/upload` | 上传药品图片（本地存储） |
| GET | `/api/lookup?code=&name=` | 药品信息查询 |
| GET | `/api/catalog/search?q=` | 按药名在内置条码库里找候选 |
| GET | `/api/catalog/common?per_group=` | 按用途分组的常见药，供未命中时点选 |
| GET/PUT | `/api/settings` | 读取 / 保存设置 |
| POST | `/api/notify/test` | 发送测试通知 |
| POST | `/api/notify/run-check` | 立即执行过期检查 |
| GET | `/api/data/export` | 导出全部记录为 CSV |
| GET | `/api/data/template` | 下载导入模板 |
| POST | `/api/data/import?mode=append\|replace` | 导入 CSV |

交互式 API 文档：`http://localhost:8000/docs`

## 许可证

[MIT](LICENSE)

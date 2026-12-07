/**
 * 家庭药品管理系统 — 前端主逻辑
 */
const API = {
  async request(url, options = {}) {
    const resp = await fetch(url, {
      headers: { "Content-Type": "application/json" },
      ...options,
    });
    if (resp.status === 401 && !url.startsWith("/api/auth/")) {
      Auth.onUnauthorized();
      throw new Error("请先登录");
    }
    if (!resp.ok) {
      let msg = `请求失败 (${resp.status})`;
      try {
        const data = await resp.json();
        if (data.detail) msg = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail);
      } catch (e) { /* ignore */ }
      throw new Error(msg);
    }
    if (resp.status === 204) return null;
    return resp.json();
  },
  list(params) {
    const qs = new URLSearchParams(params).toString();
    return this.request(`/api/medications?${qs}`);
  },
  stats() { return this.request("/api/medications/stats"); },
  create(data) { return this.request("/api/medications", { method: "POST", body: JSON.stringify(data) }); },
  update(id, data) { return this.request(`/api/medications/${id}`, { method: "PUT", body: JSON.stringify(data) }); },
  remove(id) { return this.request(`/api/medications/${id}`, { method: "DELETE" }); },
  same(id) { return this.request(`/api/medications/${id}/same`); },
  consume(id) { return this.request(`/api/medications/${id}/consume`, { method: "POST" }); },
  lookup(code, name) {
    const params = new URLSearchParams();
    if (code) params.set("code", code);
    if (name) params.set("name", name);
    return this.request(`/api/lookup?${params.toString()}`);
  },
  searchCatalog(q, limit = 8) {
    const params = new URLSearchParams({ q, limit: String(limit) });
    return this.request(`/api/catalog/search?${params.toString()}`);
  },
  suggest(q, limit = 6) {
    const params = new URLSearchParams({ q, limit: String(limit) });
    return this.request(`/api/medications/suggest?${params.toString()}`);
  },
  commonCatalog(perGroup = 6) {
    return this.request(`/api/catalog/common?per_group=${perGroup}`);
  },
  getSettings() { return this.request("/api/settings"); },  saveSettings(data) { return this.request("/api/settings", { method: "PUT", body: JSON.stringify(data) }); },
  testNotify() { return this.request("/api/notify/test", { method: "POST" }); },
  runCheck() { return this.request("/api/notify/run-check", { method: "POST" }); },
  health() { return this.request("/api/health"); },
};

const state = {
  list: [],
  statusFilter: "all",
  sort: "expiry",
  order: "asc",
  keyword: "",
  user: null,
  httpsPort: 0,
  mergeSame: false,
  expandedGroups: new Set(),
};

// ---------- 工具 ----------
function $(id) { return document.getElementById(id); }
function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
function icon(name) { return `<svg><use href="#i-${name}"/></svg>`; }

/** 复制编码：局域网 http 下没有 clipboard API，回退到临时 textarea */
async function copyCode(code) {
  if (!code) return;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(code);
    } else {
      const ta = document.createElement("textarea");
      ta.value = code;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    showToast("已复制 " + code, "success");
  } catch (e) {
    showToast("复制失败，长按编码手动复制", "error");
  }
}
function showToast(msg, type = "") {
  const el = $("toast");
  el.textContent = msg;
  el.className = "toast " + type;
  el.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { el.hidden = true; }, 2600);
}
function openModal(id) { $(id).hidden = false; }
function closeModal(id) {
  $(id).hidden = true;
  if (id === "scanModal") Scanner.stop();
  if (id === "formModal") resetNameSuggest();
}

const STATUS_TEXT = { normal: "正常", expiring: "临期", expired: "已过期", finished: "已用完", unknown: "无有效期" };
const STATUS_TITLE = { all: "全部药品", normal: "正常", expiring: "临期", expired: "已过期" };

function expiryText(med) {
  if (med.status === "finished") return "已用完";
  if (med.expiry_days_left == null) return "未填有效期";
  if (med.expiry_days_left < 0) return `已过期 ${Math.abs(med.expiry_days_left)} 天`;
  if (med.expiry_days_left === 0) return "今天到期";
  return `剩余 ${med.expiry_days_left} 天`;
}

// ---------- 账号 ----------
const Auth = {
  mode: "login", // login | register

  async init() {
    let st = { has_users: false, authenticated: false, username: null };
    try { st = await API.request("/api/auth/state"); } catch (e) { /* ignore */ }
    if (st.authenticated) {
      this.enterApp(st.username);
    } else {
      this.show(st.has_users ? "login" : "register");
    }
  },

  show(mode) {
    this.mode = mode;
    $("authScreen").hidden = false;
    $("appRoot").hidden = true;
    const reg = mode === "register";
    $("authTitle").textContent = reg ? "创建账号" : "欢迎回来";
    $("authSub").textContent = reg ? "首次使用请先注册，账号仅保存在本机" : "登录后即可管理家庭药箱";
    $("authSubmit").textContent = reg ? "注册并进入" : "登录";
    $("authConfirmWrap").hidden = !reg;
    $("authPass").setAttribute("autocomplete", reg ? "new-password" : "current-password");
    $("authHint").hidden = !reg;
    $("authHint").textContent = "密码至少 6 位，忘记密码可在设置中修改。";
    $("authSwitch").hidden = false;
    $("authSwitch").textContent = reg ? "已有账号？去登录" : "注册新账号";
    $("authError").hidden = true;
    $("authForm").reset();
    setTimeout(() => $("authUser").focus(), 260);
  },

  async submit(e) {
    e.preventDefault();
    const username = $("authUser").value.trim();
    const password = $("authPass").value;
    const err = $("authError");
    err.hidden = true;

    if (!username) return this.fail("请输入账号");
    if (!password) return this.fail("请输入密码");
    if (this.mode === "register") {
      if (password.length < 6) return this.fail("密码至少 6 位");
      if (password !== $("authPass2").value) return this.fail("两次输入的密码不一致");
    }

    const btn = $("authSubmit");
    btn.disabled = true;
    btn.textContent = this.mode === "register" ? "正在创建…" : "正在登录…";
    try {
      const body = JSON.stringify({ username, password });
      const user = await API.request(`/api/auth/${this.mode}`, { method: "POST", body });
      this.enterApp(user.username);
      showToast(this.mode === "register" ? "账号已创建" : "欢迎回来", "success");
    } catch (e2) {
      this.fail(e2.message);
      btn.disabled = false;
      btn.textContent = this.mode === "register" ? "注册并进入" : "登录";
    }
  },

  fail(msg) {
    const err = $("authError");
    err.textContent = msg;
    err.hidden = false;
  },

  enterApp(username) {
    state.user = username;
    $("authScreen").hidden = true;
    $("appRoot").hidden = false;
    $("userNameLabel").textContent = username || "—";
    $("accountAvatar").textContent = (username || "?").slice(0, 1);
    $("sidebarName").textContent = username || "—";
    $("sidebarAvatar").textContent = (username || "?").slice(0, 1);
    refreshAll();
    this.openScanIfRequested();
  },

  /** 从 https 安全地址带 ?scan=1 进来时，直接弹扫码 */
  openScanIfRequested() {
    let requested = false;
    try {
      requested = new URLSearchParams(location.search).get("scan") === "1";
    } catch (e) { /* ignore */ }
    if (!requested) return;
    try { history.replaceState({}, "", location.pathname); } catch (e) { /* ignore */ }
    setTimeout(() => openScan(), 320);
  },

  onUnauthorized() {
    if (!$("authScreen").hidden) return;
    state.list = [];
    state.user = null;
    this.show("login");
    showToast("登录已过期，请重新登录", "error");
  },

  async logout() {
    try { await API.request("/api/auth/logout", { method: "POST" }); } catch (e) { /* ignore */ }
    state.list = [];
    state.user = null;
    closeModal("settingsModal");
    this.show("login");
  },

  async changePassword() {
    const oldPass = $("oldPass").value;
    const newPass = $("newPass").value;
    if (!oldPass || !newPass) return showToast("请填写当前密码与新密码", "error");
    if (newPass.length < 6) return showToast("新密码至少 6 位", "error");
    try {
      await API.request("/api/auth/password", {
        method: "POST",
        body: JSON.stringify({ old_password: oldPass, new_password: newPass }),
      });
      $("oldPass").value = "";
      $("newPass").value = "";
      showToast("密码已修改", "success");
    } catch (e) {
      showToast(e.message, "error");
    }
  },
};

// ---------- 渲染 ----------
function openStateBadge(m) {
  if (m.open_state === "opened") return `<span class="badge opened">已开封</span>`;
  if (m.open_state === "finished") return `<span class="badge finished">已用完</span>`;
  return "";
}

function setImagePreview(url) {
  $("fImage").value = url || "";
  const img = $("imgPreview");
  if (url) {
    img.src = url;
    img.hidden = false;
  } else {
    img.src = "";
    img.hidden = true;
  }
}

function medCodesHtml(m) {
  const items = [];
  if (m.barcode) items.push(["条码", m.barcode]);
  if (m.trace_code) items.push(["追溯码", m.trace_code]);
  if (!items.length) return "";
  return `<div class="med-codes">${items
    .map(([label, code]) => `<span class="med-code" data-code="${escapeHtml(code)}" title="点一下复制"><em>${label}</em><b>${escapeHtml(code)}</b></span>`)
    .join("")}</div>`;
}

function shelfBarHtml(m) {
  if (!m.production_date || !m.expiry_date) return "";
  const start = dateStamp(m.production_date);
  const end = dateStamp(m.expiry_date);
  const totalDays = Math.round((end - start) / 86400000);
  if (totalDays <= 0) return "";
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const leftDays = Math.round((end - today.getTime()) / 86400000);
  const pct = Math.max(0, Math.min(100, Math.round((leftDays / totalDays) * 100)));
  const cls = leftDays < 0 || m.status === "expired" ? "expired" : m.status === "expiring" ? "expiring" : "normal";
  let text = `剩余 ${pct}%`;
  if (m.open_state === "finished") text = "已用完";
  else if (leftDays < 0) text = "已过期";
  const months = m.shelf_life_months || Math.round(totalDays / 30.44);
  return `
        <div class="shelf-bar" title="生产 ${escapeHtml(m.production_date)} · 保质期 ${months} 个月">
          <span class="shelf-track"><i class="shelf-fill ${cls}" style="width:${pct}%"></i></span>
          <span class="shelf-pct ${cls}">${text}</span>
        </div>`;
}

const drugKey = (m) => `${m.name}\u0001${m.specification || ""}`;

/** 按「名称 + 规格」分组，同款多盒一组 */
function groupByDrug(list) {
  const groups = new Map();
  for (const m of list) {
    const key = drugKey(m);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  return groups;
}

/** 合并同款时，这一组里最先过期的那盒当代表 */
function pickSoonest(items) {
  return items.reduce((a, b) => {
    const ae = a.expiry_date || "9999-99-99";
    const be = b.expiry_date || "9999-99-99";
    return be < ae ? b : a;
  });
}

function renderList() {
  const container = $("medList");
  const empty = $("emptyState");
  if (!state.list.length) {
    container.innerHTML = "";
    // 搜索 / 筛选没命中，别显示「还没有药品记录」
    const kw = state.keyword;
    const filtered = kw || state.statusFilter !== "all";
    $("emptyTitle").textContent = kw ? "没有找到这个码" : filtered ? "这个分类下没有药品" : "还没有药品记录";
    $("emptyHint").textContent = kw
      ? "换个名称试试，或点右侧扫码重新扫一次"
      : filtered
        ? "换一个分类看看"
        : "点击「扫一扫」或「添加」，开始建立家庭药箱";
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  const cardHtml = (m) => {
    const cls = m.status;
    const exp = expiryText(m);
    const expClass = m.status === "expired" ? "expired" : m.status === "expiring" ? "expiring" : m.status === "finished" ? "finished" : "normal";
    let openInfo = "";
    if (m.open_state === "opened") {
      const left = m.open_remaining_days;
      const txt = left == null ? "已开封" : left < 0 ? `开封后已超 ${Math.abs(left)} 天` : `开封后剩余 ${left} 天`;
      openInfo = `<span class="open-tag">${txt}</span>`;
    } else if (m.days_after_open) {
      openInfo = `<span class="open-hint">开封后 ${m.days_after_open} 天内用完</span>`;
    }
    let expiryLine = "";
    if (m.open_state === "opened" && m.effective_expiry_date && m.effective_expiry_date !== m.expiry_date) {
      expiryLine = `<span>按开封计至 <b>${escapeHtml(m.effective_expiry_date)}</b></span>`;
    } else if (m.expiry_date) {
      expiryLine = `<span>有效期至 <b>${escapeHtml(m.expiry_date)}</b></span>`;
    }
    let stateBtn = "";
    if (m.open_state === "opened") {
      stateBtn = `<button data-action="finish" title="标记已用完">${icon("check")}</button><button data-action="unopened" title="撤销开封">${icon("undo")}</button>`;
    } else if (m.open_state === "finished") {
      stateBtn = `<button data-action="unopened" title="恢复未开封">${icon("undo")}</button>`;
    } else {
      stateBtn = `<button data-action="open" title="标记已开封">${icon("open")}</button>`;
    }
    const img = m.image_url
      ? `<img class="med-thumb" src="${escapeHtml(m.image_url)}" alt="" onerror="this.style.display='none'" />`
      : "";
    return `
    <article class="med-card ${cls}" data-id="${m.id}">
      <div class="med-body">
        ${img}
        <div class="med-main">
          <div class="med-top">
            <div class="med-name">
              ${escapeHtml(m.name)}
              ${m.specification ? `<span class="med-spec">${escapeHtml(m.specification)}</span>` : ""}
              <span class="badge ${cls}">${STATUS_TEXT[cls] || "未知"}</span>
              ${openStateBadge(m)}
            </div>
          </div>
          <div class="med-meta">
            <span class="expiry-tag ${expClass}">${exp}</span>
            ${openInfo}
            ${expiryLine}
            ${m.same_drug_count > 1 ? `<span class="same-drug">同款 ${m.same_drug_count} 盒</span>` : ""}
            ${m.manufacturer ? `<span>厂家 <b>${escapeHtml(m.manufacturer)}</b></span>` : ""}
            ${m.source ? `<span>来源 <b>${escapeHtml(m.source)}</b></span>` : ""}
          </div>
          ${medCodesHtml(m)}
          ${m.remark ? `<div class="med-remark">${escapeHtml(m.remark)}</div>` : ""}
        </div>
      </div>
      ${shelfBarHtml(m)}
      <div class="med-bottom">
        <div class="qty-control">
          <button class="qty-btn" data-action="minus" ${m.quantity <= 0 ? "disabled" : ""}>−</button>
          <span class="qty-num">${m.quantity}</span>
          <button class="qty-btn" data-action="plus">+</button>
        </div>
        <div class="med-actions">
          ${stateBtn}
          <button data-action="edit" title="编辑">${icon("edit")}</button>
          <button data-action="delete" title="删除">${icon("trash")}</button>
        </div>
      </div>
    </article>`;
  };

  const cards = [];
  if (!state.mergeSame) {
    state.list.forEach((m) => cards.push(cardHtml(m)));
  } else {
    for (const [key, items] of groupByDrug(state.list)) {
      if (items.length === 1) { cards.push(cardHtml(items[0])); continue; }
      const expanded = state.expandedGroups.has(key);
      const shown = expanded ? items : [pickSoonest(items)];
      const toggle = `<button type="button" class="group-toggle" data-group="${encodeURIComponent(key)}">${
        expanded ? "收起同款" : `同款 ${items.length} 盒 · 展开其他 ${items.length - 1} 盒`
      }</button>`;
      cards.push(`<div class="med-group${expanded ? " expanded" : ""}">`);
      // 展开后收起按钮放最上面，省得翻到最底
      if (expanded) cards.push(toggle);
      shown.forEach((m) => cards.push(cardHtml(m)));
      if (!expanded) cards.push(toggle);
      cards.push("</div>");
    }
  }
  container.innerHTML = cards.join("");
}

// ---------- 药品详情 ----------
const OPEN_STATE_TEXT = { unopened: "未开封", opened: "已开封", finished: "已用完" };
let detailBoxes = [];
let detailCurrent = null;

function detailRow(label, value) {
  if (value === null || value === undefined || value === "") return "";
  return `<div class="detail-row"><span>${label}</span><b>${escapeHtml(String(value))}</b></div>`;
}

/** 后端时间按 UTC 存，展示时换成本地时间 */
function localTime(iso) {
  if (!iso) return "";
  const raw = String(iso);
  const d = new Date(raw.includes("Z") || raw.includes("+") ? raw : raw + "Z");
  if (isNaN(d.getTime())) return raw.replace("T", " ").slice(0, 16);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderDetail(m) {
  const cls = m.status;
  const expClass = cls === "expired" ? "expired" : cls === "expiring" ? "expiring" : cls === "finished" ? "finished" : "normal";
  const rows = [
    detailRow("有效期至", m.expiry_date),
    m.open_state === "opened" && m.effective_expiry_date && m.effective_expiry_date !== m.expiry_date
      ? detailRow("按开封计至", m.effective_expiry_date) : "",
    detailRow("生产日期", m.production_date),
    detailRow("保质期", m.shelf_life_months ? `${m.shelf_life_months} 个月` : ""),
    detailRow("生产厂家", m.manufacturer),
    detailRow("来源", m.source),
    detailRow("开封状态", OPEN_STATE_TEXT[m.open_state] || "未开封"),
    detailRow("开封日期", m.opened_date),
    detailRow("开封后可用", m.days_after_open ? `${m.days_after_open} 天` : ""),
    detailRow("库存数量", m.quantity === null || m.quantity === undefined ? "" : m.quantity),
    detailRow("添加时间", localTime(m.added_at)),
  ].join("");

  const boxes = detailBoxes.length > 1 ? `
    <div class="detail-group">
      <div class="group-title">同款 ${detailBoxes.length} 盒</div>
      <div class="same-list">
        ${detailBoxes.map((b) => `
          <button type="button" class="same-item${b.id === m.id ? " current" : ""}" data-box="${b.id}">
            <span class="same-main">${escapeHtml(b.expiry_date || "未填有效期")} · ${escapeHtml(STATUS_TEXT[b.status] || "未知")}${b.id === m.id ? " · 当前" : ""}</span>
            <span class="same-sub">${b.trace_code ? "追溯码 " + escapeHtml(b.trace_code) : b.barcode ? "条码 " + escapeHtml(b.barcode) : "未填编码"} · 库存 ${b.quantity}</span>
          </button>`).join("")}
      </div>
    </div>` : "";

  const codes = medCodesHtml(m);
  $("detailBody").innerHTML = `
    <div class="detail-head">
      ${m.image_url ? `<img class="detail-thumb" src="${escapeHtml(m.image_url)}" alt="" onerror="this.style.display='none'" />` : ""}
      <div class="detail-head-main">
        <div class="detail-title">${escapeHtml(m.name)}</div>
        ${m.specification ? `<div class="detail-sub">${escapeHtml(m.specification)}</div>` : ""}
        <div class="detail-badges">
          <span class="badge ${cls}">${STATUS_TEXT[cls] || "未知"}</span>
          <span class="expiry-tag ${expClass}">${expiryText(m)}</span>
          ${openStateBadge(m)}
        </div>
      </div>
    </div>
    ${shelfBarHtml(m)}
    <div class="detail-group">${rows}</div>
    ${codes ? `<div class="detail-group detail-codes">${codes}</div>` : ""}
    ${m.remark ? `<div class="detail-group"><div class="group-title">备注</div><p class="detail-remark">${escapeHtml(m.remark)}</p></div>` : ""}
    ${boxes}`;
}

async function openDetail(med) {
  if (!med) return;
  detailCurrent = med;
  detailBoxes = [med];
  renderDetail(med);
  openModal("detailModal");
  try {
    const boxes = await API.same(med.id);
    // 同款可能在等待期间被切换过，只在还停留在这一盒时重画
    if (detailCurrent && detailCurrent.id === med.id && Array.isArray(boxes) && boxes.length) {
      detailBoxes = boxes;
      renderDetail(med);
    }
  } catch (e) { /* 取不到同款就只显示这一盒 */ }
}

async function renderStats() {
  try {
    const s = await API.stats();
    $("statTotal").textContent = s.total;
    $("statExpiring").textContent = s.expiring;
    $("statExpired").textContent = s.expired;
    $("statQty").textContent = s.total_quantity;
    const nav = { navAll: s.total, navNormal: s.normal, navExpiring: s.expiring, navExpired: s.expired };
    Object.keys(nav).forEach((id) => { const el = $(id); if (el) el.textContent = nav[id]; });
    const summary = $("sidebarSummary");
    if (summary) summary.textContent = `共 ${s.total} 种 · ${s.total_quantity} 件`;
  } catch (e) { /* ignore */ }
}

function applyMergeState() {
  const btn = $("mergeToggle");
  if (!btn) return;
  btn.classList.toggle("active", state.mergeSame);
  btn.setAttribute("aria-pressed", state.mergeSame ? "true" : "false");
}

function setStatus(value) {
  state.statusFilter = value;
  document.querySelectorAll("#statusFilter .seg").forEach((b) => {
    b.classList.toggle("active", b.dataset.status === value);
  });
  document.querySelectorAll("#sidebarNav .nav-item").forEach((b) => {
    b.classList.toggle("active", b.dataset.status === value);
  });
  const title = $("macTitle");
  if (title) title.textContent = STATUS_TITLE[value] || "全部药品";
  loadList();
}

async function loadList() {
  try {
    state.list = await API.list({
      q: state.keyword,
      status: state.statusFilter,
      sort: state.sort,
      order: state.order,
    });
    renderList();
  } catch (e) {
    if (e.message !== "请先登录") showToast("加载失败：" + e.message, "error");
  }
}

async function refreshAll() {
  await Promise.all([loadList(), renderStats()]);
}

// ---------- 日期输入（年 4 位，月/日各 2 位） ----------
function maskDate(raw) {
  const d = String(raw).replace(/\D/g, "").slice(0, 8);
  if (!d) return "";
  let out = d.slice(0, 4);
  if (d.length > 4) out += "-" + d.slice(4, 6);
  if (d.length > 6) out += "-" + d.slice(6, 8);
  return out;
}

function isValidDate(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

// ---------- 保质期换算 ----------
function dateStamp(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).getTime();
}

function addMonths(iso, months) {
  const [y, m, d] = iso.split("-").map(Number);
  const total = m - 1 + months;
  const year = y + Math.floor(total / 12);
  const month = (total % 12) + 1;
  const lastDay = new Date(year, month, 0).getDate();
  return `${year}-${String(month).padStart(2, "0")}-${String(Math.min(d, lastDay)).padStart(2, "0")}`;
}

function monthsBetween(prod, expiry) {  if (!isValidDate(prod) || !isValidDate(expiry)) return "";
  for (let i = 1; i <= 120; i += 1) {
    if (addMonths(prod, i) === expiry) return i;
  }
  return "";
}

function setDateField(id, value) {
  const text = $(id);
  if (!text) return;
  text.value = value || "";
  const native = text.closest(".date-field")?.querySelector(".date-native");
  if (native) native.value = isValidDate(text.value) ? text.value : "";
}

function syncExpiryFromShelfLife() {
  const prod = $("fProd").value;
  const months = parseInt($("fShelfLife").value, 10);
  if (!isValidDate(prod) || !months || months <= 0) return;
  setDateField("fExpiry", addMonths(prod, months));
}

function initDateFields() {  document.querySelectorAll(".date-field").forEach((wrap) => {
    const text = wrap.querySelector(".date-text");
    const native = wrap.querySelector(".date-native");
    if (!text || !native) return;

    text.addEventListener("input", () => {
      const caretEnd = text.selectionStart === text.value.length;
      const masked = maskDate(text.value);
      if (masked !== text.value) {
        text.value = masked;
        if (caretEnd) {
          try { text.setSelectionRange(masked.length, masked.length); } catch (e) { /* ignore */ }
        }
      }
      native.value = isValidDate(text.value) ? text.value : "";
    });

    text.addEventListener("blur", () => {
      if (!text.value) return;
      if (!isValidDate(text.value)) {
        text.value = "";
        text.classList.remove("invalid");
        void text.offsetWidth;
        text.classList.add("invalid");
        showToast("日期按 YYYY-MM-DD 填写，年份 4 位", "error");
      }
      native.value = isValidDate(text.value) ? text.value : "";
    });

    text.addEventListener("animationend", () => text.classList.remove("invalid"));

    native.addEventListener("pointerdown", () => {
      native.value = isValidDate(text.value) ? text.value : "";
    });
    native.addEventListener("change", () => {
      text.value = isValidDate(native.value) ? native.value : "";
    });
  });
}

// ---------- 表单 ----------
function openForm(med) {
  $("formTitle").textContent = med ? "编辑药品" : "添加药品";
  $("medId").value = med ? med.id : "";
  $("fName").value = med ? med.name : "";
  $("fSpec").value = med ? med.specification : "";
  $("fManu").value = med ? med.manufacturer : "";
  $("fSource").value = med ? med.source : "";
  $("fBarcode").value = med ? med.barcode : "";
  $("fTrace").value = med ? med.trace_code : "";
  $("fProd").value = med && med.production_date ? med.production_date : "";
  $("fShelfLife").value = med && med.shelf_life_months ? med.shelf_life_months : "";
  if (!$("fShelfLife").value && med && med.production_date && med.expiry_date) {
    $("fShelfLife").value = monthsBetween(med.production_date, med.expiry_date);
  }
  $("fExpiry").value = med && med.expiry_date ? med.expiry_date : "";
  $("fQty").value = med ? med.quantity : 1;
  $("fImage").value = med ? med.image_url : "";
  $("fOpenState").value = med && med.open_state ? med.open_state : "unopened";
  $("fOpenedDate").value = med && med.opened_date ? med.opened_date : "";
  $("fDaysAfterOpen").value = med && med.days_after_open ? med.days_after_open : "";
  $("fRemark").value = med ? med.remark : "";
  setImagePreview(med ? med.image_url : "");
  resetNameSuggest();
  openModal("formModal");
}

function collectForm() {
  return {
    name: $("fName").value.trim(),
    specification: $("fSpec").value.trim(),
    manufacturer: $("fManu").value.trim(),
    source: $("fSource").value.trim(),
    barcode: $("fBarcode").value.trim(),
    trace_code: $("fTrace").value.trim(),
    production_date: $("fProd").value || null,
    shelf_life_months: $("fShelfLife").value ? parseInt($("fShelfLife").value, 10) : null,
    expiry_date: $("fExpiry").value || null,
    quantity: parseInt($("fQty").value, 10) || 0,
    image_url: $("fImage").value.trim(),
    open_state: $("fOpenState").value,
    opened_date: $("fOpenedDate").value || null,
    days_after_open: $("fDaysAfterOpen").value ? parseInt($("fDaysAfterOpen").value, 10) : null,
    remark: $("fRemark").value.trim(),
  };
}

async function submitForm(e) {
  e.preventDefault();
  const data = collectForm();
  if (!data.name) { showToast("请填写药品名称", "error"); return; }
  const id = $("medId").value;
  const btn = $("btnSaveMed");
  btn.disabled = true;
  try {
    if (id) {
      await API.update(id, data);
      showToast("已更新", "success");
    } else {
      await API.create(data);
      showToast("已添加到药箱", "success");
    }
    closeModal("formModal");
    await refreshAll();
  } catch (err) {
    showToast("保存失败：" + err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

// ---------- 药名历史候选 ----------
const nameSuggest = { items: [], index: -1, timer: 0, lastAuto: "" };
const AUTO_FIELDS = ["fSpec", "fManu", "fSource", "fBarcode", "fShelfLife", "fDaysAfterOpen", "fRemark"];
const autoFilled = new Set();   // 上一次候选自动填的字段，换个药要能改写

function hideNameSuggest() {
  const list = $("nameSuggest");
  list.hidden = true;
  list.innerHTML = "";
  nameSuggest.items = [];
  nameSuggest.index = -1;
}

function resetNameSuggest() {
  clearTimeout(nameSuggest.timer);
  nameSuggest.lastAuto = "";
  autoFilled.clear();
  const note = $("suggestNote");
  if (note) { note.hidden = true; note.textContent = ""; }
  hideNameSuggest();
}

/** 把命中的字标出来，一眼看出为什么匹配上 */
function markMatch(text, q) {
  const raw = String(text || "");
  const at = q ? raw.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (at < 0) return escapeHtml(raw);
  return escapeHtml(raw.slice(0, at))
    + "<b>" + escapeHtml(raw.slice(at, at + q.length)) + "</b>"
    + escapeHtml(raw.slice(at + q.length));
}

function renderNameSuggest(items, q) {
  $("nameSuggest").innerHTML = items.map((item, i) => {
    const meta = [item.specification, item.manufacturer].filter(Boolean).join(" · ");
    const count = item.same_drug_count > 1 ? `同款 ${item.same_drug_count} 盒` : "已有 1 条记录";
    const sub = [meta, count].filter(Boolean).join(" · ");
    return `<button type="button" class="suggest-item" data-idx="${i}">
      <span class="suggest-name">${markMatch(item.name, q)}</span>
      <span class="suggest-meta">${escapeHtml(sub)}</span>
    </button>`;
  }).join("");
  $("nameSuggest").hidden = false;
  nameSuggest.index = -1;
}

/** 沿用上次的药品属性；生产日期、有效期、追溯码、数量按这一盒来 */
function applySuggestion(item) {
  $("fName").value = item.name || $("fName").value.trim();
  const values = {
    fSpec: item.specification,
    fManu: item.manufacturer,
    fSource: item.source,
    fBarcode: item.barcode,
    fShelfLife: item.shelf_life_months,
    fDaysAfterOpen: item.days_after_open,
    fRemark: item.remark,
  };
  for (const id of AUTO_FIELDS) {
    const next = values[id];
    const has = next !== null && next !== undefined && String(next) !== "";
    if (autoFilled.has(id)) {
      // 上一次自动填的，换药时跟着改写或清空
      $(id).value = has ? next : "";
      if (has) autoFilled.add(id); else autoFilled.delete(id);
      continue;
    }
    if (!has || $(id).value.trim()) continue;   // 手填过的不覆盖
    $(id).value = next;
    autoFilled.add(id);
  }
  const hasImage = !!item.image_url;
  if (autoFilled.has("fImage")) {
    $("fImage").value = hasImage ? item.image_url : "";
    setImagePreview($("fImage").value);
    if (!hasImage) autoFilled.delete("fImage");
  } else if (hasImage && !$("fImage").value) {
    $("fImage").value = item.image_url;
    setImagePreview(item.image_url);
    autoFilled.add("fImage");
  }
  // 生产日期已经填过时，改保质期要顺手重算有效期
  syncExpiryFromShelfLife();
  hideNameSuggest();

  // 只留一行静态说明，不弹提示条
  const note = $("suggestNote");
  note.textContent = item.same_drug_count > 1
    ? `已沿用上次信息 · 同款 ${item.same_drug_count} 盒 · 日期按这一盒填`
    : "已沿用上次信息 · 日期按这一盒填";
  note.hidden = false;
}

async function queryNameSuggest(q) {
  let items = [];
  try {
    items = await API.suggest(q, 6);
  } catch (e) {
    hideNameSuggest();
    return;
  }
  // 打字比请求快，结果回来时输入已经变了就丢掉
  if ($("fName").value.trim() !== q || $("medId").value) return;
  if (!items.length) { hideNameSuggest(); return; }

  nameSuggest.items = items;
  const exact = items.find((i) => (i.name || "").trim() === q);
  if (exact && nameSuggest.lastAuto !== q) {
    nameSuggest.lastAuto = q;
    applySuggestion(exact);
    return;
  }
  renderNameSuggest(items, q);
}

function initNameSuggest() {
  const input = $("fName");
  const list = $("nameSuggest");

  // 自己改过的字段就不再算「自动填的」，后面换药不许覆盖
  ["fSpec", "fManu", "fSource", "fBarcode", "fShelfLife", "fDaysAfterOpen", "fRemark", "fImageFile"].forEach((id) => {
    const el = $(id);
    if (!el) return;
    const clear = () => autoFilled.delete(id === "fImageFile" ? "fImage" : id);
    el.addEventListener("input", clear);
    el.addEventListener("change", clear);
  });

  input.addEventListener("input", () => {
    clearTimeout(nameSuggest.timer);
    if ($("medId").value) return hideNameSuggest();   // 编辑已有记录时不打扰
    const q = input.value.trim();
    if (!q) return hideNameSuggest();
    nameSuggest.timer = setTimeout(() => queryNameSuggest(q), 160);
  });

  input.addEventListener("keydown", (e) => {
    if (list.hidden) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      const total = nameSuggest.items.length;
      nameSuggest.index = (nameSuggest.index + step + total) % total;
      [...list.children].forEach((el, i) => el.classList.toggle("active", i === nameSuggest.index));
      return;
    }
    if (e.key === "Enter" && nameSuggest.index >= 0) {
      e.preventDefault();
      applySuggestion(nameSuggest.items[nameSuggest.index]);
      return;
    }
    if (e.key === "Escape") hideNameSuggest();
  });

  list.addEventListener("pointerdown", (e) => {
    const btn = e.target.closest(".suggest-item");
    if (!btn) return;
    e.preventDefault();   // 别让输入框先失焦，否则候选会先被收起来
    applySuggestion(nameSuggest.items[Number(btn.dataset.idx)]);
  });

  input.addEventListener("blur", () => setTimeout(hideNameSuggest, 120));
  document.addEventListener("pointerdown", (e) => {
    if (!e.target.closest(".field-suggest")) hideNameSuggest();
  }, true);
}

// ---------- 扫描 ----------
let scanHandled = false;
let pendingScan = null;
/** add：扫码录入；search：扫码在药箱里找 */
let scanMode = "add";
let scanHintTimer = 0;

/** 对着几秒还没结果时给一句可操作的提示，避免干等 */
function armScanHint() {
  clearTimeout(scanHintTimer);
  scanHintTimer = setTimeout(() => {
    if (scanHandled) return;
    $("scanStatus").textContent = "还没识别到，把镜头靠近一点，避开反光和折痕";
  }, 4500);
}
function clearScanHint() {
  clearTimeout(scanHintTimer);
  scanHintTimer = 0;
}

function setScanStage(placeholderText) {
  $("scanPlaceholder").hidden = placeholderText === "";
  if (placeholderText) $("scanPlaceholderText").textContent = placeholderText;
  $("scanFrame").hidden = placeholderText !== "";
}

/** 取景区上的遮罩：启动摄像头 / 识别图片 / 查询药品时都有明确反馈 */
function showScanOverlay(text) {
  $("scanOverlayText").textContent = text || "正在识别…";
  $("scanOverlay").hidden = false;
}
function hideScanOverlay() {
  $("scanOverlay").hidden = true;
}

/** 识别成功的短提示音，不依赖音频文件 */
function scanBeep() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = scanBeep._ctx || (scanBeep._ctx = new Ctx());
    if (ctx.state === "suspended") ctx.resume();
    const t0 = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = 1180;
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.12, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.12);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + 0.14);
  } catch (e) { /* 没有声音也不影响识别 */ }
}

function hideScanResult() {
  clearScanHint();
  $("scanResult").hidden = true;
  $("srRows").innerHTML = "";
  $("scanShot").hidden = true;
  $("scanShot").removeAttribute("src");
  $("scanStage").classList.remove("found");
  $("scanFrame").hidden = true;
  document.querySelector(".scan-sheet").classList.remove("has-result");
  document.querySelector(".scan-manual").hidden = false;
  $("scanStatus").hidden = false;
  pendingScan = null;
}

function showScanTip(title, text, actionLabel, onAction) {
  $("scanTipTitle").textContent = title;
  $("scanTipText").textContent = text;
  const btn = $("btnSecureScan");
  btn.hidden = !actionLabel;
  btn.textContent = actionLabel || "";
  btn.onclick = onAction || null;
  $("scanTip").hidden = false;
}

function hideScanTip() {
  $("scanTip").hidden = true;
  $("btnSecureScan").onclick = null;
}

/** 把 server 端口换成 https，便于在局域网里启用摄像头 */
function secureScanUrl() {
  if (!state.httpsPort) return "";
  const host = location.hostname;
  return `https://${host}:${state.httpsPort}/?scan=1`;
}

function handleScanIssue(issue) {
  hideScanOverlay();
  setScanStage(issue.code === "insecure" ? "当前地址无法调用摄像头" : "摄像头未能打开");
  $("btnTorch").hidden = true;
  $("btnFlipCam").hidden = true;
  $("scanStatus").textContent = "";
  if (issue.code === "insecure" && secureScanUrl()) {
    showScanTip(
      "摄像头需要安全连接",
      "浏览器只允许 https 或 localhost 打开摄像头。换成安全地址后登录状态不变，首次会提示证书不受信任，点「继续访问」即可。",
      "用安全连接打开",
      () => { location.href = secureScanUrl(); }
    );
    return;
  }
  showScanTip(issue.message, (issue.hint || "") + "。也可以点「拍照 / 选图」直接拍药盒，或手动输入编码。");
}

async function openScan(mode = "add") {
  scanMode = mode === "search" ? "search" : "add";
  scanHandled = false;
  pendingScan = null;
  $("manualCode").value = "";
  $("scanStatus").textContent = "";
  $("btnTorch").hidden = true;
  $("btnFlipCam").hidden = true;
  hideScanTip();
  hideScanResult();
  setScanStage("正在启动摄像头…");
  showScanOverlay("正在启动摄像头…");
  openModal("scanModal");

  // 首屏可能还没拿到端口信息，这里补一次，免得「换安全地址」按钮漏掉
  if (!state.httpsPort) {
    try {
      const h = await API.health();
      if (h && h.https_enabled && h.https_port) state.httpsPort = h.https_port;
    } catch (e) { /* ignore */ }
  }

  const ok = await Scanner.start(scanCallbacks());
  if (!ok && $("scanTip").hidden) {
    handleScanIssue({ code: "unknown", message: "摄像头没能启动", hint: "可改用拍照 / 选图或手动输入" });
  }
}

/** 启动与切换摄像头共用的回调，保证两条路径的界面表现一致 */
function scanCallbacks() {
  return {
    onResult: (code) => onScanResult(code),
    onError: handleScanIssue,
    onState: (s) => {
      if (s === "running") {
        hideScanOverlay();
        setScanStage("");
        $("scanFrame").hidden = false;
        $("btnTorch").hidden = !Scanner.hasTorch();
        $("btnFlipCam").hidden = false;
        $("scanStatus").textContent = "把条形码放进框里，识别到会自动查询";
        armScanHint();
      }
    },
  };
}

/** 粗略区分条形码与追溯码（后端会再判一次，这里用于兜底回填） */
function classifyCode(code) {
  const digits = /^\d+$/.test(code);
  if (digits && (code.length > 14 || code.length === 20)) return { barcode: "", trace: code };
  if (digits) return { barcode: code, trace: "" };
  return { barcode: "", trace: code };
}

async function onScanResult(code, shotUrl) {
  if (scanHandled) return;
  scanHandled = true;
  clearScanHint();
  scanBeep();

  if (scanMode === "search") {
    await scanSearchResult(code, shotUrl);
    return;
  }

  const shot = shotUrl || Scanner.snapshot();
  if (shot) {
    $("scanShot").src = shot;
    $("scanShot").hidden = false;
  }
  $("scanStage").classList.add("found");
  $("scanFrame").hidden = true;
  $("scanStatus").textContent = "识别到 " + code;
  showScanOverlay("识别到 " + code + "\n正在查询药品信息…");

  let result = null;
  try {
    result = await API.lookup(code, "");
  } catch (err) {
    result = null;
  }
  await Scanner.stop();
  hideScanOverlay();
  renderScanResult(result, code);
}

/** 桌面与移动两个搜索框同步填值（扫码搜索用） */
function syncSearchBoxes(val) {
  [$("searchInput"), $("searchInputMac")].forEach((input) => {
    if (input) input.value = val;
  });
  const clear = $("clearSearch");
  if (clear) clear.hidden = !val;
}

/** 扫码搜索：只查药箱，命中就把码填进搜索框并弹出这盒的详情 */
async function scanSearchResult(code, shotUrl) {
  const raw = String(code || "");
  if (/^https?:\/\//i.test(raw) || /^www\./i.test(raw) || raw.includes("://")) {
    closeModal("scanModal");
    scanMode = "add";
    showToast("这是网页二维码，不是药品码", "error");
    return;
  }

  const shot = shotUrl || Scanner.snapshot();
  if (shot) {
    $("scanShot").src = shot;
    $("scanShot").hidden = false;
  }
  setScanStage("");
  showScanOverlay("正在药箱里查找…");

  let rows = [];
  try {
    rows = await API.list({ q: raw });
  } catch (e) {
    rows = [];
  }
  await Scanner.stop();
  hideScanOverlay();
  closeModal("scanModal");
  scanMode = "add";

  syncSearchBoxes(raw);
  state.keyword = raw;
  await loadList();

  if (!rows || !rows.length) {
    showToast("药箱里没有 " + raw, "error");
    return;
  }

  const hit = rows.find((m) => m.trace_code === raw || m.barcode === raw) || rows[0];
  openDetail(hit);
}

const SCAN_SOURCE_LABEL = {
  inventory: "药箱记录",
  catalog: "内置条码库",
  external: "药品数据接口",
  builtin: "内置药品库",
  openfda: "公开药品库",
};

/** 说明扫到的是什么码，避免「没查到」被当成「没扫到」 */
function describeCode(result, code) {
  const raw = String(code || "");
  if (/^https?:\/\//i.test(raw) || /^www\./i.test(raw) || raw.includes("://")) return "网页二维码";
  if (/^01\d{14}/.test(raw)) return "GS1 码";
  const type = (result && result.code_type) || (classifyCode(raw).trace ? "trace" : "barcode");
  if (type === "trace") return "药品追溯码";
  if (/^\d{8}$/.test(raw)) return "EAN-8 条码";
  if (/^\d{12}$/.test(raw)) return "UPC 条码";
  if (/^\d{13}$/.test(raw)) return "EAN-13 条码";
  if (/^\d{14}$/.test(raw)) return "GTIN-14 条码";
  return "条码";
}

/** 识别结果卡片，先让人看到识别到了什么，再决定是否填入 */
function renderScanResult(result, code) {
  const found = !!(result && result.found);
  const already = found && !!result.already_saved;
  pendingScan = { result: result || null, code };
  const codeLabel = describeCode(result, code);

  $("scanResult").classList.toggle("miss", !found);
  $("srBadgeIcon").setAttribute("href", found ? "#i-check" : "#i-info");
  $("srTitle").textContent = already
    ? "这盒已经在药箱里"
    : found
      ? (result.name || "未命名药品")
      : "扫到了，这盒药没收录";
  const sourceLabel = found ? SCAN_SOURCE_LABEL[result.source] || "" : "";
  // GS1 / 合并码的原始串很长，查到后只显示归一化后的商品条码
  const shownCode = found ? (result.barcode || code) : code;
  $("srSub").textContent = already
    ? `${result.name || ""} · ${result.message || "已入库"}`
    : found
      ? (sourceLabel ? `${shownCode} · ${sourceLabel}` : shownCode)
      : `识别到 ${code} · ${codeLabel}`;

  const rows = [];
  const push = (k, v) => {
    if (v) rows.push(`<dt>${k}</dt><dd>${escapeHtml(String(v))}</dd>`);
  };
  if (found) {
    push("规格", result.specification);
    push("厂家", result.manufacturer);
    if (result.expiry_date) push("有效期至", result.expiry_date);
    if (result.production_date) push("生产日期", result.production_date);
    if (result.batch_no) push("批号", result.batch_no);
    if (result.same_drug_count > 1) push("同款", result.same_drug_count + " 盒");
  } else {
    push("原因", (result && result.message) || "可以手动补充信息");
    // 追溯码 / GS1 码即使查不到药名，也常常带着批号和有效期
    if (result && result.batch_no) push("批号", result.batch_no);
    if (result && result.expiry_date) push("有效期至", result.expiry_date);
  }
  $("srRows").innerHTML = rows.join("");

  // 码认识、库里没有：给一条按药名补录的路，填一次之后同码自动带出
  $("srSearch").hidden = found;
  $("srCandidates").innerHTML = "";
  $("srSearchInput").value = "";
  srCandidatesList = [];
  clearChipSelection();
  if (found) {
    $("srChips").hidden = true;
  } else {
    renderCommonChips();
  }

  $("btnUseResult").textContent = already ? "查看这一盒" : found ? "填入并添加" : "手动补充";
  $("btnRescan").textContent = "重新扫描";
  // 出结果后手输区让位，避免内容超出一屏
  document.querySelector(".scan-manual").hidden = true;
  $("scanStatus").hidden = true;
  $("scanResult").hidden = false;
  document.querySelector(".scan-sheet").classList.add("has-result");
}

let srCandidatesList = [];

function renderCandidates(items) {
  if (!items || !items.length) {
    $("srCandidates").innerHTML = '<p class="sr-empty">没找到，换个更短的关键词试试</p>';
    return;
  }
  $("srCandidates").innerHTML = items.map((c, i) => `
    <button type="button" class="sr-candidate" data-idx="${i}">
      <span class="src-name">${escapeHtml(c.name || "")}</span>
      <span class="src-meta">${escapeHtml([c.spec, c.manufacturer].filter(Boolean).join(" · "))}</span>
    </button>`).join("");
}

async function runDrugSearch() {
  const q = $("srSearchInput").value.trim();
  if (!q) return;
  clearChipSelection();
  $("srCandidates").innerHTML = '<p class="sr-empty">搜索中…</p>';
  try {
    const items = await API.searchCatalog(q, 8);
    srCandidatesList = Array.isArray(items) ? items : [];
    renderCandidates(srCandidatesList);
  } catch (e) {
    $("srCandidates").innerHTML = `<p class="sr-empty">搜索失败：${escapeHtml(e.message)}</p>`;
  }
}

// 常用药分组：扫到的码库里没有时，按用途点一下就能选，不必手打药名
let commonGroupsCache = null;
let commonLoading = false;

function clearChipSelection() {
  document.querySelectorAll(".sr-chip.on").forEach((el) => el.classList.remove("on"));
}

function paintChips(groups) {
  const box = $("srChips");
  if (!groups || !groups.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  box.innerHTML = groups
    .map((g) => `<button type="button" class="sr-chip" data-group="${escapeHtml(g.id)}">${escapeHtml(g.name)}</button>`)
    .join("");
}

async function renderCommonChips() {
  if (commonGroupsCache) {
    paintChips(commonGroupsCache);
    return;
  }
  if (commonLoading) return;
  commonLoading = true;
  try {
    const groups = await API.commonCatalog(6);
    commonGroupsCache = (Array.isArray(groups) ? groups : []).filter((g) => g.items && g.items.length);
    paintChips(commonGroupsCache);
  } catch (e) {
    $("srChips").hidden = true;
  } finally {
    commonLoading = false;
  }
}

function showCommonGroup(id) {
  const group = (commonGroupsCache || []).find((g) => g.id === id);
  if (!group) return;
  document.querySelectorAll(".sr-chip").forEach((el) => el.classList.toggle("on", el.dataset.group === id));
  srCandidatesList = group.items || [];
  renderCandidates(srCandidatesList);
}

/** 从候选里选一条：药名等信息按选中的填，编码仍用刚扫到的那个 */
function useCandidate(c) {
  const scanned = pendingScan ? String(pendingScan.code || "") : "";
  const parsed = classifyCode(scanned);
  closeModal("scanModal");
  prefillAndOpen({
    name: c.name || "",
    specification: c.spec || "",
    manufacturer: c.manufacturer || "",
    remark: c.approval ? "批准文号 " + c.approval : "",
    barcode: parsed.barcode || c.barcode || "",
    trace_code: parsed.trace || "",
    expiry_date: (pendingScan && pendingScan.result && pendingScan.result.expiry_date) || "",
  });
  showToast("已按名称填入，保存后这个码下次会自动带出", "success");
}

/** 扫到的追溯码已入库：直接定位到那张卡片 */
async function focusSavedCard(id) {
  let el = document.querySelector(`.med-card[data-id="${id}"]`);
  if (!el) {
    // 当前筛选或搜索把它挡住了，放开条件重载一次
    state.keyword = "";
    state.statusFilter = "all";
    if ($("searchInput")) $("searchInput").value = "";
    if ($("searchInputMac")) $("searchInputMac").value = "";
    document.querySelectorAll("#statusFilter .seg").forEach((b) => b.classList.toggle("active", b.dataset.status === "all"));
    document.querySelectorAll("#sidebarNav .nav-item").forEach((b) => b.classList.toggle("active", b.dataset.status === "all"));
    if ($("macTitle")) $("macTitle").textContent = "全部药品";
    await loadList();
    el = document.querySelector(`.med-card[data-id="${id}"]`);
  }
  if (!el) {
    showToast("这盒已在药箱里", "success");
    return;
  }
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.add("flash");
  setTimeout(() => el.classList.remove("flash"), 1800);
}

/** 把识别结果落到表单：查到就整条预填，没查到就只把编码填进去 */
function applyPendingScan() {
  const pending = pendingScan;
  if (!pending) return;
  closeModal("scanModal");
  if (pending.result && pending.result.already_saved && pending.result.saved_id) {
    focusSavedCard(pending.result.saved_id);
    return;
  }
  if (pending.result && pending.result.found) {
    prefillAndOpen(pending.result);
    showToast(pending.result.message || "已查到药品信息，核对后保存", "success");
    return;
  }
  openForm(null);
  applyCodeToForm(pending.result || classifyCode(pending.code));
  showToast("补个名称保存后，下次扫同一个码会自动带出", "");
}

function applyCodeToForm(result) {
  if (!result) return;
  if (result.code_type === "trace") {
    $("fTrace").value = result.trace_code || "";
    $("fBarcode").value = result.barcode || "";
  } else if (result.code_type === "barcode") {
    $("fBarcode").value = result.barcode || "";
    $("fTrace").value = result.trace_code || "";
  } else {
    $("fBarcode").value = result.barcode || "";
    $("fTrace").value = result.trace_code || "";
  }
  if (result.expiry_date && !$("fExpiry").value) $("fExpiry").value = result.expiry_date;
  if (result.production_date && !$("fProd").value) $("fProd").value = result.production_date;
  if ($("fProd").value && $("fExpiry").value && !$("fShelfLife").value) {
    $("fShelfLife").value = monthsBetween($("fProd").value, $("fExpiry").value);
  }
  if (result.batch_no) {
    $("fRemark").value = ($("fRemark").value ? $("fRemark").value + " " : "") + "批号：" + result.batch_no;
  }
}

function prefillAndOpen(result) {
  openForm(null);
  $("fName").value = result.name || "";
  $("fSpec").value = result.specification || "";
  $("fManu").value = result.manufacturer || "";
  $("fSource").value = result.source_channel || "";
  $("fProd").value = result.production_date || "";
  $("fExpiry").value = result.expiry_date || "";
  $("fShelfLife").value = monthsBetween(result.production_date, result.expiry_date);
  $("fImage").value = result.image_url || "";
  $("fDaysAfterOpen").value = result.days_after_open || "";
  $("fRemark").value = result.remark || "";
  $("fQty").value = 1;
  setImagePreview(result.image_url || "");
  applyCodeToForm(result);
}

// ---------- 设置 ----------
async function openSettings() {
  try {
    const s = await API.getSettings();
    $("sThreshold").value = s.expiring_threshold_days;
    $("sReminderDays").value = s.reminder_days;
    $("sNotifyEnabled").checked = s.notify_enabled;
    $("sBarkEnabled").checked = s.bark_enabled;
    $("sBarkServer").value = s.bark_server;
    $("sBarkKey").value = s.bark_key;
    $("sWebhookEnabled").checked = s.webhook_enabled;
    $("sWebhookUrl").value = s.webhook_url;
    $("sDrugApi").value = s.drug_lookup_api;
    $("sOpenfdaEnabled").checked = s.openfda_enabled;
    $("userNameLabel").textContent = state.user || "—";
    $("accountAvatar").textContent = (state.user || "?").slice(0, 1);
    $("importResult").hidden = true;
    $("importResult").innerHTML = "";
    openModal("settingsModal");
  } catch (e) {
    showToast("读取设置失败：" + e.message, "error");
  }
}

async function saveSettings(e) {
  e.preventDefault();
  const data = {
    expiring_threshold_days: parseInt($("sThreshold").value, 10) || 60,
    reminder_days: $("sReminderDays").value.trim() || "60,30,7",
    notify_enabled: $("sNotifyEnabled").checked,
    bark_enabled: $("sBarkEnabled").checked,
    bark_server: $("sBarkServer").value.trim() || "https://api.day.app",
    bark_key: $("sBarkKey").value.trim(),
    webhook_enabled: $("sWebhookEnabled").checked,
    webhook_url: $("sWebhookUrl").value.trim(),
    drug_lookup_api: $("sDrugApi").value.trim(),
    openfda_enabled: $("sOpenfdaEnabled").checked,
  };
  try {
    await API.saveSettings(data);
    showToast("设置已保存", "success");
    closeModal("settingsModal");
    await refreshAll();
  } catch (err) {
    showToast("保存失败：" + err.message, "error");
  }
}

// ---------- 数据导入导出 ----------
async function exportCsv() {
  try {
    const resp = await fetch("/api/data/export");
    if (resp.status === 401) { Auth.onUnauthorized(); return; }
    if (!resp.ok) throw new Error(`导出失败 (${resp.status})`);
    const blob = await resp.blob();
    const match = (resp.headers.get("Content-Disposition") || "").match(/filename="([^"]+)"/);
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = match ? match[1] : "family-medications.csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    showToast("已导出 CSV", "success");
  } catch (e) {
    showToast(e.message || "导出失败", "error");
  }
}

async function importCsv(file) {
  const replace = $("sImportReplace").checked;
  if (replace && !confirm("导入会先清空药箱里现有的全部记录，确定继续吗？")) return;

  const box = $("importResult");
  box.hidden = false;
  box.textContent = "正在导入…";
  const form = new FormData();
  form.append("file", file);
  try {
    const resp = await fetch(`/api/data/import?mode=${replace ? "replace" : "append"}`, {
      method: "POST",
      body: form,
    });
    if (resp.status === 401) { Auth.onUnauthorized(); return; }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.detail || `导入失败 (${resp.status})`);

    const parts = [`共 ${data.total} 行`];
    if (data.added) parts.push(`新增 ${data.added} 条`);
    if (data.skipped) parts.push(`跳过重复 ${data.skipped} 条`);
    if (data.failed) parts.push(`失败 ${data.failed} 行`);
    box.innerHTML = `<b>${data.added ? "导入完成" : "没有新增记录"}</b> · ${escapeHtml(parts.join(" · "))}`;
    if (data.errors && data.errors.length) {
      box.innerHTML += data.errors
        .map((e) => `<div class="err-line">第 ${e.row} 行：${escapeHtml(e.message)}</div>`)
        .join("");
      if (data.failed > data.errors.length) {
        box.innerHTML += `<div class="err-line">其余 ${data.failed - data.errors.length} 行也有问题，未逐条列出</div>`;
      }
    }
    showToast(data.added ? `已导入 ${data.added} 条` : "没有新增记录", data.added ? "success" : "");
    await refreshAll();
  } catch (e) {
    box.innerHTML = `<span class="err-line">${escapeHtml(e.message || "导入失败")}</span>`;
    showToast(e.message || "导入失败", "error");
  } finally {
    $("importFile").value = "";
  }
}

// ---------- 事件绑定 ----------
function bindEvents() {
  $("authForm").addEventListener("submit", (e) => Auth.submit(e));
  $("authSwitch").addEventListener("click", () => Auth.show(Auth.mode === "login" ? "register" : "login"));

  document.querySelectorAll(".js-scan").forEach((b) => b.addEventListener("click", () => openScan("add")));
  document.querySelectorAll(".js-scan-search").forEach((b) => b.addEventListener("click", () => openScan("search")));
  document.querySelectorAll(".js-add").forEach((b) => b.addEventListener("click", () => openForm(null)));
  $("btnSettings").addEventListener("click", openSettings);
  $("btnAccount").addEventListener("click", openSettings);
  $("btnCancelForm").addEventListener("click", () => closeModal("formModal"));
  $("medForm").addEventListener("submit", submitForm);
  $("settingsForm").addEventListener("submit", saveSettings);
  $("btnLogout").addEventListener("click", () => Auth.logout());
  $("btnChangePwd").addEventListener("click", () => Auth.changePassword());

  // 数据备份：导出走下载，导入选文件后直接上传
  $("btnExportCsv").addEventListener("click", exportCsv);
  $("btnImportCsv").addEventListener("click", () => $("importFile").click());
  $("importFile").addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) importCsv(file);
  });

  // 药品图片上传（手机拍照，本地存储，不经第三方 API）
  initDateFields();
  initNameSuggest();
  $("fProd").addEventListener("input", syncExpiryFromShelfLife);
  $("fShelfLife").addEventListener("input", syncExpiryFromShelfLife);
  $("fImageFile").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const fd = new FormData();
    fd.append("file", file);
    try {
      showToast("图片上传中…");
      const resp = await fetch("/api/upload", { method: "POST", body: fd });
      if (resp.status === 401) { Auth.onUnauthorized(); return; }
      if (!resp.ok) {
        const d = await resp.json().catch(() => ({}));
        throw new Error(d.detail || "上传失败");
      }
      const data = await resp.json();
      setImagePreview(data.url);
      showToast("图片已上传", "success");
    } catch (err) {
      showToast("上传失败：" + err.message, "error");
    } finally {
      e.target.value = "";
    }
  });
  $("btnClearImage").addEventListener("click", () => setImagePreview(""));

  // 关闭按钮
  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.close));
  });
  // 点击遮罩关闭
  document.querySelectorAll(".modal").forEach((modal) => {
    modal.addEventListener("click", (e) => {
      if (e.target === modal) closeModal(modal.id);
    });
  });

  // 搜索（防抖，桌面与移动两个输入框同步）
  let searchTimer = null;
  const searchInputs = [$("searchInput"), $("searchInputMac")].filter(Boolean);
  searchInputs.forEach((input) => {
    input.addEventListener("input", (e) => {
      const val = e.target.value;
      searchInputs.forEach((other) => { if (other !== e.target) other.value = val; });
      $("clearSearch").hidden = !val.trim();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.keyword = val.trim();
        loadList();
      }, 280);
    });
  });
  $("clearSearch").addEventListener("click", () => {
    searchInputs.forEach((input) => { input.value = ""; });
    $("clearSearch").hidden = true;
    state.keyword = "";
    loadList();
  });

  // 状态筛选：移动端分段控件 + 桌面侧边栏，两者共用 setStatus
  $("statusFilter").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg");
    if (btn) setStatus(btn.dataset.status);
  });
  $("sidebarNav").addEventListener("click", (e) => {
    const btn = e.target.closest(".nav-item");
    if (btn) setStatus(btn.dataset.status);
  });

  // 排序
  $("sortSelect").addEventListener("change", (e) => {
    state.sort = e.target.value;
    loadList();
  });
  $("orderBtn").addEventListener("click", () => {
    state.order = state.order === "asc" ? "desc" : "asc";
    $("orderBtn").textContent = state.order === "asc" ? "↑" : "↓";
    loadList();
  });

  // 列表操作（事件委托）
  $("medList").addEventListener("click", async (e) => {
    const codeEl = e.target.closest(".med-code");
    if (codeEl) {
      await copyCode(codeEl.dataset.code);
      return;
    }
    const groupBtn = e.target.closest(".group-toggle");
    if (groupBtn) {
      const key = decodeURIComponent(groupBtn.dataset.group);
      if (state.expandedGroups.has(key)) state.expandedGroups.delete(key);
      else state.expandedGroups.add(key);
      renderList();
      return;
    }
    const card = e.target.closest(".med-card");
    if (!card) return;
    const id = parseInt(card.dataset.id, 10);
    const med = state.list.find((m) => m.id === id);
    if (!med) return;
    const btn = e.target.closest("button[data-action]");
    if (!btn) {          // 点卡片空白处看详情
      openDetail(med);
      return;
    }
    const action = btn.dataset.action;
    if (action === "edit") {
      openForm(med);
    } else if (action === "delete") {
      if (!confirm(`确定删除「${med.name}」吗？`)) return;
      try {
        await API.remove(id);
        showToast("已删除", "success");
        await refreshAll();
      } catch (err) { showToast("删除失败：" + err.message, "error"); }
    } else if (action === "plus") {
      try {
        await API.update(id, { quantity: med.quantity + 1 });
        await refreshAll();
      } catch (err) { showToast("操作失败：" + err.message, "error"); }
    } else if (action === "minus") {
      if (med.quantity <= 0) return;
      try {
        await API.consume(id);
        await refreshAll();
      } catch (err) { showToast("操作失败：" + err.message, "error"); }
    } else if (action === "open") {
      try {
        await API.request(`/api/medications/${id}/open`, { method: "POST" });
        showToast("已标记开封", "success");
        await refreshAll();
      } catch (err) { showToast("操作失败：" + err.message, "error"); }
    } else if (action === "finish") {
      try {
        await API.request(`/api/medications/${id}/finish`, { method: "POST" });
        showToast("已标记用完", "success");
        await refreshAll();
      } catch (err) { showToast("操作失败：" + err.message, "error"); }
    } else if (action === "unopened") {
      try {
        await API.request(`/api/medications/${id}/unopened`, { method: "POST" });
        showToast("已恢复未开封", "success");
        await refreshAll();
      } catch (err) { showToast("操作失败：" + err.message, "error"); }
    }
  });

  // 详情弹窗：点同款切换、点编码复制、进编辑
  $("detailBody").addEventListener("click", async (e) => {
    const codeEl = e.target.closest(".med-code");
    if (codeEl) { await copyCode(codeEl.dataset.code); return; }
    const box = e.target.closest(".same-item");
    if (!box) return;
    const next = detailBoxes.find((b) => b.id === Number(box.dataset.box));
    if (!next) return;
    detailCurrent = next;
    renderDetail(next);
  });
  $("btnDetailEdit").addEventListener("click", () => {
    if (!detailCurrent) return;
    const med = detailCurrent;
    closeModal("detailModal");
    openForm(med);
  });

  // 合并同款：把同款多盒合成一条，其他药才看得见
  try { state.mergeSame = localStorage.getItem("fm.mergeSame") === "1"; } catch (e) { state.mergeSame = false; }
  applyMergeState();
  $("mergeToggle").addEventListener("click", () => {
    state.mergeSame = !state.mergeSame;
    if (!state.mergeSame) state.expandedGroups.clear();
    try { localStorage.setItem("fm.mergeSame", state.mergeSame ? "1" : "0"); } catch (e) { /* 隐私模式忽略 */ }
    applyMergeState();
    renderList();
  });

  // 扫码手动查询
  async function queryManualCode() {
    const code = $("manualCode").value.trim();
    if (!code) return;
    scanHandled = false;
    $("scanResult").hidden = true;
    await onScanResult(code, "");
  }
  $("btnQueryCode").addEventListener("click", queryManualCode);
  $("manualCode").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); queryManualCode(); }
  });

  // 手电筒 / 切换摄像头 / 拍照识图
  $("btnTorch").addEventListener("click", async () => {
    const r = await Scanner.toggleTorch();
    if (!r.ok) {
      $("btnTorch").hidden = true;
      showToast("这个摄像头没有手电筒", "");
      return;
    }
    $("btnTorch").classList.toggle("active", r.on);
  });
  $("btnFlipCam").addEventListener("click", async () => {
    hideScanResult();
    scanHandled = false;
    showScanOverlay("正在切换摄像头…");
    const ok = await Scanner.switchCamera(scanCallbacks());
    if (!ok) {
      hideScanOverlay();
      showToast("没有其他可用的摄像头", "");
    }
  });
  $("scanFileInput").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;

    const shotUrl = URL.createObjectURL(file);
    scanHandled = false;
    $("scanResult").hidden = true;
    await Scanner.stop();          // 先释放摄像头，把算力留给解码
    $("scanFrame").hidden = true;
    $("scanShot").src = shotUrl;
    $("scanShot").hidden = false;
    $("scanStage").classList.add("found");
    showScanOverlay("正在识别图片…");
    $("scanStatus").textContent = "正在识别图片…";

    const r = await Scanner.scanImage(file);
    if (r.ok && r.message) {
      await onScanResult(String(r.message).trim(), shotUrl);
      return;
    }
    hideScanOverlay();
    $("scanStage").classList.remove("found");
    $("scanShot").hidden = true;
    $("scanShot").removeAttribute("src");
    const msg = r.message || "没识别出码，换个角度重拍一张";
    $("scanStatus").textContent = msg;
    showToast(msg, "error");
  });

  // 识别结果：填入表单 / 重新扫描
  $("btnUseResult").addEventListener("click", applyPendingScan);
  $("btnRescan").addEventListener("click", async () => {
    hideScanResult();
    await openScan(scanMode);
  });
  // 没查到时的按名称补录
  $("btnSearchDrug").addEventListener("click", runDrugSearch);
  $("srSearchInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); runDrugSearch(); }
  });
  $("srChips").addEventListener("click", (e) => {
    const chip = e.target.closest(".sr-chip");
    if (chip) showCommonGroup(chip.dataset.group);
  });
  $("srCandidates").addEventListener("click", (e) => {
    const btn = e.target.closest(".sr-candidate");
    if (!btn) return;
    const item = srCandidatesList[Number(btn.dataset.idx)];
    if (item) useCandidate(item);
  });

  // 设置内测试通知 / 立即检查
  $("btnTestNotify").addEventListener("click", async () => {
    try {
      await API.saveSettings({
        notify_enabled: $("sNotifyEnabled").checked,
        bark_enabled: $("sBarkEnabled").checked,
        bark_server: $("sBarkServer").value.trim() || "https://api.day.app",
        bark_key: $("sBarkKey").value.trim(),
        webhook_enabled: $("sWebhookEnabled").checked,
        webhook_url: $("sWebhookUrl").value.trim(),
      });
      const r = await API.testNotify();
      showToast("测试通知已发送：" + r.channels.join(", "), "success");
    } catch (err) { showToast("发送失败：" + err.message, "error"); }
  });
  $("btnRunCheck").addEventListener("click", async () => {
    try {
      const r = await API.runCheck();
      showToast(`检查完成：共 ${r.checked || 0} 条，推送 ${r.pushed || 0} 条`, "success");
    } catch (err) { showToast("检查失败：" + err.message, "error"); }
  });
}

// ---------- 版本号 ----------
async function loadVersion() {
  try {
    const h = await API.health();
    if (h && h.version) {
      $("versionLabel").textContent = "v" + h.version;
      $("sidebarVersion").textContent = "v" + h.version;
      $("authVersion").textContent = "版本 v" + h.version;
    }
    if (h && h.https_enabled && h.https_port) state.httpsPort = h.https_port;
  } catch (e) { /* 取不到就沿用 HTML 里的兜底值 */ }
}

// ---------- 启动 ----------
document.addEventListener("DOMContentLoaded", async () => {
  bindEvents();
  loadVersion();
  await Auth.init();
});

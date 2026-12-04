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
  consume(id) { return this.request(`/api/medications/${id}/consume`, { method: "POST" }); },
  lookup(code, name) {
    const params = new URLSearchParams();
    if (code) params.set("code", code);
    if (name) params.set("name", name);
    return this.request(`/api/lookup?${params.toString()}`);
  },
  getSettings() { return this.request("/api/settings"); },
  saveSettings(data) { return this.request("/api/settings", { method: "PUT", body: JSON.stringify(data) }); },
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
};

// ---------- 工具 ----------
function $(id) { return document.getElementById(id); }
function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
function icon(name) { return `<svg><use href="#i-${name}"/></svg>`; }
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

function renderList() {
  const container = $("medList");
  const empty = $("emptyState");
  if (!state.list.length) {
    container.innerHTML = "";
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  container.innerHTML = state.list.map((m) => {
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
            ${m.manufacturer ? `<span>厂家 <b>${escapeHtml(m.manufacturer)}</b></span>` : ""}
            ${m.source ? `<span>来源 <b>${escapeHtml(m.source)}</b></span>` : ""}
          </div>
          ${m.remark ? `<div class="med-remark">${escapeHtml(m.remark)}</div>` : ""}
        </div>
      </div>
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
  }).join("");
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

function initDateFields() {
  document.querySelectorAll(".date-field").forEach((wrap) => {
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
  $("fExpiry").value = med && med.expiry_date ? med.expiry_date : "";
  $("fQty").value = med ? med.quantity : 1;
  $("fImage").value = med ? med.image_url : "";
  $("fOpenState").value = med && med.open_state ? med.open_state : "unopened";
  $("fOpenedDate").value = med && med.opened_date ? med.opened_date : "";
  $("fDaysAfterOpen").value = med && med.days_after_open ? med.days_after_open : "";
  $("fRemark").value = med ? med.remark : "";
  setImagePreview(med ? med.image_url : "");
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

// ---------- 扫描 ----------
let scanHandled = false;

async function openScan() {
  scanHandled = false;
  $("manualCode").value = "";
  $("scanStatus").textContent = "";
  openModal("scanModal");
  const ok = await Scanner.start("reader", onScanResult, (err) => {
    $("scanStatus").textContent = err;
  });
  if (!ok) {
    $("scanStatus").textContent = $("scanStatus").textContent || "摄像头不可用，可手动输入编码";
  }
}

async function onScanResult(code) {
  if (scanHandled) return;
  scanHandled = true;
  $("scanStatus").textContent = "识别到：" + code + "，正在查询…";
  try {
    const result = await API.lookup(code, "");
    await Scanner.stop();
    closeModal("scanModal");
    if (result.found) {
      showToast("已查询到药品信息", "success");
      prefillAndOpen(result);
    } else {
      openForm(null);
      $("fBarcode").value = /^\d+$/.test(code) ? code : "";
      $("fTrace").value = /^\d+$/.test(code) ? "" : code;
      showToast("未查询到信息，请手动补充", "error");
    }
  } catch (err) {
    scanHandled = false;
    $("scanStatus").textContent = "查询失败：" + err.message;
  }
}

function prefillAndOpen(result) {
  openForm(null);
  $("fName").value = result.name || "";
  $("fSpec").value = result.specification || "";
  $("fManu").value = result.manufacturer || "";
  $("fSource").value = result.source_channel || "";
  $("fBarcode").value = result.barcode || "";
  $("fTrace").value = result.trace_code || "";
  $("fProd").value = result.production_date || "";
  $("fExpiry").value = result.expiry_date || "";
  $("fImage").value = result.image_url || "";
  $("fDaysAfterOpen").value = result.days_after_open || "";
  $("fRemark").value = result.remark || "";
  $("fQty").value = 1;
  setImagePreview(result.image_url || "");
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

// ---------- 事件绑定 ----------
function bindEvents() {
  $("authForm").addEventListener("submit", (e) => Auth.submit(e));
  $("authSwitch").addEventListener("click", () => Auth.show(Auth.mode === "login" ? "register" : "login"));

  document.querySelectorAll(".js-scan").forEach((b) => b.addEventListener("click", openScan));
  document.querySelectorAll(".js-add").forEach((b) => b.addEventListener("click", () => openForm(null)));
  $("btnSettings").addEventListener("click", openSettings);
  $("btnAccount").addEventListener("click", openSettings);
  $("btnCancelForm").addEventListener("click", () => closeModal("formModal"));
  $("medForm").addEventListener("submit", submitForm);
  $("settingsForm").addEventListener("submit", saveSettings);
  $("btnLogout").addEventListener("click", () => Auth.logout());
  $("btnChangePwd").addEventListener("click", () => Auth.changePassword());

  // 药品图片上传（手机拍照，本地存储，不经第三方 API）
  initDateFields();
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
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const card = e.target.closest(".med-card");
    const id = parseInt(card.dataset.id, 10);
    const med = state.list.find((m) => m.id === id);
    if (!med) return;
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

  // 扫码手动查询
  async function queryManualCode() {
    const code = $("manualCode").value.trim();
    if (!code) return;
    $("scanStatus").textContent = "正在查询 " + code + "…";
    await onScanResult(code);
  }
  $("btnQueryCode").addEventListener("click", queryManualCode);
  $("manualCode").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); queryManualCode(); }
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
  } catch (e) { /* 取不到就沿用 HTML 里的兜底值 */ }
}

// ---------- 启动 ----------
document.addEventListener("DOMContentLoaded", async () => {
  bindEvents();
  loadVersion();
  await Auth.init();
});

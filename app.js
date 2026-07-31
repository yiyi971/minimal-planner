/* 极简规划 —— 待办 / 日程 / 事务规划（PWA + Supabase 同步） */
(function () {
  "use strict";

  const LS_ITEMS = "jp_items";
  const LS_CFG = "jp_cfg";

  // 内置 Supabase 配置（已固化，换设备无需再填；设置页可覆盖）
  const DEFAULT_CFG = {
    url: "https://fxrwwdypmsdbvdglxxda.supabase.co",
    key: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZ4cnd3ZHlwbXNkYnZkZ2x4eGRhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUzOTU5NTEsImV4cCI6MjEwMDk3MTk1MX0.7GBX6jnvQxFkma0BGTR-f6ed9vGFRs6o7EiUHaPdaA0",
  };

  let items = [];
  let client = null;
  let session = null;
  let currentUser = null;

  let curTab = "todo";
  let calYear, calMonth; // 当前显示的年月
  let selDate = todayStr(); // 日程选中日期
  let editing = null; // {id, type}

  // ---------- 工具 ----------
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  function uid() { return crypto.randomUUID(); }
  function nowISO() { return new Date().toISOString(); }
  function todayStr() { return fmtDate(new Date()); }
  function fmtDate(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }
  function parseDate(s) {
    const [y, m, d] = s.split("-").map(Number);
    return new Date(y, m - 1, d);
  }
  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  const STATUS_DEFAULT = { todo: "pending", schedule: "scheduled", task: "planned" };
  const STATUS_DONE = "done";
  function isDone(it) { return it.status === STATUS_DONE; }

  let toastTimer = null;
  function toast(msg) {
    const t = $("#toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 1900);
  }

  function setSync(state) {
    const dot = $("#syncState");
    dot.className = "sync-dot " + state;
    dot.title = state === "online" ? "已连接云端" : state === "syncing" ? "同步中…" : "本地模式";
  }

  // ---------- 本地存储 ----------
  function loadLocal() {
    try { items = JSON.parse(localStorage.getItem(LS_ITEMS) || "[]"); }
    catch (e) { items = []; }
    normalizeAll();
  }
  function saveLocal() { localStorage.setItem(LS_ITEMS, JSON.stringify(items)); }
  function getCfg() {
    let c = null;
    try { c = JSON.parse(localStorage.getItem(LS_CFG) || "null"); } catch (e) {}
    if (c && c.url && c.key) return c;
    return DEFAULT_CFG;
  }
  function setCfg(c) { localStorage.setItem(LS_CFG, JSON.stringify(c)); }

  // ---------- 数据访问 ----------
  function liveItems() { return items.filter((i) => !i.deleted_at); }
  function byId(id) { return items.find((i) => i.id === id); }

  // 旧数据可能只有单日 date（截止/日期），迁移为起止区间（仅 todo/task）
  function normalizeItem(it) {
    if (it.type === "todo" || it.type === "task") {
      if (it.start_date == null && it.date) it.start_date = it.date;
      if (it.end_date == null && it.start_date) it.end_date = it.start_date;
    }
    return it;
  }
  function normalizeAll() { items.forEach(normalizeItem); }

  // 某条目是否覆盖指定日期（用于同步到日程）
  function coversDate(it, ds) {
    if (it.type === "schedule") return it.date === ds;
    const s = it.start_date, e = it.end_date || it.start_date;
    return !!s && ds >= s && ds <= e;
  }

  function newItem(type) {
    return {
      id: uid(), type,
      title: "", note: "", date: null, time: null,
      start_date: null, end_date: null,
      status: STATUS_DEFAULT[type], priority: 2, position: 0,
      created_at: nowISO(), updated_at: nowISO(), deleted_at: null,
    };
  }

  function upsertLocal(it) {
    const idx = items.findIndex((x) => x.id === it.id);
    if (idx >= 0) items[idx] = it; else items.push(it);
  }

  // 本地变更后统一入口：写本地 + 可选同步
  async function commit(it, { sync = true } = {}) {
    it.updated_at = nowISO();
    upsertLocal(it);
    saveLocal();
    if (sync && client && currentUser) {
      try {
        const row = { ...it, user_id: currentUser.id };
        const { error } = await client.from("items").upsert(row);
        if (error) console.warn("upsert error", error);
      } catch (e) { console.warn("upsert failed", e); }
    }
    renderAll();
  }

  async function removeItem(id, { sync = true } = {}) {
    const it = byId(id);
    if (!it) return;
    it.deleted_at = nowISO();
    it.updated_at = nowISO();
    saveLocal();
    if (sync && client && currentUser) {
      try {
        const { error } = await client.from("items").upsert({ ...it, user_id: currentUser.id });
        if (error) console.warn("delete upsert error", error);
      } catch (e) { console.warn("delete failed", e); }
    }
    renderAll();
  }

  async function toggleDone(id) {
    const it = byId(id);
    if (!it) return;
    it.status = isDone(it) ? STATUS_DEFAULT[it.type] : STATUS_DONE;
    await commit(it);
  }

  // ---------- Supabase ----------
  function ensureClient() {
    if (client) return client;
    const cfg = getCfg();
    if (!cfg || !cfg.url || !cfg.key) return null;
    if (typeof window.supabase === "undefined") { toast("网络加载中，请稍候"); return null; }
    try {
      client = window.supabase.createClient(cfg.url, cfg.key, {
        auth: { persistSession: true, storage: window.localStorage, autoRefreshToken: true },
      });
    } catch (e) { console.warn(e); return null; }
    return client;
  }

  async function pullAndRender() {
    if (!client || !currentUser) return;
    setSync("syncing");
    try {
      const { data, error } = await client.from("items").select("*");
      if (error) { toast("拉取失败：" + error.message); setSync("offline"); return; }
      mergeRemote(data || []);
      saveLocal();
      // 把本地（可能离线新增）推上去，保证一致
      for (const it of items) {
        await client.from("items").upsert({ ...it, user_id: currentUser.id });
      }
      setSync("online");
    } catch (e) {
      console.warn(e); setSync("offline");
    }
    renderAll();
  }

  function mergeRemote(remote) {
    const remoteById = {};
    remote.forEach((r) => { remoteById[r.id] = r; });
    // 本地已存在：以 updated_at 较新者为准；远端删除则本地删除
    items = items.filter((local) => {
      const r = remoteById[local.id];
      if (!r) return true; // 本地独有，保留
      if (r.deleted_at) return false; // 远端已删
      if (new Date(r.updated_at) > new Date(local.updated_at)) {
        return true; // 占位，稍后替换
      }
      return true;
    });
    // 替换/新增
    remote.forEach((r) => {
      if (r.deleted_at) return;
      const idx = items.findIndex((x) => x.id === r.id);
      if (idx >= 0) {
        if (new Date(r.updated_at) > new Date(items[idx].updated_at)) items[idx] = r;
      } else {
        items.push(r);
      }
    });
    normalizeAll();
  }

  function setupRealtime() {
    if (!client || !currentUser) return;
    try {
      client.channel("jp-items")
        .on("postgres_changes", {
          event: "*", schema: "public", table: "items",
          filter: `user_id=eq.${currentUser.id}`,
        }, () => { pullAndRender(); })
        .subscribe();
    } catch (e) { console.warn("realtime", e); }
  }

  // ---------- 渲染：通用 ----------
  function metaLine(it, tag) {
    const parts = [];
    if (it.type === "schedule") {
      if (it.date) parts.push(`${it.date}`);
      if (it.time) parts.push(`${it.time}`);
    } else if (it.start_date) {
      const e = it.end_date && it.end_date !== it.start_date ? ` → ${it.end_date}` : "";
      parts.push(`${it.start_date}${e}`);
    }
    if (it.priority && it.type === "task") {
      parts.push(`<span class="pri" data-p="${it.priority}"><i></i><i></i><i></i></span>`);
    }
    const joined = parts.join(" · ");
    return tag ? `<span class="src-tag">${escapeHtml(tag)}</span>${joined}` : joined;
  }

  function itemHTML(it, opts = {}) {
    const done = isDone(it);
    let inner = "";
    if (it.type === "task" && !opts.simpleCheck) {
      const order = ["planned", "doing", "done"];
      const idx = order.indexOf(it.status);
      const left = idx > 0 ? order[idx - 1] : null;
      const right = idx < order.length - 1 ? order[idx + 1] : null;
      inner = `
        <div class="check" data-act="toggle" data-id="${it.id}"></div>
        <div class="body" data-act="edit" data-id="${it.id}">
          <div class="title">${escapeHtml(it.title)}</div>
          ${it.note ? `<div class="note">${escapeHtml(it.note)}</div>` : ""}
          <div class="move-row">
            <button data-act="move" data-to="${left || ""}" data-id="${it.id}" ${left ? "" : "disabled"}>← ${left ? ({planned:"规划中",doing:"进行中",done:"已完成"})[left] : ""}</button>
            <button data-act="move" data-to="${right || ""}" data-id="${it.id}" ${right ? "" : "disabled"}>${right ? ({planned:"规划中",doing:"进行中",done:"已完成"})[right] : ""} →</button>
          </div>
        </div>`;
    } else {
      const tag = opts.inSchedule && it.type !== "schedule"
        ? (it.type === "todo" ? "待办" : "规划") : null;
      const showMeta = it.start_date || it.date || (it.type === "schedule" && it.time) || it.note;
      inner = `
        <div class="check" data-act="toggle" data-id="${it.id}"></div>
        <div class="body" data-act="edit" data-id="${it.id}">
          <div class="title">${escapeHtml(it.title)}</div>
          ${showMeta ? `<div class="meta">${metaLine(it, tag)}</div>` : ""}
          ${it.note && it.type !== "task" ? `<div class="note">${escapeHtml(it.note)}</div>` : ""}
        </div>`;
    }
    return `<li class="item ${done ? "done" : ""}" data-id="${it.id}">${inner}</li>`;
  }

  // ---------- 渲染：待办 ----------
  function renderTodo() {
    const list = liveItems().filter((i) => i.type === "todo");
    list.sort((a, b) => {
      if (isDone(a) !== isDone(b)) return isDone(a) ? 1 : -1;
      if ((a.start_date || "") !== (b.start_date || "")) return (a.start_date || "9999") < (b.start_date || "9999") ? -1 : 1;
      if (a.priority !== b.priority) return b.priority - a.priority;
      return a.updated_at < b.updated_at ? 1 : -1;
    });
    const ul = $("#todoList");
    ul.innerHTML = list.map((it) => itemHTML(it)).join("");
    $("#todoCount").textContent = `${list.filter((i) => !isDone(i)).length} / ${list.length}`;
    $("#todoEmpty").hidden = list.length > 0;
  }

  // ---------- 渲染：日程 ----------
  function renderSchedule() {
    const y = calYear, m = calMonth;
    $("#monthLabel").textContent = `${y} 年 ${m + 1} 月`;
    const first = new Date(y, m, 1);
    const startDow = first.getDay();
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const prevDays = new Date(y, m, 0).getDate();
    const cal = $("#calendar");
    let cells = "";
    const dow = ["日", "一", "二", "三", "四", "五", "六"];
    dow.forEach((d) => { cells += `<div class="cal-dow">${d}</div>`; });
    for (let i = 0; i < startDow; i++) {
      const d = prevDays - startDow + 1 + i;
      cells += `<div class="cal-cell out">${d}</div>`;
    }
    const today = todayStr();
    const dotDates = new Set(); // 原生日程 + 事务规划：小圆点
    const ringDates = new Set(); // 待办：日期加圈
    liveItems().forEach((i) => {
      const mark = (ds) => {
        if (i.type === "todo") ringDates.add(ds);
        else dotDates.add(ds);
      };
      if (i.type === "schedule") {
        if (i.date) mark(i.date);
      } else if (i.start_date) {
        let d = parseDate(i.start_date);
        const e = parseDate(i.end_date || i.start_date);
        while (d <= e) { mark(fmtDate(d)); d.setDate(d.getDate() + 1); }
      }
    });
    for (let d = 1; d <= daysInMonth; d++) {
      const ds = `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const cls = ["cal-cell"];
      if (ds === today) cls.push("today");
      if (ds === selDate) cls.push("sel");
      if (dotDates.has(ds)) cls.push("has");
      if (ringDates.has(ds)) cls.push("has-todo");
      cells += `<div class="${cls.join(" ")}" data-date="${ds}"><span class="cal-num">${d}</span></div>`;
    }
    const totalCells = startDow + daysInMonth;
    const trailing = (7 - (totalCells % 7)) % 7;
    for (let i = 1; i <= trailing; i++) cells += `<div class="cal-cell out">${i}</div>`;
    cal.innerHTML = cells;

    // 当日安排：日程事件 + 覆盖当天的待办/事务
    const daySched = liveItems()
      .filter((i) => i.type === "schedule" && i.date === selDate)
      .sort((a, b) => {
        if ((a.time || "99:99") !== (b.time || "99:99")) return (a.time || "99:99") < (b.time || "99:99") ? -1 : 1;
        return a.updated_at < b.updated_at ? 1 : -1;
      });
    const dayTasks = liveItems()
      .filter((i) => i.type !== "schedule" && coversDate(i, selDate))
      .sort((a, b) => {
        if ((a.start_date || "") !== (b.start_date || "")) return (a.start_date || "9999") < (b.start_date || "9999") ? -1 : 1;
        return a.updated_at < b.updated_at ? 1 : -1;
      });
    let dayHTML = daySched.map((it) => itemHTML(it, { inSchedule: true })).join("");
    if (dayTasks.length) {
      dayHTML += `<li class="day-sep">待办 / 规划</li>`;
      dayHTML += dayTasks.map((it) => itemHTML(it, { inSchedule: true, simpleCheck: true })).join("");
    }
    const dl = $("#scheduleList");
    dl.innerHTML = dayHTML;
    const pd = parseDate(selDate);
    $("#dayLabel").textContent = `${selDate} 周${["日", "一", "二", "三", "四", "五", "六"][pd.getDay()]}`;
    $("#scheduleEmpty").hidden = (daySched.length + dayTasks.length) > 0;
  }

  // ---------- 渲染：规划 ----------
  function renderPlan() {
    const order = ["planned", "doing", "done"];
    order.forEach((st) => {
      const list = liveItems().filter((i) => i.type === "task" && i.status === st)
        .sort((a, b) => (a.position - b.position) || (a.updated_at < b.updated_at ? 1 : -1));
      $(`#planList-${st}`).innerHTML = list.map((it) => itemHTML(it)).join("");
      $(`#planCount-${st}`).textContent = list.length;
    });
  }

  function renderAll() {
    if (curTab === "todo") renderTodo();
    else if (curTab === "schedule") renderSchedule();
    else if (curTab === "plan") renderPlan();
  }

  // ---------- 标签页切换 ----------
  function switchTab(tab) {
    curTab = tab;
    $$(".view").forEach((v) => { v.hidden = v.dataset.view !== tab; });
    $$(".tab").forEach((t) => { t.classList.toggle("active", t.dataset.tab === tab); });
    renderAll();
  }

  // ---------- 编辑弹层 ----------
  function openEdit(type, id) {
    editing = { type, id };
    let it;
    if (id) it = byId(id); else { it = newItem(type); editing.draft = it; }
    $("#sheetTitle").textContent = id ? "编辑" : (type === "todo" ? "新建待办" : type === "schedule" ? "新建安排" : "新建规划");
    $("#editTitle").value = it ? it.title : "";
    $("#editNote").value = it ? (it.note || "") : "";
    // 日期/时间字段显示
    const isRange = type === "todo" || type === "task";
    $("#editDateField").hidden = false;
    $("#editDateLabel").textContent = isRange ? "开始日期" : "日期";
    $("#editDate").value = it && (it.start_date || it.date) ? (it.start_date || it.date) : (type === "schedule" && !id ? selDate : "");
    $("#editDateEndField").hidden = !isRange;
    $("#editDateEnd").value = it && it.end_date && it.end_date !== it.start_date ? it.end_date : "";
    $("#editTimeField").hidden = type !== "schedule";
    $("#editTime").value = it && it.time ? it.time : "";
    $("#editPriorityField").hidden = type === "schedule";
    // 优先级
    const pri = it ? it.priority : 2;
    $$("#editPriority button").forEach((b) => b.classList.toggle("on", Number(b.dataset.v) === pri));
    $("#sheet").hidden = false;
    $("#sheetMask").hidden = false;
    setTimeout(() => $("#editTitle").focus(), 50);
  }
  function closeEdit() {
    $("#sheet").hidden = true; $("#sheetMask").hidden = true; editing = null;
  }

  async function saveEdit() {
    if (!editing) return;
    const title = $("#editTitle").value.trim();
    if (!title) { toast("标题不能为空"); return; }
    let it = editing.id ? byId(editing.id) : editing.draft;
    if (!it) { it = newItem(editing.type); }
    it.type = editing.type;
    it.title = title;
    it.note = $("#editNote").value.trim();
    if (editing.type === "schedule") {
      it.date = $("#editDate").value || null;
      it.time = $("#editTime").value || null;
      it.start_date = null;
      it.end_date = null;
    } else {
      const sd = $("#editDate").value || null;
      const ed = $("#editDateEnd").value || null;
      it.start_date = sd;
      it.end_date = (ed && ed !== sd) ? ed : (sd || null);
      it.date = null;
      it.time = null;
    }
    const priBtn = $("#editPriority button.on");
    it.priority = priBtn ? Number(priBtn.dataset.v) : 2;
    if (!editing.id) {
      // 新事务放到末尾
      if (editing.type === "task") {
        const cnt = liveItems().filter((x) => x.type === "task" && x.status === it.status).length;
        it.position = cnt;
      }
    }
    await commit(it);
    closeEdit();
    toast("已保存");
  }

  // ---------- 设置抽屉 ----------
  function showDrawerMain() {
    $("#drawerMain").hidden = false;
    $("#drawerCfg").hidden = true;
  }
  function openSettings() {
    showDrawerMain();
    updateAuthUI();
    $("#drawer").hidden = false; $("#drawerMask").hidden = false;
  }
  function closeSettings() { $("#drawer").hidden = true; $("#drawerMask").hidden = true; }

  function openCfgPane() {
    const cfg = getCfg() || {};
    $("#cfgUrl").value = cfg.url || "";
    $("#cfgKey").value = cfg.key || "";
    $("#drawerMain").hidden = true;
    $("#drawerCfg").hidden = false;
  }

  function updateAuthUI() {
    const hasCfg = (() => { const c = getCfg(); return c && c.url && c.key; })();
    if (currentUser) {
      $("#loginForm").hidden = true;
      $("#userArea").hidden = false;
      $("#userEmail").textContent = currentUser.email || "";
    } else {
      $("#loginForm").hidden = false;
      $("#userArea").hidden = true;
    }
    if (!hasCfg) {
      $("#authHint").textContent = "请先进入「修改 Supabase 配置」填写并保存。";
    } else if (!currentUser) {
      $("#authHint").textContent = "还没有账号？直接点「注册」用邮箱创建。";
    } else {
      $("#authHint").textContent = "";
    }
  }

  // ---------- 导入 / 导出 ----------
  function exportJSON() {
    const blob = new Blob([JSON.stringify(items, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `极简规划备份_${todayStr()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function importJSON(file) {
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const data = JSON.parse(reader.result);
        if (!Array.isArray(data)) throw new Error("格式错误");
        items = data;
        normalizeAll();
        saveLocal();
        if (client && currentUser) {
          for (const it of items) await client.from("items").upsert({ ...it, user_id: currentUser.id });
        }
        renderAll();
        toast("导入成功");
      } catch (e) { toast("导入失败：文件格式不正确"); }
    };
    reader.readAsText(file);
  }

  // ---------- 事件绑定 ----------
  function bind() {
    // 标签页
    $$(".tab").forEach((t) => t.addEventListener("click", () => switchTab(t.dataset.tab)));

    // 待办添加
    $("#todoAddForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const title = $("#todoInput").value.trim();
      if (!title) return;
      const it = newItem("todo");
      it.title = title;
      const sd = $("#todoDateStart").value || null;
      const ed = $("#todoDateEnd").value || null;
      it.start_date = sd;
      it.end_date = (ed && ed !== sd) ? ed : (sd || null);
      await commit(it);
      $("#todoInput").value = "";
      $("#todoDateStart").value = "";
      $("#todoDateEnd").value = "";
    });

    // 列表点击（事件委托）
    document.addEventListener("click", async (e) => {
      const actEl = e.target.closest("[data-act]");
      if (!actEl) return;
      const id = actEl.dataset.id;
      const act = actEl.dataset.act;
      if (act === "toggle") { await toggleDone(id); }
      else if (act === "edit") { const it = byId(id); if (it) openEdit(it.type, id); }
      else if (act === "move") {
        const to = actEl.dataset.to;
        if (!to) return;
        const it = byId(id);
        if (!it) return;
        it.status = to;
        await commit(it);
      }
    });

    // 月历导航
    $("#prevMonth").addEventListener("click", () => {
      calMonth--; if (calMonth < 0) { calMonth = 11; calYear--; } renderSchedule();
    });
    $("#nextMonth").addEventListener("click", () => {
      calMonth++; if (calMonth > 11) { calMonth = 0; calYear++; } renderSchedule();
    });
    $("#calendar").addEventListener("click", (e) => {
      const cell = e.target.closest("[data-date]");
      if (!cell) return;
      selDate = cell.dataset.date;
      renderSchedule();
    });

    // 日程/事务 新建
    $("#addScheduleBtn").addEventListener("click", () => openEdit("schedule", null));
    $("#addPlanBtn").addEventListener("click", () => openEdit("task", null));

    // 设置抽屉
    $("#openSettings").addEventListener("click", openSettings);
    $("#closeSettings").addEventListener("click", closeSettings);
    $("#drawerMask").addEventListener("click", closeSettings);
    $("#saveCfg").addEventListener("click", () => {
      const url = $("#cfgUrl").value.trim();
      const key = $("#cfgKey").value.trim();
      if (!url || !key) { toast("请填写完整配置"); return; }
      setCfg({ url, key });
      client = null; // 重置客户端
      const c = ensureClient();
      if (c) { toast("配置已保存"); bootAuth(c); }
      else { toast("配置已保存，正在连接…"); }
      updateAuthUI();
      showDrawerMain(); // 保存后返回设置主页面
    });

    // 进入 / 返回 Supabase 配置二级页面
    $("#openCfgPane").addEventListener("click", openCfgPane);
    $("#cfgBack").addEventListener("click", showDrawerMain);

    // 登录 / 注册
    $("#loginBtn").addEventListener("click", () => doAuth("login"));
    $("#signupBtn").addEventListener("click", () => doAuth("signup"));
    $("#logoutBtn").addEventListener("click", async () => {
      if (client) await client.auth.signOut();
      session = null; currentUser = null; client = null;
      setSync("offline"); updateAuthUI(); toast("已退出");
    });
    $("#syncNowBtn").addEventListener("click", () => pullAndRender());

    // 导入导出
    $("#exportBtn").addEventListener("click", exportJSON);
    $("#importBtn").addEventListener("click", () => $("#importFile").click());
    $("#importFile").addEventListener("change", (e) => { if (e.target.files[0]) importJSON(e.target.files[0]); });

    // 编辑弹层
    $("#sheetClose").addEventListener("click", closeEdit);
    $("#sheetMask").addEventListener("click", closeEdit);
    $("#editSave").addEventListener("click", saveEdit);
    $("#editDelete").addEventListener("click", async () => {
      if (editing && editing.id) { await removeItem(editing.id); closeEdit(); toast("已删除"); }
      else { closeEdit(); }
    });
    $$("#editPriority button").forEach((b) =>
      b.addEventListener("click", () => {
        $$("#editPriority button").forEach((x) => x.classList.remove("on"));
        b.classList.add("on");
      })
    );
  }

  // ---------- 鉴权流程 ----------
  async function bootAuth(c) {
    try {
      const { data } = await c.auth.getSession();
      session = data.session;
      if (session) {
        currentUser = session.user;
        setSync("online");
        await pullAndRender();
        setupRealtime();
      } else {
        setSync("offline");
      }
    } catch (e) { console.warn(e); setSync("offline"); }
    updateAuthUI();
  }

  async function doAuth(mode) {
    const email = $("#authEmail").value.trim();
    const pass = $("#authPass").value;
    if (!email || !pass) { toast("请输入邮箱和密码"); return; }
    const c = ensureClient();
    if (!c) { toast("请先保存 Supabase 配置"); return; }
    $("#authHint").textContent = mode === "signup" ? "注册中…" : "登录中…";
    try {
      let res;
      if (mode === "signup") res = await c.auth.signUp({ email, password: pass });
      else res = await c.auth.signInWithPassword({ email, password: pass });
      if (res.error) { $("#authHint").textContent = "错误：" + res.error.message; return; }
      if (mode === "signup" && res.data.session === null) {
        $("#authHint").textContent = "注册成功，请查收确认邮件后登录（或在 Supabase 后台关闭邮箱确认）。";
        return;
      }
      session = res.data.session;
      currentUser = res.data.user;
      setSync("online");
      await pullAndRender();
      setupRealtime();
      updateAuthUI();
      toast("登录成功");
    } catch (e) {
      $("#authHint").textContent = "出错：" + (e.message || e);
    }
  }

  // ---------- Service Worker ----------
  function registerSW() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }
  }

  // ---------- 启动 ----------
  async function boot() {
    loadLocal();
    const d = new Date();
    calYear = d.getFullYear(); calMonth = d.getMonth();
    bind();
    const c = ensureClient();
    if (c) {
      await bootAuth(c);
    } else {
      setSync("offline");
    }
    switchTab("todo");
    renderAll();
    updateAuthUI();
    registerSW();
  }

  document.addEventListener("DOMContentLoaded", boot);
})();

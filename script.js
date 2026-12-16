/* CafQ: หน้าเจ้าหน้าที่และจอแสดงคิว
 * ขั้นตอนงาน 3 ขั้น: รอดำเนินการ -> กำลังทำ -> เสร็จสิ้น (ยกเลิกได้ก่อนเสร็จสิ้น)
 * ทั้งสองหน้าใช้ API_URL ตัวเดียวกันด้านล่าง: ถ้า deploy Apps Script ใหม่ ให้แก้ที่นี่ที่เดียว */
(function () {
  "use strict";

  /* ---------- ตั้งค่า ---------- */
  var CONFIG = {
    // URL ของ Web App (ต้องเป็น deployment ล่าสุด: Deploy > Manage deployments > Edit > New version)
    API_URL: "https://script.google.com/macros/s/AKfycbxcDShvxdF-LZ9owyI70zpsHYX2PzhPQLjgzZmAjMhHVGuR36R0q7txjpCHICFiLEE/exec",
    POLL_MS: 5000,          // ดึงข้อมูลทุกกี่มิลลิวินาที
    POLL_MAX_MS: 30000,     // ถ้าเชื่อมต่อไม่ได้ จะค่อย ๆ รอนานขึ้นถึงค่านี้
    STAFF_DONE_LIMIT: 30,   // จำนวนออเดอร์ที่เสร็จแล้วที่แสดงในหน้าเจ้าหน้าที่
    BOARD_READY_LIMIT: 12,  // จำนวนคิวที่พร้อมรับบนจอแสดงคิว
    BOARD_CANCEL_LIMIT: 12, // จำนวนคิวที่ยกเลิกบนจอแสดงคิว
    FRESH_MS: 8000,         // ไฮไลต์คิวที่เพิ่งเปลี่ยนสถานะนานกี่มิลลิวินาที
    TZ: "Asia/Bangkok"      // เขตเวลาที่ใช้ตัดวัน (ตรงกับ Google Sheet: GMT+07:00)
  };

  /* สถานะทั้งหมด (ตรงกับค่าใน Google Sheet) */
  var S = {
    PENDING: "รอดำเนินการ",
    ACCEPTED: "รับออเดอร์แล้ว", // สถานะเก่า: แสดงเป็น "กำลังทำ" (ดู normalize)
    COOKING: "กำลังทำ",
    DONE: "เสร็จสิ้น",
    CANCELLED: "ยกเลิก"
  };
  var NEXT = {};
  NEXT[S.PENDING] = { to: S.COOKING, label: "เริ่มทำ" };
  NEXT[S.COOKING] = { to: S.DONE,    label: "ทำเสร็จแล้ว" };
  var CANCELLABLE = [S.PENDING, S.COOKING];

  /* ---------- ตัวช่วย ---------- */
  function $(id) { return document.getElementById(id); }
  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  var store = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  };
  function toast(msg, bad) {
    var el = document.createElement("div");
    el.className = "toast" + (bad ? " bad" : "");
    el.textContent = msg;
    $("toasts").appendChild(el);
    setTimeout(function () { el.remove(); }, 3500);
  }

  /* ---------- วันที่ตามเวลากรุงเทพฯ ---------- */
  var dayFmt = null;
  try { dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: CONFIG.TZ, year: "numeric", month: "2-digit", day: "2-digit" }); } catch (e) {}
  function bkkDay(ms) {
    if (dayFmt) return dayFmt.format(new Date(ms));          // รูปแบบ YYYY-MM-DD
    return new Date(ms + 7 * 3600000).toISOString().slice(0, 10); // สำรอง: UTC+7
  }
  function toMs(v) {
    if (typeof v === "number") return v > 0 ? v : 0;
    var n = Number(v);
    if (v !== "" && v != null && isFinite(n)) return n > 0 ? n : 0;
    var t = Date.parse(v);
    return isFinite(t) ? t : 0;
  }
  /* ออเดอร์ที่ยังไม่จบ (รอ/กำลังทำ) แสดงเสมอ ส่วนเสร็จสิ้น/ยกเลิก แสดงเฉพาะที่เปลี่ยนสถานะวันนี้
     (ชั้นป้องกันที่สองจากฝั่งเว็บ ชั้นหลักอยู่ที่ Apps Script) ถ้าไม่มีเวลา จะแสดงไว้ก่อนเพื่อไม่ให้ออเดอร์หาย */
  function isCurrent(o) {
    if (o.status !== S.DONE && o.status !== S.CANCELLED) return true;
    return !o.updatedAt || bkkDay(o.updatedAt) === bkkDay(Date.now());
  }

  /* ---------- สถานะของหน้าเว็บ ---------- */
  var state = {
    orders: [], sig: "", query: "", view: "",
    fails: 0, lastOk: 0, syncCls: "", timer: null,
    busy: {}, cancelId: null, selectedShop: "",
    loaded: false,                     // เคยดึงข้อมูลสำเร็จแล้วหรือยัง (ใช้แยก "กำลังโหลด" ออกจาก "ไม่มีออเดอร์")
    seen: { prep: null, ready: null, cancel: null }, fresh: {}, // ใช้ไฮไลต์คิวที่เพิ่งเปลี่ยนสถานะ
    shops: [], staffShop: "",
    token: null // ได้จากเซิร์ฟเวอร์หลังใส่รหัสถูกต้อง (เก็บในหน่วยความจำเท่านั้น)
  };
  var inflight = null;

  /* ---------- เรียก API ---------- */
  function request(url, options) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 15000);
    options.redirect = "follow";
    options.signal = ctrl.signal;
    return fetch(url, options).then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json();
    }).finally(function () { clearTimeout(timer); });
  }
  function getBoard() {
    return request(CONFIG.API_URL + "?" + new URLSearchParams({ action: "getBoard", shop: state.selectedShop }), {});
  }
  // ส่งเป็นข้อความธรรมดา เพื่อไม่ให้เบราว์เซอร์ส่ง preflight ซึ่ง Apps Script ไม่รองรับ
  function postApi(body) {
    return request(CONFIG.API_URL, { method: "POST", body: JSON.stringify(body) });
  }
  function staffApi(body) {
    var token = state.token;
    body.token = token;
    return postApi(body).then(function (r) {
      if (r.code === "unauthorized" && token && state.token === token) {
        endSession();
        toast("หมดเวลาการเข้าใช้งาน กรุณาใส่รหัสอีกครั้ง", true);
        openPinModal();
      }
      return r;
    });
  }

  /* ---------- รายชื่อร้าน ---------- */
  function shopName(id) {
    for (var i = 0; i < state.shops.length; i++) if (state.shops[i].id === id) return state.shops[i].name;
    return id;
  }
  function fillShopSelect(el, first, value) {
    el.innerHTML = "";
    el.add(new Option(first[1], first[0]));
    state.shops.forEach(function (s) { el.add(new Option(s.name, s.id)); });
    el.value = value;
    if (el.selectedIndex < 0) el.selectedIndex = 0;
  }
  function loadShops() {
    return request(CONFIG.API_URL + "?action=getShops", {}).then(function (r) {
      if (r.status !== "success" || !r.data.length) throw new Error("no shops");
      state.shops = r.data;
      // ลิงก์ที่ระบุร้านที่ไม่มีอยู่ ให้กลับไปเลือกใหม่
      if (!r.data.some(function (s) { return s.id === state.selectedShop; })) state.selectedShop = "";
      fillShopSelect($("board-shop-selector"), ["", "-- เลือกร้านค้า --"], state.selectedShop);
      fillShopSelect($("pin-shop"), ["", "-- เลือกร้านของคุณ --"],
        $("pin-shop").value || state.selectedShop);
      render();
    }).catch(function () { setTimeout(loadShops, 10000); });
  }

  function normalize(o) {
    function s(v) { return v == null ? "" : String(v).trim(); }
    return {
      id: s(o.orderId), firstName: s(o.firstName), lastName: s(o.lastName), room: s(o.room),
      time: s(o.time), details: s(o.details), food: s(o.food),
      status: s(o.status) === S.ACCEPTED ? S.COOKING : s(o.status), // ไม่มีขั้น "รับแล้ว" แล้ว
      reason: s(o.reason || o.cancelReason), shop: s(o.shop || "shop1"),
      updatedAt: toMs(o.updatedAt)
    };
  }

  function fetchOnce() {
    var view = state.view, token = state.token, shop = state.selectedShop;
    if (view === "board" && !shop) return Promise.resolve(); // ยังไม่ได้เลือกร้าน
    var req = view === "staff" ? staffApi({ action: "getOrders" }) : getBoard();
    return req.then(function (r) {
      // สลับหน้าหรือออกจากระบบระหว่างรอ ให้ทิ้งข้อมูลชุดนี้
      if (view !== state.view || token !== state.token || shop !== state.selectedShop) return;
      if (r.status !== "success" || !Array.isArray(r.data)) throw new Error("bad response");
      var orders = r.data.map(normalize).filter(function (o) { return o.id && isCurrent(o); });
      var sig = JSON.stringify(orders);
      state.lastOk = Date.now();
      state.fails = 0;
      var firstLoad = !state.loaded;
      state.loaded = true;
      if (sig !== state.sig || firstLoad) { state.sig = sig; state.orders = orders; render(); }
      renderSync();
    });
  }

  function loadOrders(fresh) {
    function run() {
      var p = fetchOnce();
      inflight = p;
      var clear = function () { if (inflight === p) inflight = null; };
      p.then(clear, clear);
      return p;
    }
    if (inflight && !fresh) return inflight;
    if (inflight && fresh) return inflight.catch(function () {}).then(run);
    return run();
  }

  function schedule(ms) { clearTimeout(state.timer); state.timer = setTimeout(tick, ms); }
  function tick() {
    if (document.hidden) { schedule(2000); return; }
    loadOrders(false).catch(function () { state.fails++; }).then(function () {
      renderSync();
      var ms = state.fails ? Math.min(CONFIG.POLL_MAX_MS, CONFIG.POLL_MS * Math.pow(2, state.fails)) : CONFIG.POLL_MS;
      schedule(ms);
    });
  }

  /* ---------- แสดงสถานะการเชื่อมต่อ ---------- */
  function renderSync() {
    var cls = "connecting", text = "กำลังเชื่อมต่อ...";
    if (state.fails >= 2) { cls = "offline"; text = "ไม่สามารถเชื่อมต่อระบบได้"; }
    else if (state.lastOk) {
      cls = "online";
      text = "ออนไลน์ " + new Date(state.lastOk).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    }
    $("sync").className = "sync-pill " + cls;
    $("sync-text").textContent = text;
    if (cls !== state.syncCls) {
      state.syncCls = cls;
      $("sr-live").textContent = cls === "online" ? "เชื่อมต่อระบบแล้ว" : cls === "offline" ? "ไม่สามารถเชื่อมต่อระบบได้" : "กำลังเชื่อมต่อ";
    }
  }

  /* ---------- วาดหน้าจอ ---------- */
  function haystack(o) {
    return (o.id + " " + o.firstName + " " + o.lastName + " " + o.room + " " + o.food + " " + o.details).toLowerCase();
  }

  function actionsHtml(o) {
    var busy = !!state.busy[o.id], html = "", next = NEXT[o.status];
    if (next) {
      html += '<button type="button" class="btn btn-primary" data-act="advance" data-id="' + esc(o.id) + '" data-to="' + esc(next.to) + '"' + (busy ? " disabled" : "") + ">" + (busy ? "กำลังบันทึก..." : esc(next.label)) + "</button>";
    }
    if (CANCELLABLE.indexOf(o.status) >= 0) {
      html += '<button type="button" class="btn btn-outline-danger" data-act="cancel" data-id="' + esc(o.id) + '"' + (busy ? " disabled" : "") + ">ยกเลิก</button>";
    }
    return html ? '<div class="card-actions">' + html + "</div>" : "";
  }

  function statusBadge(o) {
    if (o.status === S.DONE) return '<span class="status-badge done"><svg class="ico" aria-hidden="true"><use href="#i-check"/></svg>เสร็จสิ้น</span>';
    if (o.status === S.CANCELLED) return '<span class="status-badge cancel"><svg class="ico" aria-hidden="true"><use href="#i-x"/></svg>ยกเลิก</span>';
    return "";
  }

  function cardHtml(o) {
    var name = [o.firstName, o.lastName].filter(Boolean).join(" ") || "ไม่ระบุชื่อ";
    var cls = "order-card" + (o.status === S.DONE ? " is-done" : "") + (o.status === S.CANCELLED ? " is-cancelled" : "");
    return '<article class="' + cls + '">' +
      '<div class="card-top"><span class="order-id">' + esc(o.id) + "</span>" +
      (o.time ? '<span class="order-time"><svg class="ico" aria-hidden="true"><use href="#i-clock"/></svg>นัดรับ ' + esc(o.time) + "</span>" : "") +
      statusBadge(o) + "</div>" +
      '<h3 class="customer">' + esc(name) + (o.room ? ' <span class="customer-room">ห้อง ' + esc(o.room) + "</span>" : "") + "</h3>" +
      '<p class="food"><span class="food-label">เมนู</span>' + esc(o.food || "ไม่ระบุเมนู") + "</p>" +
      (o.details ? '<p class="note-box"><b>หมายเหตุ:</b> ' + esc(o.details) + "</p>" : "") +
      (o.status === S.CANCELLED ? '<p class="reason-box"><b>สาเหตุที่ยกเลิก:</b> ' + esc(o.reason || "ไม่ได้ระบุสาเหตุ") + "</p>" : "") +
      actionsHtml(o) + "</article>";
  }

  function fill(id, items, emptyText, footer) {
    var el = $(id);
    if (!el) return;
    var top = el.scrollTop;
    el.innerHTML = items.length
      ? items.map(cardHtml).join("") + (footer ? '<p class="note">' + esc(footer) + "</p>" : "")
      : '<p class="empty-text">' + esc(emptyText) + "</p>";
    el.scrollTop = top;
  }

  function renderStaff() {
    var by = { pending: [], cooking: [], done: [], cancel: [], other: [] };
    state.orders.forEach(function (o) {
      if (o.status === S.PENDING) by.pending.push(o);
      else if (o.status === S.COOKING) by.cooking.push(o);
      else if (o.status === S.DONE) by.done.push(o);
      else if (o.status === S.CANCELLED) by.cancel.push(o);
      else by.other.push(o);
    });

    var q = state.query.trim().toLowerCase();
    function match(o) { return !q || haystack(o).indexOf(q) >= 0; }

    $("cnt-pending").textContent = by.pending.length; $("badge-pending").textContent = by.pending.length;
    $("cnt-cooking").textContent = by.cooking.length; $("badge-cooking").textContent = by.cooking.length;
    $("cnt-done").textContent = by.done.length;       $("badge-done").textContent = by.done.length;
    $("cnt-cancel").textContent = by.cancel.length;   $("badge-cancel").textContent = by.cancel.length;

    var notice = $("other-notice");
    if (by.other.length) {
      notice.hidden = false;
      notice.textContent = "มี " + by.other.length + " ออเดอร์ที่มีสถานะไม่รู้จัก กรุณาตรวจสอบค่าสถานะใน Google Sheet";
    } else { notice.hidden = true; }

    var noMatch = !state.loaded ? "กำลังโหลดออเดอร์..." : q ? "ไม่พบออเดอร์ที่ตรงกับคำค้นหา" : null;
    fill("list-pending", by.pending.filter(match), noMatch || "ไม่มีออเดอร์ที่รอดำเนินการ");
    fill("list-cooking", by.cooking.filter(match), noMatch || "ไม่มีออเดอร์ที่กำลังทำ");
    var doneAll = by.done.filter(match).reverse();
    fill("list-done", doneAll.slice(0, CONFIG.STAFF_DONE_LIMIT), noMatch || "วันนี้ยังไม่มีออเดอร์ที่เสร็จสิ้น",
      doneAll.length > CONFIG.STAFF_DONE_LIMIT ? "แสดง " + CONFIG.STAFF_DONE_LIMIT + " รายการล่าสุด" : "");
    fill("list-cancelled", by.cancel.filter(match).reverse(), noMatch || "วันนี้ไม่มีออเดอร์ที่ยกเลิก");
  }

  /* จำว่าคิวไหนเพิ่งเข้ามาในคอลัมน์ เพื่อไฮไลต์สั้น ๆ (ไม่ไฮไลต์ตอนโหลดครั้งแรก) */
  function markFresh(key, list) {
    var ids = {}, prev = state.seen[key], now = Date.now();
    list.forEach(function (o) {
      ids[o.id] = 1;
      if (prev && !prev[o.id]) state.fresh[key + ":" + o.id] = now + CONFIG.FRESH_MS;
    });
    state.seen[key] = ids;
  }
  function isFresh(key, id) { return (state.fresh[key + ":" + id] || 0) > Date.now(); }

  /* วาดหน้าจอแสดงคิวสำหรับนักเรียน (#board) */
  function renderBoard() {
    var prep = [], ready = [], cancelled = [], waiting = 0;
    var noShop = !state.selectedShop, loading = !noShop && !state.loaded;

    state.orders.forEach(function (o) {
      if (o.status === S.PENDING) waiting++;
      else if (o.status === S.COOKING) prep.push(o);
      else if (o.status === S.DONE) ready.push(o);
      else if (o.status === S.CANCELLED) cancelled.push(o);
    });

    function byUpdated(a, b) { return a.updatedAt - b.updatedAt; }
    ready.sort(byUpdated);
    cancelled.sort(byUpdated);
    ready = ready.slice(-CONFIG.BOARD_READY_LIMIT).reverse();
    cancelled = cancelled.slice(-CONFIG.BOARD_CANCEL_LIMIT).reverse();

    if (state.loaded) { markFresh("prep", prep); markFresh("ready", ready); markFresh("cancel", cancelled); }

    function tickets(list, key, empty) {
      if (noShop) return '<li class="empty-text">เลือกร้านค้าด้านบนเพื่อดูคิว</li>';
      if (loading) return '<li class="empty-text">กำลังโหลดคิว...</li>';
      return list.length ? list.map(function (o) {
        var reason = "";
        if (key === "cancel") reason = '<span class="treason"><b>สาเหตุ:</b> ' + esc(o.reason || "ไม่ได้ระบุสาเหตุ") + "</span>";
        return '<li class="ticket' + (isFresh(key, o.id) ? " is-new" : "") + '"><b class="tn">' + esc(o.id) + '</b><span class="tname">' + esc(o.firstName || "ลูกค้า") +
               '</span><span class="titem">' + esc(o.food) + "</span>" + reason + "</li>";
      }).join("") : '<li class="empty-text">' + esc(empty) + "</li>";
    }

    $("b-prep").innerHTML = tickets(prep, "prep", "ไม่มีออเดอร์ที่กำลังเตรียม");
    $("b-ready").innerHTML = tickets(ready, "ready", "ยังไม่มีออเดอร์ที่พร้อมรับ");
    $("b-cancelled-board").innerHTML = tickets(cancelled, "cancel", "วันนี้ไม่มีออเดอร์ที่ยกเลิก");

    $("c-prep").textContent = prep.length;
    $("c-ready").textContent = ready.length;
    $("c-cancelled-board").textContent = cancelled.length;
    $("waiting").textContent = noShop ? "กรุณาเลือกร้านค้า" : loading ? "กำลังโหลด..." : "รอคิว " + waiting + " รายการ";
  }

  // ล้างข้อมูลเมื่อสลับหน้า/ร้าน เพื่อไม่ให้ข้อมูลเก่าค้างหรือถูกไฮไลต์ผิด
  function resetData() {
    state.orders = []; state.sig = ""; state.loaded = false;
    state.seen = { prep: null, ready: null, cancel: null }; state.fresh = {};
  }

  function render() {
    if (state.view === "board") renderBoard();
    else { $("staff-shop").textContent = shopName(state.staffShop); renderStaff(); }
  }

  /* ---------- ระบบตรวจสอบและสลับหน้า ---------- */
  function pinDlg() { return $("pin-dialog"); }

  function openPinModal() {
    $("staff-pin").value = "";
    $("pin-shop").value = state.selectedShop;
    $("pin-error").textContent = "";
    if (!pinDlg().open) {
      if (pinDlg().showModal) pinDlg().showModal(); else pinDlg().setAttribute("open", "");
    }
    $("staff-pin").focus();
  }

  function closePinModal() {
    if (pinDlg().close) pinDlg().close(); else pinDlg().removeAttribute("open");
  }

  function verifyPin() {
    var pin = $("staff-pin").value.trim(), shop = $("pin-shop").value;
    if (!shop) { $("pin-error").textContent = "กรุณาเลือกร้านค้า"; return; }
    if (!/^\d{6}$/.test(pin)) {
      $("pin-error").textContent = "กรุณากรอกรหัสผ่านเป็นตัวเลข 6 หลัก";
      return;
    }
    var btn = $("pin-confirm");
    if (btn.disabled) return;
    btn.disabled = true;
    $("pin-error").textContent = "";
    postApi({ action: "login", shop: shop, pin: pin }).then(function (r) {
      if (r.status !== "success" || !r.token) {
        $("pin-error").textContent = r.message || "เข้าสู่ระบบไม่สำเร็จ";
        $("staff-pin").value = "";
        return;
      }
      if (!pinDlg().open) return; // ผู้ใช้ปิดหน้าต่างไปแล้ว
      state.token = r.token;
      state.staffShop = r.shop;
      closePinModal();
      if (location.hash === "#staff") setView(); else location.hash = "#staff";
    }).catch(function () {
      $("pin-error").textContent = "ไม่สามารถเชื่อมต่อระบบได้";
    }).then(function () { btn.disabled = false; });
  }

  // ล้าง token และข้อมูลส่วนตัวของนักเรียนออกจากหน้าเว็บ
  function endSession() {
    state.token = null;
    state.staffShop = "";
    closeCancel();
    state.query = ""; $("search").value = "";
    ["list-pending", "list-cooking", "list-done", "list-cancelled"].forEach(function (id) { $(id).innerHTML = ""; });
    if (location.hash !== "#board") location.hash = "#board";
    setView();
  }

  function logout() {
    postApi({ action: "logout", token: state.token }).catch(function () {});
    endSession();
  }

  function setView() {
    var target = location.hash === "#staff" ? "staff" : "board"; // จอคิวเป็นหน้าเริ่มต้น
    if (target === "staff" && !state.token) {
      location.hash = "#board";
      openPinModal();
      target = "board";
    }

    var changed = target !== state.view;
    state.view = target;
    $("view-staff").hidden = target !== "staff";
    $("view-board").hidden = target !== "board";
    $("btn-logout").hidden = !state.token;
    $("tab-staff").setAttribute("aria-current", target === "staff" ? "page" : "false");
    $("tab-board").setAttribute("aria-current", target === "board" ? "page" : "false");
    document.body.classList.toggle("is-board", target === "board"); // จอคิวใช้พื้นที่กว้างกว่า
    if (changed) { // ข้อมูลของสองหน้าไม่เหมือนกัน ต้องดึงใหม่
      resetData();
      loadOrders(true).catch(function () {});
    }
    render();
  }

  /* ---------- ธีม ---------- */
  function currentTheme() {
    var t = document.documentElement.getAttribute("data-theme");
    if (t) return t;
    return window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  /* ---------- เปลี่ยนสถานะ ---------- */
  function findOrder(id) {
    for (var i = 0; i < state.orders.length; i++) if (state.orders[i].id === id) return state.orders[i];
    return null;
  }

  function advance(id, to) {
    var o = findOrder(id);
    if (!o || !NEXT[o.status] || NEXT[o.status].to !== to) {
      toast("สถานะของออเดอร์นี้ถูกเปลี่ยนไปแล้ว กำลังรีเฟรชข้อมูล", true);
      loadOrders(true).catch(function () {});
      return;
    }
    if (state.busy[id]) return;
    state.busy[id] = true; render();
    staffApi({ action: "update", id: id, status: to }).then(function (r) {
      if (r.status === "error") throw new Error("server");
      return loadOrders(true);
    }).then(function () {
      var now = findOrder(id);
      if (now && now.status === to) toast("ออเดอร์ " + id + " เปลี่ยนเป็น \"" + to + "\" แล้ว");
      else toast("ระบบยังไม่บันทึกการเปลี่ยนสถานะ กรุณาลองใหม่", true);
    }).catch(function () {
      toast("ไม่สามารถอัปเดตสถานะได้ กรุณาลองใหม่", true);
    }).then(function () { delete state.busy[id]; render(); });
  }

  /* ---------- หน้าต่างยกเลิก ---------- */
  function dlg() { return $("cancel-dialog"); }
  function openCancel(id) {
    var o = findOrder(id);
    if (!o || CANCELLABLE.indexOf(o.status) < 0) {
      toast("ออเดอร์นี้ไม่สามารถยกเลิกได้แล้ว", true);
      loadOrders(true).catch(function () {});
      return;
    }
    state.cancelId = id;
    $("cancel-subtitle").textContent = "ระบุสาเหตุการยกเลิกออเดอร์หมายเลข " + id;
    $("cancel-reason").value = "";
    $("cancel-error").textContent = "";
    $("cancel-confirm").disabled = true;
    if (dlg().showModal) dlg().showModal(); else dlg().setAttribute("open", "");
    $("cancel-reason").focus();
  }
  function closeCancel() {
    state.cancelId = null;
    if (dlg().close) dlg().close(); else dlg().removeAttribute("open");
  }
  function confirmCancel() {
    var id = state.cancelId, reason = $("cancel-reason").value.trim();
    if (!id) return;
    if (!reason) { $("cancel-error").textContent = "กรุณาระบุสาเหตุการยกเลิก"; return; }
    var btn = $("cancel-confirm");
    btn.disabled = true; btn.textContent = "กำลังยกเลิก...";
    state.busy[id] = true; render();
    staffApi({ action: "cancel", id: id, reason: reason }).then(function (r) {
      if (r.status === "error") throw new Error("server");
      return loadOrders(true);
    }).then(function () {
      var now = findOrder(id);
      if (now && now.status === S.CANCELLED) { toast("ยกเลิกออเดอร์ " + id + " แล้ว"); if (state.cancelId === id) closeCancel(); }
      else if (state.cancelId === id) $("cancel-error").textContent = "ระบบยังไม่บันทึกการยกเลิก กรุณาลองอีกครั้ง";
    }).catch(function () {
      if (state.cancelId === id) $("cancel-error").textContent = "ไม่สามารถยกเลิกออเดอร์ได้ กรุณาลองอีกครั้ง";
    }).then(function () {
      delete state.busy[id]; render();
      btn.textContent = "ยืนยันการยกเลิก";
      btn.disabled = !$("cancel-reason").value.trim();
    });
  }

  /* ---------- เริ่มทำงานและ Event Listeners ---------- */
  function init() {
    // ดักฟังการคลิกเลือกแท็บเจ้าหน้าที่เพื่อยืนยันรหัสผ่าน
    $("tab-staff").addEventListener("click", function(e) {
      if (!state.token) {
        e.preventDefault();
        openPinModal();
      }
    });

    // อีเวนต์ของหน้าต่าง PIN
    $("pin-form").addEventListener("submit", function (e) {
      e.preventDefault();
      verifyPin();
    });
    $("pin-close").addEventListener("click", function() {
      closePinModal();
      location.hash = "#board";
    });
    $("btn-logout").addEventListener("click", logout);

    // ดักฟังการเลือกร้านค้า
    if ($("board-shop-selector")) {
      $("board-shop-selector").addEventListener("change", function() {
        state.selectedShop = this.value;
        // จำร้านไว้ในลิงก์ เพื่อให้รีเฟรชแล้วยังเป็นร้านเดิม
        var url = new URL(location.href);
        if (!this.value) url.searchParams.delete("shop"); else url.searchParams.set("shop", this.value);
        history.replaceState(null, "", url);
        resetData(); state.lastOk = 0; state.fails = 0;
        renderBoard(); renderSync();
        loadOrders(true).catch(function () {});
      });
    }

    document.addEventListener("click", function (e) {
      var b = e.target.closest("[data-act]");
      if (!b) return;
      var id = b.getAttribute("data-id");
      if (b.getAttribute("data-act") === "advance") advance(id, b.getAttribute("data-to"));
      else if (b.getAttribute("data-act") === "cancel") openCancel(id);
    });

    $("search").addEventListener("input", function () { state.query = this.value; renderStaff(); });
    $("btn-refresh").addEventListener("click", function () {
      loadOrders(true).then(function () { toast("รีเฟรชข้อมูลแล้ว"); })
        .catch(function () { state.fails++; renderSync(); toast("ไม่สามารถเชื่อมต่อระบบได้", true); });
    });
    $("btn-theme").addEventListener("click", function () {
      var next = currentTheme() === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      store.set("caf_theme", next);
    });

    $("cancel-form").addEventListener("submit", function (e) { e.preventDefault(); confirmCancel(); });
    $("cancel-close").addEventListener("click", closeCancel);
    dlg().addEventListener("click", function (e) { if (e.target === dlg()) closeCancel(); });
    dlg().addEventListener("close", function () { state.cancelId = null; });
    $("cancel-reason").addEventListener("input", function () {
      $("cancel-confirm").disabled = !this.value.trim();
      $("cancel-error").textContent = "";
    });
    document.querySelectorAll(".chip").forEach(function (c) {
      c.addEventListener("click", function () {
        $("cancel-reason").value = c.getAttribute("data-reason");
        $("cancel-confirm").disabled = false;
        $("cancel-error").textContent = "";
        $("cancel-reason").focus();
      });
    });

    window.addEventListener("hashchange", setView);
    document.addEventListener("visibilitychange", function () { if (!document.hidden) tick(); });

    state.selectedShop = new URLSearchParams(location.search).get("shop") || "";
    setView();
    loadShops();

    renderSync();
    tick();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
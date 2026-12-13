/* The Royal Cafe - restaurant table-ordering
   Shared live backend: every screen syncs through the server (Supabase edge
   function "api"). Customer phones, staff, kitchen and owner screens on
   different devices share one live state. localStorage is only a first-paint
   cache, plus this device's local extras (cart, quiz, rewards).
   The publishable API key is public by design: all tables are RLS-locked and
   every request is role-checked server-side. */
(function () {
"use strict";

var KEY = "spice_table_state_v2";        /* live mirror cache */
var LEGACY_KEY = "spice_table_state_v1"; /* old device-only app data: import source, never written */
var CHANNEL = "spice-table-sync";

/* ---------------- backend client ---------------- */
var SB_URL = "https://pisxkerqlkaawqmyxauc.supabase.co";
var SB_KEY = "sb_publishable_YPBM1YUubSxE8Sc1404N1A_5egahYZ3";
var POLL_MS = 10000; /* 10s sync across devices - gentle on the free backend */

var KEYED_ROUTES = { "table-state": 1, "place-order": 1, "request-bill": 1, "pay-start": 1, "call-alert": 1, "book-table": 1 };
function getTableKey(t) { try { return localStorage.getItem("spice_tk_" + t) || ""; } catch (e) { return ""; } }
function setTableKey(t, k) { try { localStorage.setItem("spice_tk_" + t, String(k || "").toUpperCase().replace(/[^A-Z0-9]/g, "")); } catch (e) {} }
var lockedTables = {};
var joinCodes = {};
function deviceId() {
  try {
    var d = localStorage.getItem("spice_device");
    if (!d) { d = uid("dev"); localStorage.setItem("spice_device", d); }
    return d;
  } catch (e) { return "dev-anon"; }
}
function apiCall(route, body, token) {
  var payload = body || {};
  payload.route = route;
  payload.device = deviceId();
  if (token) payload.token = token;
  if (KEYED_ROUTES[route] && payload.table != null) payload.key = getTableKey(payload.table);
  return fetch(SB_URL + "/functions/v1/api", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "apikey": SB_KEY,
      "authorization": "Bearer " + SB_KEY
    },
    body: JSON.stringify(payload)
  }).then(function (r) { return r.json(); }).catch(function () { return { error: "network" }; });
}

/* tokens live only in this tab's sessionStorage (gone when tab closes) */
function ownerToken() { return sessionStorage.getItem("spice_owner_token") || ""; }
function setOwnerToken(t) { t ? sessionStorage.setItem("spice_owner_token", t) : sessionStorage.removeItem("spice_owner_token"); }
function crewToken() { return sessionStorage.getItem("spice_crew_token") || ""; }
function setCrewToken(t) { t ? sessionStorage.setItem("spice_crew_token", t) : sessionStorage.removeItem("spice_crew_token"); }
function staffToken() { return crewToken() || ownerToken(); }

var authNote = ""; /* transient login message (expired session, lock, etc.) */

/* ---------------- menu (comes from the server only; nothing is shown until the owner publishes real dishes) ---------------- */
var PAY_METHODS = ["UPI", "Cash"];
var payBills = {}; /* receipts of bills paid in this page */
var pendingPays = []; /* staff: payments waiting for a green tick */
var TABLES = [1, 2, 3, 4, 5, 6];

var QUIZ = [
  { q: "Which of these chillies is the hottest?", opts: ["Kashmiri chilli", "Bhut jolokia (ghost pepper)", "Byadgi chilli", "Paprika"], a: 1 },
  { q: "Saffron comes from which part of the plant?", opts: ["The root", "The bark", "The flower stigma", "The seed"], a: 2 },
  { q: "Paneer is made from what?", opts: ["Milk", "Rice flour", "Lentils", "Coconut"], a: 0 },
  { q: "Which spice gives biryani its golden colour?", opts: ["Black pepper", "Saffron", "Cloves", "Cinnamon"], a: 1 },
  { q: "What does 'garam masala' literally mean?", opts: ["Cold salad", "Hot spice blend", "Sweet syrup", "Fresh herbs"], a: 1 }
];

/* ---------------- state ---------------- */
function fixNames(x) {
  if (x && x.name === "The Spice Table") x.name = "The Royal Cafe";
  if (x && x.city === "Sample City") x.city = "Table service";
  return x;
}
function defaultSettings() {
  return { name: "The Royal Cafe", city: "Table service", wifiSsid: "", wifiPass: "", dealPrice: 0, otherCosts: 0, menuVersion: 0 };
}
function freshState() {
  var t = {};
  TABLES.forEach(function (n) { t[n] = { orderIds: [], billRequested: false }; });
  return {
    v: 2,
    /* mirror of server state (rebuilt by sync) */
    tables: t,
    orders: {},
    alerts: {},          /* tableNo -> [{id,type,at,ackAt}] */
    menu: [],            /* server menu; empty = nothing published yet */
    menuLoaded: false,
    settings: defaultSettings(),
    photos: {},          /* dishId -> image (data URL or http), fetched on menuVersion change */
    photosVersion: -1,
    tableStatus: {},     /* landing: table no -> FREE/BOOKED/EATING/BILL, from tables-status */
    reports: null,       /* owner only: {orders, bills, reviews, at} */
    setupStatus: null,   /* owner only: {needsSetup, crewSet, menuSeeded} */
    /* local-only, this device */
    carts: {}, guests: {}, quiz: {}, rewards: {}, reviews: [], emailQueue: [],
    bills: {},           /* bills this device just paid (receipt view) */
    ticketDone: {}       /* kitchen device-local dish-done marks */
  };
}
var state = load();

function load() {
  try {
    var raw = localStorage.getItem(KEY);
    if (!raw) return freshState();
    var s = JSON.parse(raw);
    if (!s || s.v !== 2) return freshState();
    if (!s.settings) s.settings = defaultSettings();
    s.settings = fixNames(s.settings);
    return s;
  } catch (e) { return freshState(); }
}
function legacyState() {
  /* the old device-only app's saved data (custom menu, photos, settings) */
  try {
    var raw = localStorage.getItem(LEGACY_KEY);
    if (!raw) return null;
    var s = JSON.parse(raw);
    return (s && s.v === 1) ? s : null;
  } catch (e) { return null; }
}
var bc = null;
try { bc = new BroadcastChannel(CHANNEL); bc.onmessage = function () { state = load(); render(); }; } catch (e) { bc = null; }
window.addEventListener("storage", function (e) {
  if (e.key === KEY) { state = load(); render(); }
});
function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch (e) {
    try { alert("Could not save: this device's browser storage is full. Try a smaller photo."); } catch (e2) {}
  }
  if (bc) { try { bc.postMessage({ t: Date.now() }); } catch (e) {} }
}
function mutate(fn) { fn(state); save(); render(); }

/* ---------------- server -> app shape mapping ---------------- */
function mapOrder(o) {
  return {
    id: o.id, seq: o.seq, number: o.seq, table: o.table_no, items: o.items, total: o.total,
    status: o.status, guests: o.guests || 2, note: o.note || null,
    placedAt: o.placed_at, sentAt: o.sent_at, servedAt: o.served_at, canceledAt: o.canceled_at
  };
}
function mapDish(d) {
  var x = d.extra || {};
  return {
    id: d.id, name: d.name, price: d.price, cost: (typeof d.cost === "number" ? d.cost : null),
    cat: d.category, station: x.station || "CURRY", prep: x.prep || 15,
    spice: x.spice || 0, allergens: x.allergens || [], sizes: x.sizes || null,
    img: d.photo || null, desc: d.descr || "", veg: !!d.veg, deal: !!d.deal,
    available: d.available !== false, position: d.position || 0
  };
}
function mapAlert(a) {
  return { id: a.id, type: a.kind, at: a.created_at, ackAt: a.acked ? (a.acked_at || a.created_at) : null, resolvedAt: null };
}
function mapBill(b) {
  return {
    id: b.id, table: b.table_no, items: b.items || [],
    subtotal: b.subtotal, tip: b.tip || 0,
    tipPct: b.subtotal ? Math.round((b.tip || 0) / b.subtotal * 100) : 0,
    total: b.total, method: b.method, paidAt: b.paid_at,
    orderIds: [], orderNumbers: [], split: null
  };
}
function mapReview(r) {
  return { id: r.id, table: r.table_no, stars: r.stars, comment: r.text || "", at: r.created_at };
}
function serverDishRow(d, pos) {
  return {
    id: d.id, name: d.name, price: d.price,
    cost: (typeof d.cost === "number" ? d.cost : null),
    category: d.cat || "Mains", photo: d.img || null, descr: d.desc || "",
    veg: !!d.veg, deal: !!d.deal, available: d.available !== false,
    position: (typeof pos === "number" ? pos : (d.position || 0)),
    extra: {
      station: d.station || "CURRY", prep: d.prep || 15, spice: d.spice || 0,
      allergens: d.allergens || [], sizes: d.sizes || null
    }
  };
}

/* ---------------- sync ---------------- */
function applyPhotos() {
  if (!state.photos) state.photos = {};
}
function maybeFetchPhotos() {
  var v = Number(state.settings.menuVersion) || 0;
  if (v !== state.photosVersion) {
    state.photosVersion = v;
    apiCall("menu-photos").then(function (r) {
      if (r && r.photos) { state.photos = r.photos; save(); render(); }
    });
  }
}
function authFail(r, usedOwner) {
  if (r && r.error === "unauthorized") {
    if (usedOwner) setOwnerToken(null); else setCrewToken(null);
    authNote = "Session expired - sign in again.";
    render();
    return true;
  }
  return false;
}
function syncTable(table) {
  return apiCall("table-state", { table: table }).then(function (r) {
    if (r.error) return r;
    lockedTables[table] = !!r.locked;
    joinCodes[table] = r.joinCode || "";
    state.settings = fixNames(Object.assign({}, state.settings, r.settings));
    state.menu = (r.menu || []).map(mapDish);
    state.menuLoaded = true;
    state.tables[table] = state.tables[table] || { orderIds: [], billRequested: false };
    state.tables[table].orderIds = (r.orders || []).map(function (o) { return o.id; });
    state.tables[table].billRequested = !!r.billRequested;
    state.tables[table].status = r.status || "FREE";
    state.tables[table].occupied = !!r.occupied;
    state.tables[table].bookedByMe = !!r.bookedByMe;
    state.tables[table].bookedGuests = r.bookedGuests || null;
    state.alerts[table] = (r.alerts || []).map(mapAlert);
    (r.orders || []).forEach(function (o) { var m = mapOrder(o); m.table = table; state.orders[o.id] = m; });
    /* drop mirror orders for this table the server no longer returns */
    Object.keys(state.orders).forEach(function (id) {
      var o = state.orders[id];
      if (o.table === table && state.tables[table].orderIds.indexOf(id) === -1) delete state.orders[id];
    });
    save();
    maybeFetchPhotos();
    return r;
  });
}
function syncCrew() {
  var tok = staffToken();
  if (!tok) return Promise.resolve({ error: "unauthorized" });
  return apiCall("crew-state", {}, tok).then(function (r) {
    if (authFail(r, !crewToken())) return r;
    if (r.error) return r;
    var seen = {};
    var seenTables = {};
    pendingPays = [];
    (r.tables || []).forEach(function (t) {
      (t.payments || []).forEach(function (p) { pendingPays.push({ id: p.id, table: t.table, method: p.method, total: p.total, subtotal: p.subtotal, tip: p.tip, at: p.created_at, ref: p.ref }); });
      seenTables[t.table] = 1;
      state.tables[t.table] = state.tables[t.table] || { orderIds: [], billRequested: false };
      state.tables[t.table].orderIds = (t.orders || []).map(function (o) { return o.id; });
      state.tables[t.table].billRequested = !!t.billRequested;
      state.tables[t.table].booked = !!t.booked;
      state.tables[t.table].bookedGuests = t.bookedGuests || null;
      state.alerts[t.table] = (t.alerts || []).map(mapAlert);
      (t.orders || []).forEach(function (o) { var m = mapOrder(o); m.table = t.table; state.orders[o.id] = m; seen[o.id] = 1; });
    });
    Object.keys(state.orders).forEach(function (id) { if (!seen[id]) delete state.orders[id]; });
    Object.keys(state.ticketDone).forEach(function (k) {
      var oid = k.split("|")[0];
      if (!seen[oid]) delete state.ticketDone[k];
    });
    save();
    maybeFetchPhotos();
    return r;
  });
}
function syncMenu() {
  /* owner: full menu with photos + full settings (incl otherCosts) */
  var tok = ownerToken();
  if (!tok) return Promise.resolve({ error: "unauthorized" });
  return apiCall("menu-list", {}, tok).then(function (r) {
    if (authFail(r, true)) return r;
    if (r.error) return r;
    state.menu = (r.menu || []).map(mapDish);
    state.menuLoaded = true;
    (r.menu || []).forEach(function (d) { if (d.photo) state.photos[d.id] = d.photo; });
    state.settings = fixNames(Object.assign({}, state.settings, r.settings || {}));
    save();
    return r;
  });
}
function syncReports() {
  var tok = ownerToken();
  if (!tok) return Promise.resolve({ error: "unauthorized" });
  return apiCall("reports", {}, tok).then(function (r) {
    if (authFail(r, true)) return r;
    if (r.error) return r;
    state.reports = {
      orders: (r.orders || []).map(mapOrder),
      bills: (r.bills || []).map(mapBill),
      reviews: (r.reviews || []).map(mapReview),
      at: nowIso()
    };
    save();
    return r;
  });
}
function syncTablesStatus() {
  return apiCall("tables-status").then(function (r) {
    if (r && r.tables && !r.error) {
      state.tableStatus = r.tables;
      if (r.special) { state.settings.specialTitle = r.special.title || ""; state.settings.specialText = r.special.text || ""; }
      save();
    }
    return r;
  });
}
function staffEnter() {
  /* staff and kitchen screens are open by design: the server hands a crew
     token to anyone on those screens, no code needed */
  return apiCall("staff-enter").then(function (r) {
    if (r && r.token) { setCrewToken(r.token); return syncCrew(); }
    return r;
  });
}
function syncSetupStatus() {
  return apiCall("setup-status").then(function (r) {
    if (r && !r.error) { state.setupStatus = r; save(); }
    return r;
  });
}
function syncForRoute() {
  var r = route();
  if (r.name === "table") return syncTable(r.table).then(maybeRender);
  if (r.name === "staff" || r.name === "kitchen") {
    if (staffToken()) return syncCrew().then(maybeRender);
    /* first visit: no state changes yet, so force the paint once the
       open-access token arrives */
    return staffEnter().then(function () { if (staffToken()) render(); });
  }
  if (r.name === "home") return syncTablesStatus().then(maybeRender);
  if (r.name.slice(0, 5) === "owner") {
    if (ownerToken()) return syncOwnerPage(r).then(maybeRender);
    return syncSetupStatus().then(maybeRender);
  }
  return Promise.resolve();
}
function syncOwnerPage(r) {
  var jobs = [syncCrew()];
  if (r.name === "owner" || r.name === "owner-orders" || r.name === "owner-stats") jobs.push(syncReports());
  if (r.name === "owner-menu" || r.name === "owner-settings" || r.name === "dish-form") jobs.push(syncMenu());
  if (r.name === "owner-settings" && ownerToken() && !renderOwnerSettings.loaded) {
    renderOwnerSettings.loaded = true;
    apiCall("upi-get", {}, ownerToken()).then(function (q) {
      if (q && !q.error) { renderOwnerSettings.upi = q.upi_id || ""; renderOwnerSettings.upiName = q.upi_name || ""; render(); }
      else renderOwnerSettings.loaded = false;
    });
  }
  return Promise.all(jobs).then(function () { maybeFetchPhotos(); });
}
function maybeRender() {
  var r = route();
  /* don't rebuild a form while someone types in it */
  if (r.name === "dish-form" || r.name === "owner-settings") return;
  render();
}

/* ---------------- utils ---------------- */
function $(sel, root) { return (root || document).querySelector(sel); }
function el(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
function money(n) { return "Rs " + Number(n || 0).toLocaleString("en-IN"); }
function getMenu() {
  var m = state.menu || [];
  return m.map(function (d) {
    if (!d.img && state.photos[d.id]) {
      var c = Object.assign({}, d);
      c.img = state.photos[d.id];
      return c;
    }
    return d;
  });
}
function getCats() {
  var seen = [];
  getMenu().forEach(function (d) { if (seen.indexOf(d.cat) === -1) seen.push(d.cat); });
  return ["All"].concat(seen);
}
function getWifi() { return { ssid: state.settings.wifiSsid, pass: state.settings.wifiPass }; }
function getDealDish() {
  var m = getMenu();
  for (var i = 0; i < m.length; i++) if (m[i].deal) return m[i];
  return null;
}
function dishById(id) {
  var m = getMenu();
  for (var i = 0; i < m.length; i++) if (m[i].id === id) return m[i];
  return null;
}
function nowIso() { return new Date().toISOString(); }
function uid(p) { return p + Math.random().toString(36).slice(2, 9); }
function fmtClock(iso) {
  var d = iso ? new Date(iso) : new Date();
  var h = d.getHours(), m = d.getMinutes();
  var ap = h >= 12 ? "PM" : "AM"; h = h % 12; if (h === 0) h = 12;
  return h + ":" + (m < 10 ? "0" : "") + m + " " + ap;
}
function pad2(n) { return (n < 10 ? "0" : "") + n; }
function fmtDur(sec) {
  sec = Math.max(0, Math.floor(sec));
  return pad2(Math.floor(sec / 60)) + ":" + pad2(sec % 60);
}
function cartOf(n) { return state.carts[n] || []; }
function cartTotal(n) { return cartOf(n).reduce(function (s, l) { return s + l.price * l.qty; }, 0); }
function cartCount(n) { return cartOf(n).reduce(function (s, l) { return s + l.qty; }, 0); }
function activeOrders(n) {
  return (state.tables[n] ? state.tables[n].orderIds : []).map(function (id) { return state.orders[id]; }).filter(function (o) {
    return o && o.status !== "PAID" && o.status !== "CANCELED";
  });
}
function allOrders(n) {
  return (state.tables[n] ? state.tables[n].orderIds : []).map(function (id) { return state.orders[id]; }).filter(Boolean);
}
function openAlerts(n) {
  return (state.alerts[n] || []).filter(function (a) { return !a.resolvedAt; });
}
function canFree(n) {
  /* Only when nothing is still active: paid or canceled leftovers, never live orders. */
  return state.tables[n] && state.tables[n].orderIds.length > 0 && activeOrders(n).length === 0;
}
function deriveTableState(n) {
  var t = state.tables[n];
  if (!t) return "FREE";
  if (openAlerts(n).length) return "HELP";
  var all = allOrders(n);
  if (all.length && all.every(function (o) { return o.status === "PAID"; })) return "PAID";
  if (t.billRequested) return "BILL";
  var act = activeOrders(n);
  if (!act.length && t.booked) return "BOOKED";
  if (act.some(function (o) { return o.status === "SERVED"; })) return "EATING";
  if (act.some(function (o) { return o.status === "PLACED" || o.status === "COOKING" || o.status === "READY"; })) return "ORDERING";
  if (cartOf(n).length) return "ORDERING";
  return "FREE";
}
function tableBillAmount(n) {
  return allOrders(n).filter(function (o) { return o.status !== "PAID" && o.status !== "CANCELED"; })
    .reduce(function (s, o) { return s + o.total; }, 0);
}
function orderTickets(orderId) {
  /* kitchen tickets are derived from the order's dishes; a kitchen screen
     marks dishes done locally, and when every dish is done the order flips
     to READY on the server (order status is the shared truth) */
  var o = state.orders[orderId];
  if (!o) return [];
  return o.items.map(function (l, i) {
    return {
      id: o.id + "|" + i, orderId: o.id, table: o.table,
      name: l.name + (l.size ? " (" + l.size + ")" : ""),
      qty: l.qty, station: l.station || "CURRY", prep: l.prep || 15,
      startedAt: o.sentAt || o.placedAt, note: i === 0 ? (o.note || null) : null,
      done: !!state.ticketDone[o.id + "|" + i], doneAt: null
    };
  });
}
function orderMaxPrep(o) {
  return o.items.reduce(function (m, l) { return Math.max(m, l.prep || 15); }, 0);
}
function stepIndex(o) {
  return { PLACED: 0, COOKING: 1, READY: 2, SERVED: 3, PAID: 3, CANCELED: 0 }[o.status];
}
var STATUS_LABEL = { PLACED: "Ordered", COOKING: "Cooking", READY: "Ready", SERVED: "Served", PAID: "Paid", CANCELED: "Canceled" };

/* ---------------- local actions (cart, quiz, rewards: this device) ---------------- */
function addToCart(table, line) {
  mutate(function (s) {
    if (!s.carts[table]) s.carts[table] = [];
    var c = s.carts[table];
    var key = line.dishId + "|" + (line.size || "") + "|" + line.price;
    var found = null;
    c.forEach(function (l) { if ((l.dishId + "|" + (l.size || "") + "|" + l.price) === key) found = l; });
    if (found) found.qty += line.qty; else c.push(line);
  });
}
function setCartQty(table, idx, qty) {
  mutate(function (s) {
    var c = s.carts[table] || [];
    if (!c[idx]) return;
    if (qty <= 0) c.splice(idx, 1); else c[idx].qty = qty;
  });
}
function quizJoin(table, name) {
  mutate(function (s) {
    if (!s.quiz[table]) s.quiz[table] = { players: {} };
    if (!s.quiz[table].players[name]) s.quiz[table].players[name] = { score: 0, rounds: 0 };
  });
}
function quizScore(table, name, roundScore) {
  mutate(function (s) {
    if (!s.quiz[table]) s.quiz[table] = { players: {} };
    var p = s.quiz[table].players[name];
    if (!p) p = s.quiz[table].players[name] = { score: 0, rounds: 0 };
    p.score += roundScore;
    p.rounds += 1;
  });
}

/* ---------------- server actions ---------------- */
function placeOrder(table) {
  var lines = cartOf(table);
  if (!lines.length) return;
  var guests = state.guests[table] || 2;
  var un = cu(table);
  var note = (un.orderNote || "").trim().slice(0, 200);
  mutate(function (s) {
    s.carts[table] = [];
  });
  un.orderNote = "";
  var send = function () {
    apiCall("place-order", {
      table: table, guests: guests, note: note || null,
      items: lines.map(function (l) { return { dishId: l.dishId, qty: l.qty, size: l.size || null }; })
    }).then(function (r) {
      if (r.error) {
        if (r.error === "nothing valid") { try { alert("The menu is being set up right now - please try again in a moment."); } catch (e) {} }
        if (r.error === "table in use by another guest") { try { alert("This table was just booked by another guest."); } catch (e2) {} }
        syncTable(table).then(render);
        return;
      }
      syncTable(table).then(render);
    });
  };
  /* ordering from a free table books it automatically, so other guests see
     it as taken */
  var ti = state.tables[table] || {};
  if (!ti.bookedByMe && !ti.occupied) apiCall("book-table", { table: table, guests: guests }).then(send);
  else send();
}
function setOrderStatus(orderId, status) {
  var tok = staffToken();
  if (!tok) return;
  var o = state.orders[orderId];
  if (o) { o.status = status; if (status === "COOKING") o.sentAt = nowIso(); if (status === "SERVED") o.servedAt = nowIso(); }
  render();
  apiCall("order-status", { orderId: orderId, status: status }, tok).then(function (r) {
    if (authFail(r, !crewToken())) return;
    syncCrew().then(render);
  });
}
function sendToKitchen(orderId) { setOrderStatus(orderId, "COOKING"); }
function markServed(orderId) { setOrderStatus(orderId, "SERVED"); }
function ticketDone(ticketId) {
  var tok = staffToken();
  mutate(function (s) { s.ticketDone[ticketId] = true; });
  var oid = ticketId.split("|")[0];
  var tix = orderTickets(oid);
  var o = state.orders[oid];
  if (o && o.status === "COOKING" && tix.length && tix.every(function (t) { return t.done; })) {
    setOrderStatus(oid, "READY");
  }
}
function callAlert(table, type) {
  apiCall("call-alert", { table: table, kind: type }).then(function (r) {
    if (r.error === "too many open alerts") {
      try { alert("Staff already have several open requests from this table - they will be right with you."); } catch (e) {}
    }
    syncTable(table).then(render);
  });
  if (type === "Bill") requestBill(table);
}
function requestBill(table) {
  apiCall("request-bill", { table: table }).then(function () {
    syncTable(table).then(render);
  });
}
function setBillRequested(table, on) {
  if (on) requestBill(table);
}
function ackAlert(table, alertId) {
  var tok = staffToken();
  if (!tok) return;
  (state.alerts[table] || []).forEach(function (a) { if (a.id === alertId) a.ackAt = nowIso(); });
  render();
  apiCall("ack-alert", { alertId: Number(alertId) }, tok).then(function (r) {
    if (authFail(r, !crewToken())) return;
    syncCrew().then(render);
  });
}
function resolveAlert(table, alertId) {
  var tok = staffToken();
  if (!tok) return;
  apiCall("resolve-alert", { alertId: Number(alertId) }, tok).then(function (r) {
    if (authFail(r, !crewToken())) return;
    syncCrew().then(render);
  });
}
function payBill(table, splitGuests, tipPct, method, done) {
  /* Starts a payment request. The bill is closed only when staff confirm the money arrived. */
  apiCall("pay-start", { table: table, tipPct: tipPct, method: method }).then(function (r) {
    if (r.error) {
      syncTable(table).then(render);
      if (done) done(null, r.error);
      return;
    }
    var u = cu(table);
    u.pay = r.pay; u.upi = r.upi; u.split = splitGuests; u.payMsg = "";
    if (done) done(r.pay, null);
  });
}
function upiLink(pay, upi) {
  return "upi://pay?pa=" + encodeURIComponent(upi.vpa) + "&pn=" + encodeURIComponent(upi.name || "The Royal Cafe") +
    "&am=" + Number(pay.total).toFixed(2) + "&cu=INR&tn=" + encodeURIComponent("Table " + pay.table_no + " bill " + pay.ref);
}
function checkPay(table) {
  var u = cu(table);
  if (!u.pay || u.pay.status !== "PENDING") return;
  apiCall("pay-status", { id: u.pay.id }).then(function (r) {
    if (!u.pay || r.error) return;
    if (r.status === "CONFIRMED" && r.bill) {
      var b = r.bill;
      var bill = {
        id: b.id, number: null, table: table, orderIds: [], orderNumbers: [],
        items: b.items, subtotal: b.subtotal, tipPct: b.subtotal ? Math.round((b.tip || 0) / b.subtotal * 100) : 0,
        tip: b.tip, total: b.total, method: b.method, split: u.split, paidAt: b.paid_at
      };
      payBills[bill.id] = bill;
      mutate(function (s2) { s2.bills[bill.id] = bill; delete s2.guests[table]; delete s2.rewards[table]; delete s2.quiz[table]; });
      u.pay = null; u.upi = null; u.payMethod = null; u.tipPct = 0; u.lastBillId = bill.id; u.receiptDone = false; u.view = "auto";
      syncTable(table).then(render);
      render();
    } else if (r.status !== "PENDING") {
      var why = r.status === "REJECTED" ? "The cafe could not find this payment. Please try again or ask the staff." :
        r.status === "SUPERSEDED" ? "Your bill changed, so please pay again for the new total." : "Payment cancelled.";
      u.pay = null; u.upi = null; u.payMsg = why;
      syncTable(table).then(render);
      render();
    }
  });
}
function cancelPay(table) {
  var u = cu(table);
  if (u.pay) apiCall("pay-cancel", { id: u.pay.id });
  u.pay = null; u.upi = null; u.payMsg = "";
  render();
}
function staffPay(id, ok) {
  var tok = staffToken();
  if (!tok) return;
  apiCall(ok ? "pay-confirm" : "pay-reject", { id: id }, tok).then(function (r) {
    if (authFail(r, !crewToken())) return;
    if (r.error) { try { alert(r.error); } catch (e) {} }
    syncCrew().then(render);
  });
}
function queueEmail(billId, to) {
  mutate(function (s) {
    s.emailQueue.push({ id: uid("e"), billId: billId, to: to, at: nowIso(), mock: true });
  });
}
function postReview(table, stars, comment) {
  mutate(function (s) {
    s.reviews.unshift({ id: uid("r"), table: table, stars: stars, comment: comment || "", at: nowIso() });
  });
  apiCall("add-review", { table: table, stars: stars, text: comment || "" });
}
function clearTable(table) {
  /* Free the table for the next customer. The server refuses while anything
     is still live; bills and sales stay saved for the owner. */
  var tok = staffToken();
  if (!tok) return;
  apiCall("free-table", { table: table }, tok).then(function (r) {
    if (authFail(r, !crewToken())) return;
    if (r.error) { try { alert("Table " + table + " still has live orders - it cannot be freed yet."); } catch (e) {} }
    syncCrew().then(render);
  });
}
function cancelOrder(orderId) {
  var tok = ownerToken();
  if (!tok) return;
  apiCall("order-cancel", { orderId: orderId }, tok).then(function (r) {
    if (authFail(r, true)) return;
    if (r.error) { try { alert("Could not cancel: " + r.error); } catch (e) {} }
    syncCrew().then(render);
    syncReports().then(maybeRender);
  });
}

/* ---------------- shared bits ---------------- */
function brandHtml(tableN) {
  var st = state.settings;
  return '<div class="brandbar">' +
    '<div class="logo logoimg"><img src="/icons/cafe-192.png" alt=""></div>' +
    '<div><div class="brand-name">' + esc(st.name) + '</div><div class="brand-sub">' + esc(st.city) + ' · Dine-in</div></div>' +
    (tableN ? '<div class="table-badge">TABLE ' + tableN + '</div>' : '') +
    '</div>' + (tableN ? specialBanner() : '') + tableCodeLine(tableN);
}
function specialBanner() {
  var t = String(state.settings.specialTitle || "").trim(), x = String(state.settings.specialText || "").trim();
  if (!t && !x) return "";
  return '<div class="special-banner"><div class="sb-k">TODAY\'S SPECIAL</div>' + (t ? '<div class="sb-t">' + esc(t) + '</div>' : '') + (x ? '<div class="sb-x">' + esc(x) + '</div>' : '') + '</div>';
}
function tableCodeLine(tableN) {
  if (!tableN || lockedTables[tableN]) return "";
  var k = String(joinCodes[tableN] || "");
  if (k.length !== 8) return "";
  return '<div class="small-text muted" style="text-align:center;margin:6px 0">Table code <b style="letter-spacing:1px;color:inherit">' + esc(k.slice(0, 4) + "-" + k.slice(4)) + '</b> · friends at your table can join with it</div>';
}
function footHtml() {
  return '<div class="foot">' + esc(state.settings.name) + ' &middot; Order from your table &middot; Fresh, hot and on time</div>';
}
function pill(status) { return '<span class="pill ' + status + '">' + (STATUS_LABEL[status] || status) + '</span>'; }


function emo(ch) {
  var cps = [];
  for (var i = 0; i < ch.length; i++) { var c = ch.codePointAt(i); if (c > 0xffff) i++; if (c !== 0xfe0f) cps.push(c.toString(16)); }
  return '<img class="emo" alt="' + ch + '" src="https://cdn.jsdelivr.net/gh/jdecked/twemoji@15.1.0/assets/svg/' + cps.join("-") + '.svg">';
}
function dishEmoji(d) {
  var t = ((d.cat || "") + " " + (d.name || "")).toLowerCase();
  var map = [["biryani","🍛"],["rice","🍚"],["pizza","🍕"],["burger","🍔"],["noodle","🍜"],["chow","🍜"],["momo","🥟"],["roll","🌯"],["paratha","🫓"],["naan","🫓"],["roti","🫓"],["bread","🍞"],["tea","🍵"],["chai","🍵"],["coffee","☕"],["lassi","🥛"],["shake","🥤"],["juice","🧃"],["drink","🥤"],["beverage","🥤"],["dessert","🍮"],["sweet","🍮"],["kulfi","🍨"],["ice","🍨"],["cake","🍰"],["soup","🍲"],["salad","🥗"],["chicken","🍗"],["fish","🐟"],["egg","🍳"],["dal","🥘"],["paneer","🧀"],["starter","🍢"],["kebab","🍢"],["tikka","🍢"],["curry","🍛"],["main","🍛"],["snack","🍟"],["fries","🍟"],["sandwich","🥪"]];
  for (var k = 0; k < map.length; k++) if (t.indexOf(map[k][0]) !== -1) return emo(map[k][1]);
  return emo(d.veg ? "🥗" : "🍽️");
}
function chilliRow(level) {
  var out = '<span class="chilli" aria-label="Spice level ' + level + ' of 3">';
  for (var i = 1; i <= 3; i++) out += '<span class="' + (i <= level ? "" : "off") + '">&#127798;</span>';
  return out + '</span>';
}

/* ---------------- customer view ---------------- */
var custUI = {}; /* per-table local UI state */
function cu(table) {
  if (!custUI[table]) custUI[table] = {
    view: "auto", q: "", cat: "All", sheet: null, sheetSize: null, sheetQty: 1,
    tipPct: 0, splitN: 2, splitNames: ["Aman", "Riya"], payMethod: null, pay: null, upi: null, payMsg: "", split: null,
    lastBillId: null, receiptDone: false, tab: "", reviewStars: 0, quiz: { name: null, idx: 0, score: 0, done: false }
  };
  return custUI[table];
}

function renderCustomer(table) {
  var u = cu(table);
  var act = activeOrders(table);
  /* The receipt shows only in the page that just paid (kept in this page's
     memory). A fresh visit - the next customer - never sees old bills. */
  var lastBill = u.lastBillId ? (state.bills[u.lastBillId] || payBills[u.lastBillId]) : null;
  if (u.view === "status") { u.tab = "orders"; u.view = "auto"; }

  var h = '<div class="shell phone">' + backbar("", "#/") + brandHtml(table);
  if (lockedTables[table]) {
    h += '<div class="card"><h2>Join Table ' + table + '</h2><div class="small-text muted">Scan the QR code placed on your table to order and pay - no typing needed. You can still browse the menu below.</div>' +
      '<details style="margin-top:10px"><summary class="small-text muted">Have a printed table code instead?</summary><input class="searchbox" id="tk-input" placeholder="Table code" autocapitalize="characters" autocomplete="off" style="margin-top:8px"></details>' +
      (renderCustomer.badCode === table ? '<div class="small-text" style="color:#f87171;margin-top:6px">That code did not match this table.</div>' : '') +
      '<button class="btn block mt8" data-act="join-table" data-t="' + table + '">Join table</button></div>';
  }

  var tinfo = state.tables[table] || {};
  var busyOther = !lockedTables[table] && tinfo.occupied && !tinfo.bookedByMe;
  if (busyOther) {
    var bstat = tinfo.status === "BOOKED" ? "booked by other guests" : tinfo.status === "BILL" ? "paying the bill" : "serving guests";
    h += '<div class="card busy-card"><h2>Table ' + table + ' is not available</h2>' +
      '<div class="small-text muted">This table is ' + bstat + ' right now. As soon as the guests pay and leave, it turns Available again by itself - this page updates on its own, no need to refresh.</div>' +
      '<div class="rowflex mt12"><span class="livechip">LIVE</span><span class="muted small-text grow">Status: <b>' + esc(tinfo.status || "BUSY") + '</b></span></div>' +
      '<div class="small-text muted mt8">You can still look at the menu below.</div></div>';
    h += menuHtml(table);
    h += footHtml() + '</div>';
    if (u.sheet) h += sheetHtml(table, u);
    return h;
  }

  /* --- receipt + review after paying: full view until dismissed --- */
  if (lastBill && !act.length && !u.receiptDone) {
    h += receiptHtml(table, lastBill);
    h += reviewHtml(table);
    h += '<div class="small-text muted center mt8">All settled - this table is already fresh for the next guests. This bill and the sale stay saved with the owner.</div>';
    h += '<button class="btn block mt12" data-act="receipt-done">Back to menu</button>';
    h += footHtml() + '</div>';
    if (u.sheet) h += sheetHtml(table, u);
    return h;
  }

  if (!lockedTables[table] && !tinfo.occupied) {
    h += '<div class="card book-card"><h2>Table ' + table + ' is available</h2>' +
      '<div class="small-text muted">Book this table to start ordering. While it is booked for you, other guests see it as not available.</div>' +
      '<div class="rowflex mt12"><span class="muted small-text grow">Guests at this table</span>' +
      '<div class="stepper"><button data-act="guests-minus">-</button><span class="q">' + (state.guests[table] || 2) + '</span><button data-act="guests-plus">+</button></div></div>' +
      '<button class="btn block mt12" data-act="book-table">Book table ' + table + '</button>' +
      '<div class="small-text muted mt8">Booking is free and instant - it just saves the table for you.</div></div>';
  } else if (!lockedTables[table] && tinfo.bookedByMe && !act.length) {
    h += '<div class="booked-chip">' + emo("✅") + ' Table ' + table + ' is booked for you' + (tinfo.bookedGuests ? ' · ' + tinfo.bookedGuests + (tinfo.bookedGuests === 1 ? ' guest' : ' guests') : '') + '</div>';
  }

  /* --- tab nav: Menu / Orders / Wait & play / Bill --- */
  if (["menu", "orders", "wait", "bill"].indexOf(u.tab) === -1) u.tab = act.length ? "orders" : "menu";
  var tabs = [["menu", "Menu"], ["orders", "Orders"], ["wait", "Wait & play"], ["bill", "Bill"]];
  h += '<div class="tabbar">' + tabs.map(function (t) {
    var badge = (t[0] === "orders" && act.length) ? '<span class="tabdot"></span>' : "";
    return '<button class="tab' + (u.tab === t[0] ? " on" : "") + '" data-act="cust-tab" data-v="' + t[0] + '">' + t[1] + badge + '</button>';
  }).join("") + '</div>';

  if (u.tab === "orders") {
    if (act.length) act.forEach(function (o) { h += statusCardHtml(o); });
    else h += '<div class="card"><h2>Orders</h2><div class="muted">Nothing ordered yet. Pick something tasty from the Menu tab.</div></div>';
  } else if (u.tab === "wait") {
    h += whileYouWaitHtml(table) + needSomethingHtml(table);
    h += '<div class="card mt12"><div class="rowflex"><span class="muted small-text grow">Guests at this table</span>' +
      '<div class="stepper"><button data-act="guests-minus">-</button><span class="q">' + (state.guests[table] || 2) + '</span><button data-act="guests-plus">+</button></div></div></div>';
  } else if (u.tab === "bill") {
    if (state.tables[table].billRequested && tableBillAmount(table) > 0) {
      h += billHtml(table);
    } else if (act.length) {
      h += '<div class="card"><h2>Bill</h2><div class="muted">Current total: <b>' + money(tableBillAmount(table)) + '</b>. Ask for the bill when you are ready to pay.</div>' +
        '<button class="btn block mt12" data-act="view-bill">View bill - ' + money(tableBillAmount(table)) + '</button></div>';
    } else {
      h += '<div class="card"><h2>Bill</h2><div class="muted">No bill yet - it builds up as you order.</div></div>';
    }
  } else {
    /* --- menu tab --- */
    h += menuHtml(table);
  }

  /* --- cart bar (menu tab only) --- */
  var cc = cartCount(table);
  if (cc > 0 && u.tab === "menu") {
    h += '<div class="cartbar"><div class="notewrap"><input class="noteinput" id="order-note" maxlength="200" placeholder="Note for the kitchen, e.g. less spicy (optional)" value="' + esc(u.orderNote || "") + '"></div>' +
      '<div class="inner"><span>' + cc + (cc === 1 ? " ITEM" : " ITEMS") + ' · ' + money(cartTotal(table)) + '</span>' +
      '<button class="btn small" data-act="place-order">Place order &rarr;</button></div></div>';
  }

  h += footHtml() + '</div>';

  /* --- dish sheet --- */
  if (u.sheet) h += sheetHtml(table, u);

  return h;
}

function statusCardHtml(o) {
  var si = stepIndex(o);
  var steps = ["Ordered", "Cooking", "Ready", "Served"].map(function (s, i) {
    var cls = i < si ? "done" : (i === si ? "now" : "");
    return '<div class="step ' + cls + '">' + s + '</div>';
  }).join("");
  var items = o.items.map(function (l) {
    return '<div class="billline"><span><span class="qty">' + l.qty + 'x</span>' + esc(l.name) + (l.size ? ' <span class="muted">(' + l.size + ')</span>' : '') + '</span><span>' + money(l.price * l.qty) + '</span></div>';
  }).join("");
  var totalSec = orderMaxPrep(o) * 60;
  var ring;
  if (o.status === "PLACED") {
    ring = '<div class="ring" data-ring data-total="' + totalSec + '" data-start="">' +
      '<svg width="120" height="120"><circle cx="60" cy="60" r="52" stroke="#3d3327" stroke-width="10" fill="none"/>' +
      '<circle class="fg" cx="60" cy="60" r="52" stroke="#f59e0b" stroke-width="10" fill="none" stroke-linecap="round" stroke-dasharray="326.7" stroke-dashoffset="0"/></svg>' +
      '<div class="t"><span data-ringtext>' + fmtDur(totalSec) + '</span><small>EST. WAIT</small></div></div>';
  } else {
    ring = '<div class="ring" data-ring data-total="' + totalSec + '" data-start="' + (o.sentAt || "") + '" data-status="' + o.status + '">' +
      '<svg width="120" height="120"><circle cx="60" cy="60" r="52" stroke="#3d3327" stroke-width="10" fill="none"/>' +
      '<circle class="fg" cx="60" cy="60" r="52" stroke="#f59e0b" stroke-width="10" fill="none" stroke-linecap="round" stroke-dasharray="326.7" stroke-dashoffset="0"/></svg>' +
      '<div class="t"><span data-ringtext>' + fmtDur(totalSec) + '</span><small>MIN LEFT</small></div></div>';
  }
  return '<div class="card"><div class="rowflex"><h2 class="grow">Order #' + o.number + '</h2>' + pill(o.status) + '</div>' +
    '<div class="ringwrap mt8">' + ring +
    '<div class="grow"><div class="muted small-text">Table ' + o.table + ' · ' + o.guests + ' guests</div>' +
    '<div style="font-weight:800;font-size:17px" class="mt8">' + (o.status === "READY" ? "Your food is ready!" : o.status === "SERVED" ? "Served. Enjoy!" : o.status === "COOKING" ? "Your food is cooking" : "Order sent to the kitchen") + '</div>' +
    '<div class="muted small-text">Placed ' + fmtClock(o.placedAt) + '</div></div></div>' +
    '<div class="steps">' + steps + '</div>' +
    '<hr class="sep">' + items +
    '<div class="billtotal"><span>Total</span><span>' + money(o.total) + '</span></div></div>';
}

function whileYouWaitHtml(table) {
  var w = getWifi();
  var h = '<div class="card"><h2>While you wait</h2>';
  if (w.ssid) {
    h += '<div class="wificard"><div class="grow"><div style="font-weight:700">Free WiFi</div>' +
      '<div class="mt8"><span class="cred">' + esc(w.ssid) + '</span> <span class="cred">' + esc(w.pass) + '</span></div></div>' +
      '<button class="btn small ghost" data-act="copy-wifi">Copy</button></div>' +
      '<div class="small-text muted" data-wifimsg></div>';
  } else {
    h += '<div class="small-text muted">WiFi: please ask our staff for the network and password.</div>';
  }
  return h + '<hr class="sep">' + quizHtml(table) + '</div>';
}

function quizHtml(table) {
  var u = cu(table);
  var qz = state.quiz[table] || { players: {} };
  var h = '<div><div style="font-weight:700">Spice Quiz</div><div class="small-text muted">5 questions, live scoreboard</div>';
  var totals = [];
  TABLES.forEach(function (n) {
    var q = state.quiz[n];
    if (!q) return;
    var sum = Object.keys(q.players).reduce(function (s, p) { return s + q.players[p].score; }, 0);
    if (sum > 0) totals.push({ t: n, s: sum });
  });
  if (totals.length) {
    h += '<div class="scoreboard mt8">' + totals.map(function (x) {
      return '<span class="scorechip">Table ' + x.t + ': <b>' + x.s + ' pts</b></span>';
    }).join("") + '</div>';
  }
  var names = Object.keys(qz.players);
  if (names.length) {
    h += '<div class="scoreboard mt8">' + names.map(function (n) {
      return '<span class="scorechip">' + esc(n) + ' <b>' + qz.players[n].score + '</b></span>';
    }).join("") + '</div>';
  }
  var local = u.quiz;
  if (!local.name) {
    h += '<div class="emailrow mt8"><input id="quiz-name" maxlength="16" placeholder="Your name" value="">' +
      '<button class="btn small" data-act="quiz-join">Play</button></div>';
  } else if (local.done) {
    h += '<div class="mt8" style="font-weight:800">Score this round: ' + local.score + ' / ' + QUIZ.length + '</div>' +
      '<button class="btn small ghost mt8" data-act="quiz-again">Play again</button>';
  } else {
    var q = QUIZ[local.idx];
    h += '<div class="mt8" style="font-weight:700">Q' + (local.idx + 1) + ' of ' + QUIZ.length + ': ' + esc(q.q) + '</div><div class="mt8">';
    q.opts.forEach(function (opt, i) {
      h += '<button class="quizopt" data-act="quiz-answer" data-i="' + i + '">' + esc(opt) + '</button>';
    });
    h += '</div><div class="small-text muted">Playing as ' + esc(local.name) + ' · score ' + local.score + '</div>';
  }
  return h + '</div>';
}

function needSomethingHtml(table) {
  var open = openAlerts(table);
  var h = '<div class="card"><h2>Need something?</h2><div class="sos">' +
    '<button class="btn big" data-act="call-waiter">Call waiter</button>' +
    '<button class="btn ghost" data-act="call-water">Water</button>' +
    '<button class="btn ghost" data-act="call-napkins">Napkins</button>' +
    '<button class="btn ghost" data-act="call-bill">Bill</button>' +
    '</div>';
  if (open.length) {
    h += '<div class="mt12">';
    open.forEach(function (a) {
      h += '<div class="alertrow"><div class="what"><b>' + esc(a.type) + '</b> · ' +
        (a.ackAt ? 'Waiter is coming' : 'Waiting for staff...') + '</div>' +
        (a.ackAt ? '<span class="tm" style="color:var(--green)" data-countup="' + a.ackAt + '">00:00</span>' : '<span class="tm" data-countup="' + a.at + '">00:00</span>') +
        '</div>';
    });
    h += '</div>';
  }
  return h + '</div>';
}

function billHtml(table) {
  var u = cu(table);
  var orders = allOrders(table).filter(function (o) { return o.status !== "PAID"; });
  var lines = [];
  orders.forEach(function (o) {
    o.items.forEach(function (l) { lines.push(l); });
  });
  var sub = tableBillAmount(table);
  var tip = Math.round(sub * u.tipPct / 100);
  var total = sub + tip;
  while (u.splitNames.length < 6) u.splitNames.push("Guest " + (u.splitNames.length + 1));
  var share = u.splitN > 0 ? Math.round(total / u.splitN) : total;

  var h = '<div class="card"><h2>Bill</h2>';
  h += lines.map(function (l) {
    return '<div class="billline"><span><span class="qty">' + l.qty + 'x</span>' + esc(l.name) + (l.size ? ' <span class="muted">(' + l.size + ')</span>' : '') + (l.deal ? ' <span class="demo-tag">DEAL</span>' : '') + '</span><span>' + money(l.price * l.qty) + '</span></div>';
  }).join("");
  h += '<div class="billline"><span>Subtotal</span><span>' + money(sub) + '</span></div>';
  if (tip > 0) h += '<div class="billline"><span>Tip (' + u.tipPct + '%)</span><span>' + money(tip) + '</span></div>';
  h += '<div class="billtotal"><span>Total</span><span>' + money(total) + '</span></div>';

  h += '<hr class="sep"><h3>Split the bill</h3><div class="rowflex"><span class="muted small-text grow">Between how many guests?</span>' +
    '<div class="stepper"><button data-act="split-minus">-</button><span class="q">' + u.splitN + '</span><button data-act="split-plus">+</button></div></div>';
  h += '<div class="guestchips">';
  for (var i = 0; i < u.splitN; i++) {
    h += '<span class="g">' + esc(u.splitNames[i] || ("Guest " + (i + 1))) + ' <b>' + money(share) + '</b></span>';
  }
  h += '</div>';

  h += '<hr class="sep"><h3>Tip</h3><div class="catchips">' +
    [0, 5, 10, 15].map(function (p) {
      return '<button class="' + (u.tipPct === p ? "on" : "") + '" data-act="tip" data-p="' + p + '">' + (p === 0 ? "No tip" : p + "%") + '</button>';
    }).join("") + '</div>';

  if (u.pay) return h + '</div>' + payPanelHtml(table, u);
  h += '<hr class="sep"><h3>Pay at table</h3>';
  if (u.payMsg) h += '<div class="small-text" style="color:#f59e0b;margin-bottom:8px">' + esc(u.payMsg) + '</div>';
  h += '<div class="paygrid">' +
    PAY_METHODS.map(function (m) {
      return '<button class="payopt' + (u.payMethod === m ? " on" : "") + '" data-act="pay-method" data-m="' + esc(m) + '">' +
        '<div class="m">' + (m === "UPI" ? "UPI (scan or open app)" : "Cash (pay the staff)") + '</div></button>';
    }).join("") + '</div>' +
    '<div class="small-text muted mt8">Pay by UPI from any UPI app, or pay cash at the counter. Your bill is marked paid once the cafe confirms it received the money.</div>' +
    '<button class="btn block mt12" data-act="pay-now"' + (u.payMethod ? "" : " disabled") + '>' + (u.payMethod ? "Pay " + money(total) + " by " + esc(u.payMethod) : "Pick a payment method") + '</button>';
  return h + '</div>';
}

function payPanelHtml(table, u) {
  var p = u.pay;
  var h = '<div class="card"><h2>' + (p.method === "UPI" ? "Pay " + money(p.total) + " by UPI" : "Pay " + money(p.total) + " in cash") + '</h2>';
  if (p.method === "UPI" && u.upi) {
    var link = upiLink(p, u.upi);
    h += '<div class="center"><div data-qr="' + esc(link) + '" data-qrsize="220" style="display:inline-block;background:#fff;padding:10px;border-radius:12px"></div></div>' +
      '<div class="small-text muted center mt8">Scan with any UPI app, or tap the button on your phone. Pay exactly <b>' + money(p.total) + '</b>.</div>' +
      '<a class="btn block mt12" href="' + esc(link) + '">Open my UPI app</a>' +
      '<div class="small-text muted center mt8">Bill reference <b>' + esc(p.ref) + '</b>. The name you see in your UPI app is the cafe bank account name.</div>';
  } else {
    h += '<div class="small-text muted">Please give <b>' + money(p.total) + '</b> to the staff. They will confirm it here.</div>';
  }
  h += '<div class="rowflex mt12"><span class="livechip">WAITING</span><span class="muted small-text grow">Waiting for the cafe to confirm your payment. This page updates by itself.</span></div>' +
    '<button class="btn block ghost mt12" data-act="pay-cancel">Cancel and choose again</button></div>';
  return h;
}

/* ---- bill PDF (tiny built-in writer, no library) ---- */
function pdfAscii(t) { return String(t == null ? "" : t).replace(/[^\x20-\x7e]/g, "?").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)"); }
function buildBillPdf(bill) {
  var lines = [];
  function L(txt, size, bold, x) { lines.push({ t: txt, s: size || 11, b: !!bold, x: x == null ? 30 : x }); }
  function R(left, right, size, bold) { lines.push({ t: left, r: right, s: size || 11, b: !!bold, x: 30 }); }
  L(state.settings.name || "The Royal Cafe", 20, true);
  L((state.settings.city || "") + " - Dine-in", 10);
  L("", 8);
  L("BILL / RECEIPT", 12, true);
  L("Table " + bill.table + "   Order " + bill.orderNumbers.map(function (n) { return "#" + n; }).join(", "), 10);
  L("Paid: " + new Date(bill.paidAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) + "   Bill ref: " + String(bill.id || "").slice(0, 8).toUpperCase(), 10);
  L("----------------------------------------------------------------", 9);
  bill.items.forEach(function (l) {
    R(l.qty + " x " + l.name + (l.size ? " (" + l.size + ")" : ""), "Rs " + (l.price * l.qty), 11);
  });
  L("----------------------------------------------------------------", 9);
  R("Subtotal", "Rs " + bill.subtotal, 11);
  if (bill.tip > 0) R("Tip" + (bill.tipPct ? " (" + bill.tipPct + "%)" : ""), "Rs " + bill.tip, 11);
  R("TOTAL PAID", "Rs " + bill.total, 14, true);
  L("Paid via " + bill.method, 10);
  L("", 8);
  L("Thank you for dining with us!", 11, true);
  var H = 60 + lines.reduce(function (a, l) { return a + l.s + 7; }, 0), W = 340, y = H - 40, ops = "";
  lines.forEach(function (l) {
    if (l.t) {
      ops += "BT /" + (l.b ? "F2" : "F1") + " " + l.s + " Tf " + l.x + " " + y.toFixed(1) + " Td (" + pdfAscii(l.t.length > 52 ? l.t.slice(0, 52) : l.t) + ") Tj ET\n";
    }
    if (l.r) {
      var w = l.r.length * l.s * 0.55;
      ops += "BT /" + (l.b ? "F2" : "F1") + " " + l.s + " Tf " + (W - 30 - w).toFixed(1) + " " + y.toFixed(1) + " Td (" + pdfAscii(l.r) + ") Tj ET\n";
    }
    y -= l.s + 7;
  });
  var objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + W + " " + Math.ceil(H) + "] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    "<< /Length " + ops.length + " >>\nstream\n" + ops + "endstream"
  ];
  var out = "%PDF-1.4\n", offs = [];
  objs.forEach(function (o, i) { offs.push(out.length); out += (i + 1) + " 0 obj\n" + o + "\nendobj\n"; });
  var xr = out.length;
  out += "xref\n0 " + (objs.length + 1) + "\n0000000000 65535 f \n";
  offs.forEach(function (o) { out += ("0000000000" + o).slice(-10) + " 00000 n \n"; });
  out += "trailer\n<< /Size " + (objs.length + 1) + " /Root 1 0 R >>\nstartxref\n" + xr + "\n%%EOF";
  var bytes = new Uint8Array(out.length);
  for (var i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 255;
  return new Blob([bytes], { type: "application/pdf" });
}
function downloadBillPdf(bill) {
  var blob = buildBillPdf(bill), url = URL.createObjectURL(blob);
  var a = document.createElement("a");
  a.href = url; a.download = "Royal-Cafe-bill-table" + bill.table + "-" + String(bill.id || Date.now()).slice(0, 6) + ".pdf";
  document.body.appendChild(a); a.click();
  setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 4000);
}

var lastReceiptBill = null;
function receiptHtml(table, bill) {
  lastReceiptBill = bill;
  var queued = state.emailQueue.filter(function (e) { return e.billId === bill.id; });
  var h = '<div class="card"><h2>Receipt</h2>' +
    '<div class="center"><div class="stamp">PAID</div></div>' +
    '<div class="muted small-text center">' + esc(state.settings.name) + ' · Table ' + bill.table + ' · Order ' + bill.orderNumbers.map(function (n) { return "#" + n; }).join(", ") + ' · ' + fmtClock(bill.paidAt) + '</div><hr class="sep">';
  h += bill.items.map(function (l) {
    return '<div class="billline"><span><span class="qty">' + l.qty + 'x</span>' + esc(l.name) + (l.size ? ' <span class="muted">(' + l.size + ')</span>' : '') + '</span><span>' + money(l.price * l.qty) + '</span></div>';
  }).join("");
  h += '<div class="billline"><span>Subtotal</span><span>' + money(bill.subtotal) + '</span></div>';
  if (bill.tip > 0) h += '<div class="billline"><span>Tip (' + bill.tipPct + '%)</span><span>' + money(bill.tip) + '</span></div>';
  h += '<div class="billtotal"><span>TOTAL</span><span>' + money(bill.total) + '</span></div>' +
    '<div class="muted small-text mt8">Paid via ' + esc(bill.method) + '</div>';
  if (bill.split && bill.split.length) {
    h += '<div class="guestchips mt8">' + bill.split.map(function (g) {
      return '<span class="g">' + esc(g.name) + ' <b>' + money(g.share) + '</b></span>';
    }).join("") + '</div>';
  }
  h += '<hr class="sep"><button class="btn block" data-act="bill-pdf" data-b="' + esc(bill.id) + '">Download bill (PDF)</button>' +
    '<div class="small-text muted mt8 center">Saves a PDF copy of this bill to your phone.</div>';
  return h + '</div>';
}

function reviewHtml(table) {
  var u = cu(table);
  var mine = state.reviews.filter(function (r) { return r.table === table; })[0];
  if (mine) {
    return '<div class="card"><h2>How was your meal?</h2>' +
      '<div style="color:var(--green);font-weight:800">Review posted &#10003; ' + mine.stars + ' / 5</div>' +
      (mine.comment ? '<div class="muted small-text mt8">&quot;' + esc(mine.comment) + '&quot;</div>' : '') + '</div>';
  }
  var stars = "";
  for (var i = 1; i <= 5; i++) stars += '<button class="' + (i <= u.reviewStars ? "on" : "") + '" data-act="star" data-n="' + i + '">&#9733;</button>';
  return '<div class="card"><h2>How was your meal?</h2><div class="stars">' + stars + '</div>' +
    '<textarea class="reviewbox" id="review-comment" maxlength="200" placeholder="Anything to tell us? (optional)"></textarea>' +
    '<button class="btn block mt12" data-act="post-review"' + (u.reviewStars ? "" : " disabled") + '>Post review</button></div>';
}

function menuHtml(table) {
  var u = cu(table);
  var cats = getCats();
  if (cats.indexOf(u.cat) === -1) u.cat = "All";
  var q = u.q.trim().toLowerCase();
  var dishes = getMenu().filter(function (d) {
    if (u.cat !== "All" && d.cat !== u.cat) return false;
    if (q && d.name.toLowerCase().indexOf(q) === -1) return false;
    return true;
  });
  var cart = cartOf(table);
  var h = '<div class="card"><div class="rowflex"><h2 class="grow">Menu</h2></div>' +
    '<input class="searchbox" id="menu-search" placeholder="Search dishes..." value="' + esc(u.q) + '">' +
    '<div class="catchips">' + cats.map(function (c) {
      return '<button class="' + (u.cat === c ? "on" : "") + '" data-act="cat" data-c="' + c + '">' + c + '</button>';
    }).join("") + '</div>';
  if (!getMenu().length) h += '<div class="muted center" style="padding:16px">The menu is being set up. Please ask our staff for today\'s menu.</div>';
  else if (!dishes.length) h += '<div class="muted center" style="padding:16px">No dishes match.</div>';
  h += dishes.map(function (d) {
    var inCart = [];
    cart.forEach(function (l, idx) { if (l.dishId === d.id) inCart.push(idx); });
    var right;
    if (inCart.length) {
      var idx = inCart[0];
      var qty = cart[idx].qty;
      for (var k = 1; k < inCart.length; k++) qty += cart[inCart[k]].qty;
      right = '<div class="stepper"><button data-act="cart-minus" data-idx="' + idx + '">-</button><span class="q">' + qty + '</span><button data-act="open-sheet" data-id="' + d.id + '">+</button></div>';
    } else {
      right = '<button class="addbtn" data-act="open-sheet" data-id="' + d.id + '">+</button>';
    }
    return '<div class="dish"><span class="vegdot' + (d.veg ? "" : " nonveg") + '"></span>' +
      (d.img ? '<img class="dishimg" loading="lazy" src="' + esc(d.img) + '" alt="">' : '<div class="thumb">' + dishEmoji(d) + '</div>') +
      '<div class="info"><div class="name">' + esc(d.name) + '</div><div class="desc">' + esc(d.desc) + '</div>' +
      '<div class="price">' + money(d.price) + (d.sizes ? " <span class=\"muted\" style=\"font-weight:400\">half " + money(d.sizes[0].price) + "</span>" : "") + '</div></div>' + right + '</div>';
  }).join("");
  return h + '</div>';
}

function sheetHtml(table, u) {
  var d = dishById(u.sheet);
  if (!d) return "";
  var size = u.sheetSize;
  if (d.sizes && !size) size = d.sizes[d.sizes.length - 1].label; /* default Full */
  var unit = d.sizes ? d.sizes.filter(function (s) { return s.label === size; })[0].price : d.price;
  var lineTotal = unit * u.sheetQty;
  var h = '<div class="sheet-bg" data-act="close-sheet"></div><div class="sheet">' +
    '<div class="rowflex"><h2 class="grow">' + esc(d.name) + '</h2><button class="btn small ghost" data-act="close-sheet">Close</button></div>' +
    (d.img ? '<img class="sheetimg" src="' + esc(d.img) + '" alt="">' : '') +
    '<div class="muted">' + esc(d.desc) + '</div>' +
    '<div class="tagrow">' +
    (d.allergens.length ? d.allergens.map(function (a) { return '<span class="allergen">' + esc(a) + '</span>'; }).join("") : '<span class="allergen">No listed allergens</span>') +
    '</div>' +
    '<div class="rowflex"><span class="muted small-text">Spice</span>' + chilliRow(d.spice) + '</div>';
  if (d.sizes) {
    h += '<div class="seg mt12">' + d.sizes.map(function (s) {
      return '<button class="' + (s.label === size ? "on" : "") + '" data-act="sheet-size" data-s="' + s.label + '">' + s.label + ' - ' + money(s.price) + '</button>';
    }).join("") + '</div>';
  }
  var dl = getDealDish();
  if (dl && state.settings.dealPrice > 0) {
    h += '<div class="deal"><div><div style="font-weight:700">Add ' + esc(dl.name) + ' ' + money(state.settings.dealPrice) + '</div>' +
      '<div class="small-text muted">Deal price, regular ' + money(dl.price) + '</div></div>' +
      '<button class="btn small b" data-act="add-deal">Add deal</button></div>';
  }
  h += '<div class="rowflex mt12"><div class="stepper"><button data-act="sheet-minus">-</button><span class="q">' + u.sheetQty + '</span><button data-act="sheet-plus">+</button></div>' +
    '<button class="btn grow" data-act="sheet-add">Add to order - ' + money(lineTotal) + '</button></div>' +
    '</div>';
  return h;
}

/* ---------------- staff view ---------------- */
function renderStaff() {
  var h = '<div class="shell">' + brandHtml(null) + backbar("Staff - Live floor", "#/");
  h += '<div class="card"><h2>Payments waiting' + (pendingPays.length ? ' (' + pendingPays.length + ')' : '') + '</h2>';
  if (!pendingPays.length) h += '<div class="muted small-text">No payments waiting. When a guest pays, it shows here. Tap the green tick only after you see the money in the cafe UPI app or you hold the cash.</div>';
  pendingPays.forEach(function (p) {
    h += '<div class="alertrow" style="border-color:var(--blue)"><div class="what"><b>Table ' + p.table + '</b> · ' + esc(p.method) + ' · <b>' + money(p.total) + '</b> · ref ' + esc(p.ref) + '</div>' +
      '<button class="btn small ok" data-act="staff-pay-ok" data-id="' + esc(p.id) + '">&#10003; Received</button>' +
      '<button class="btn small ghost" data-act="staff-pay-no" data-id="' + esc(p.id) + '">&#10005; Not received</button></div>';
  });
  h += '</div>';

  h += '<div class="floormap">';
  TABLES.forEach(function (n) {
    var st = deriveTableState(n);
    var amt = tableBillAmount(n);
    h += '<button class="tcell s-' + st + '" data-act="staff-table" data-t="' + n + '">' +
      '<div class="tn">T' + n + '</div><div class="ts">' + st + '</div>' +
      (amt > 0 ? '<div class="amt">' + money(amt) + '</div>' : '<div class="amt">&nbsp;</div>') + '</button>';
  });
  h += '</div>';

  var stTok = staffToken();
  if (stTok && (!renderStaff.codesAt || Date.now() - renderStaff.codesAt > 6000)) {
    renderStaff.codesAt = Date.now();
    apiCall("table-codes", { tables: TABLES }, stTok).then(function (r) {
      if (!r || !r.codes) return;
      var sig = JSON.stringify(r.codes);
      if (sig !== renderStaff.codesSig) {
        renderStaff.codesSig = sig;
        renderStaff.codes = r.codes;
        if (renderStaff.qr) renderStaff.qr = r.codes;
        render();
      }
    });
  }
  h += '<div class="card"><div class="sechead"><h2>Table codes</h2></div><div class="small-text muted" style="margin-bottom:8px">Each table has a temporary code. It joins a booked table and changes by itself after the table is paid and freed.</div>';
  if (renderStaff.codes) {
    h += '<div class="grid tables">';
    renderStaff.codes.forEach(function (c) {
      h += '<div class="qr-cell"><b>Table ' + c.table + '</b><div class="small-text" style="font-size:17px;letter-spacing:1px;font-weight:700">' + esc(c.code.slice(0, 4) + "-" + c.code.slice(4)) + '</div></div>';
    });
    h += '</div>';
  } else {
    h += '<div class="small-text muted">Loading codes...</div>';
  }
  h += '</div>';
  h += '<div class="rowflex mt8"><button class="btn small" data-act="qr-open">Table QR codes (show / print)</button></div>';
  if (renderStaff.qr) {
    var qbase = location.origin + location.pathname;
    h += '<div class="sheet-bg" data-act="qr-close"></div><div class="sheet qrsheet"><div class="rowflex noprint"><h2 class="grow">Table QR codes</h2>' +
      '<button class="btn small" data-act="qr-print">Print</button> <button class="btn small ghost" data-act="qr-close">Close</button></div>' +
      '<div class="small-text muted noprint">Each QR opens only its own table and joins it. Each QR is permanent: print it once and keep it on the table. It opens the table whenever nobody has booked it. Once a guest has booked, others join with the temporary code shown under Table codes.</div><div class="grid tables">';
    renderStaff.qr.forEach(function (c) {
      h += '<div class="qr-cell"><div class="qrbox" data-qrsize="200" data-qr="' + esc(qbase + "#/table/" + c.table + "?k=" + (c.permanent || c.code)) + '"></div>' +
        '<br><b>Table ' + c.table + '</b><div class="small-text">Code: ' + esc(c.code.slice(0, 4) + "-" + c.code.slice(4)) + '</div></div>';
    });
    h += '</div></div>';
  }
  /* table detail */
  var sel = renderStaff.sel;
  if (sel) h += staffTableDetail(sel);

  h += '<div class="cols mt16"><div>';
  /* new orders inbox */
  h += '<div class="card"><h2>New orders</h2>';
  var placed = Object.keys(state.orders).map(function (k) { return state.orders[k]; })
    .filter(function (o) { return o.status === "PLACED"; })
    .sort(function (a, b) { return a.placedAt < b.placedAt ? -1 : 1; });
  if (!placed.length) h += '<div class="muted small-text">No new orders.</div>';
  placed.forEach(function (o) {
    h += '<div class="ocard"><div class="top"><span class="tno">Table ' + o.table + ' · Order #' + o.number + '</span>' + pill(o.status) + '</div>' +
      '<div class="muted small-text">' + o.guests + ' guests · <span data-countup="' + o.placedAt + '">00:00</span> ago</div>' +
      (o.note ? '<div class="ordernote">' + emo("📝") + ' ' + esc(o.note) + '</div>' : '') +
      o.items.map(function (l) {
        return '<div class="billline"><span><span class="qty">' + l.qty + 'x</span>' + esc(l.name) + (l.size ? ' <span class="muted">(' + l.size + ')</span>' : '') + '</span><span>' + money(l.price * l.qty) + '</span></div>';
      }).join("") +
      '<div class="billtotal"><span>Total</span><span>' + money(o.total) + '</span></div>' +
      '<button class="btn block mt8" data-act="send-kitchen" data-o="' + o.id + '">Send to kitchen &rarr;</button></div>';
  });
  h += '</div>';

  /* cooking / ready / served */
  h += '<div class="card"><h2>In progress</h2>';
  var prog = Object.keys(state.orders).map(function (k) { return state.orders[k]; })
    .filter(function (o) { return o.status === "COOKING" || o.status === "READY" || o.status === "SERVED"; })
    .sort(function (a, b) { return (a.sentAt || "") < (b.sentAt || "") ? -1 : 1; });
  if (!prog.length) h += '<div class="muted small-text">Nothing cooking right now.</div>';
  prog.forEach(function (o) {
    var tix = orderTickets(o.id);
    var doneN = tix.filter(function (t) { return t.done; }).length;
    h += '<div class="ocard"><div class="top"><span class="tno">Table ' + o.table + ' · Order #' + o.number + '</span>' + pill(o.status) + '</div>' +
      '<div class="muted small-text">' + doneN + ' of ' + tix.length + ' dishes done' +
      (o.status === "COOKING" ? ' · cooking <span data-countup="' + o.sentAt + '">00:00</span>' : '') + '</div>' +
      '<div class="small-text mt8">' + o.items.map(function (l) { return l.qty + "x " + esc(l.name); }).join(", ") + '</div>' +
      (o.status === "READY" ? '<button class="btn ok block mt8" data-act="serve" data-o="' + o.id + '">Mark served</button>' : '') +
      '</div>';
  });
  h += '</div></div>';

  /* waiter alerts */
  h += '<div><div class="card"><h2>Waiter alerts</h2>';
  var alerts = [];
  TABLES.forEach(function (n) {
    (state.alerts[n] || []).forEach(function (a) { if (!a.resolvedAt) alerts.push({ table: n, a: a }); });
  });
  alerts.sort(function (x, y) { return x.a.at < y.a.at ? -1 : 1; });
  if (!alerts.length) h += '<div class="muted small-text">No open requests.</div>';
  alerts.forEach(function (x) {
    h += '<div class="alertrow"><div class="what"><b>Table ' + x.table + '</b> · ' + esc(x.a.type) +
      (x.a.ackAt ? ' <span class="demo-tag">ACKNOWLEDGED</span>' : '') + '</div>' +
      '<span class="tm" data-countup="' + x.a.at + '">00:00</span>' +
      (x.a.ackAt ? '' : '<button class="btn small" data-act="ack" data-t="' + x.table + '" data-a="' + x.a.id + '">Acknowledge</button>') +
      '<button class="btn small ghost" data-act="resolve" data-t="' + x.table + '" data-a="' + x.a.id + '">Resolve</button></div>';
  });
  h += '</div>';

  /* tables guests left without paying (leftover or canceled orders) */
  h += '<div class="card"><h2>Free a table</h2>' +
    '<div class="small-text muted" style="margin-bottom:10px">Tables free themselves automatically once the bill is fully paid. Use this only for tables guests left without paying. The next customers get a fresh table: no old names, cart or order status. Bills and sales stay saved with the owner.</div>';
  var clearable = TABLES.filter(canFree);
  if (!clearable.length) h += '<div class="muted small-text">No tables waiting to be freed.</div>';
  clearable.forEach(function (n) {
    var leftover = allOrders(n).length;
    h += '<div class="alertrow" style="border-color:var(--blue)"><div class="what"><b>Table ' + n + '</b> · ' + leftover + (leftover === 1 ? ' order' : ' orders') + ' left over</div>' +
      '<button class="btn small ok" data-act="clear-table" data-t="' + n + '">Free table - new customer</button></div>';
  });
  h += '</div></div></div>';

  h += '<div class="center mt12"><button class="btn small ghost" data-act="logout">Sign out</button></div>';
  h += footHtml() + '</div>';
  return h;
}

function staffTableDetail(n) {
  var st = deriveTableState(n);
  var orders = allOrders(n);
  var h = '<div class="sheet-bg" data-act="staff-table-close"></div><div class="sheet"><div class="rowflex"><h2 class="grow">Table ' + n + ' - ' + st + '</h2>' +
    '<button class="btn small ghost" data-act="staff-table-close">Close</button></div>';
  if (!orders.length) h += '<div class="muted small-text">No orders yet.</div>';
  orders.forEach(function (o) {
    h += '<div class="ocard"><div class="top"><span class="tno">Order #' + o.number + '</span>' + pill(o.status) + '</div>' +
      o.items.map(function (l) { return '<div class="billline"><span><span class="qty">' + l.qty + 'x</span>' + esc(l.name) + '</span><span>' + money(l.price * l.qty) + '</span></div>'; }).join("") +
      '<div class="billtotal"><span>Total</span><span>' + money(o.total) + '</span></div></div>';
  });
  var open = openAlerts(n);
  if (open.length) {
    h += '<h3>Open alerts</h3>';
    open.forEach(function (a) {
      h += '<div class="alertrow"><div class="what"><b>' + esc(a.type) + '</b></div><span class="tm" data-countup="' + a.at + '">00:00</span></div>';
    });
  }
  if (canFree(n)) {
    h += '<button class="btn ok block mt12" data-act="clear-table" data-t="' + n + '">Free table - new customer</button>' +
      '<div class="small-text muted mt8">Nothing active on this table. Free it so the next customers start fresh; bills and sales stay saved with the owner.</div>';
  }
  return h + '</div>';
}

/* ---------------- kitchen view ---------------- */
function renderKitchen() {
  var h = '<div class="shell">' + backbar("", "#/") +
    '<div class="khead"><h1>KITCHEN DISPLAY</h1><span class="live">LIVE</span>' +
    '<span class="kclock" data-clock>' + fmtClock(null) + '</span></div>';
  h += '<div class="kcols">';
  ["TANDOOR", "CURRY", "DRINKS"].forEach(function (station) {
    var tix = [];
    Object.keys(state.orders).forEach(function (k) {
      var o = state.orders[k];
      if (o.status !== "COOKING") return;
      orderTickets(o.id).forEach(function (t) { if (t.station === station && !t.done) tix.push(t); });
    });
    tix.sort(function (a, b) { return a.startedAt < b.startedAt ? -1 : 1; });
    h += '<div class="kcol"><h2>' + station + '</h2>';
    if (!tix.length) h += '<div class="kempty">No open tickets</div>';
    tix.forEach(function (t) {
      h += '<div class="ticket" data-ticket data-prep="' + t.prep + '" data-start="' + t.startedAt + '">' +
        '<div class="dish">' + esc(t.name) + ' x' + t.qty + '</div>' +
        (t.note ? '<div class="ordernote">' + esc(t.note) + '</div>' : '') +
        '<div class="meta"><span>Table ' + t.table + '</span><span class="tm" data-countup="' + t.startedAt + '">00:00</span></div>' +
        '<button class="doneb" data-act="ticket-done" data-t="' + t.id + '">Done</button></div>';
    });
    h += '</div>';
  });
  h += '</div>' +
    '<div class="center mt12"><button class="btn small ghost" data-act="logout">Sign out</button></div>' +
    footHtml() + '</div>';
  return h;
}

/* ---------------- staff / owner sign-in ---------------- */
function renderCrewLogin(kind) {
  var h = '<div class="shell">' + brandHtml(null) + backbar(kind === "kitchen" ? "Kitchen" : "Staff", "#/");
  h += '<div class="card"><h2>Opening ' + (kind === "kitchen" ? "kitchen" : "staff") + ' screen...</h2>' +
    '<div class="small-text muted">Staff and kitchen screens need no code - they open on their own in a second. If nothing happens, check the internet connection and reopen this page.</div></div>';
  h += footHtml() + '</div>';
  return h;
}
function renderOwnerGate() {
  var ss = state.setupStatus;
  var h = '<div class="shell">' + brandHtml(null) + backbar("Owner", "#/");
  if (ss && ss.needsSetup) {
    h += '<div class="card"><h2>Set up owner access</h2>' +
      '<div class="small-text muted" style="margin-bottom:10px">First time only: create the owner PIN for this restaurant. This needs the one-time setup key, which is not stored in the app.</div>' +
      (authNote ? '<div class="formerr">' + esc(authNote) + '</div>' : '') +
      '<label class="flabel">Setup key</label><input class="finput" id="own-key" type="password" autocomplete="off" maxlength="64">' +
      '<label class="flabel">New owner PIN</label><input class="finput" id="own-pin" type="password" autocomplete="new-password" maxlength="64">' +
      '<label class="flabel">Repeat PIN</label><input class="finput" id="own-pin2" type="password" autocomplete="new-password" maxlength="64">' +
      '<button class="btn block mt12" data-act="owner-setup-go">Create owner access</button></div>';
  } else {
    h += '<div class="card"><h2>Owner sign in</h2>' +
      '<div class="small-text muted" style="margin-bottom:10px">The owner area is protected on the server. Enter the owner PIN.</div>' +
      (authNote ? '<div class="formerr">' + esc(authNote) + '</div>' : '') +
      '<input class="finput" id="own-pin" type="password" autocomplete="current-password" maxlength="64" placeholder="Owner PIN">' +
      '<button class="btn block mt12" data-act="owner-login-go">Sign in</button></div>';
  }
  h += footHtml() + '</div>';
  return h;
}

/* ---------------- owner view ---------------- */
function renderOwner() {
  var rep = state.reports || { orders: [], bills: [], reviews: [] };
  var orders = rep.orders;
  var bills = rep.bills;
  var occupied = TABLES.filter(function (n) { return deriveTableState(n) !== "FREE"; }).length;
  var sales = orders.filter(function (o) { return o.status !== "CANCELED"; }).reduce(function (s, o) { return s + o.total; }, 0);
  var collected = bills.reduce(function (s, b) { return s + b.total; }, 0);
  var rating = rep.reviews.length
    ? (rep.reviews.reduce(function (s, r) { return s + r.stars; }, 0) / rep.reviews.length).toFixed(1)
    : "-";

  var h = '<div class="shell">' + brandHtml(null) + backbar("TONIGHT - LIVE", "#/") +
    '<div class="card"><h2>Manage</h2><div class="grid roles">' +
    '<a class="role-cell" href="#/owner/menu">Food items<span class="sub">Add, edit, photos, prices, delete</span></a>' +
    '<a class="role-cell" href="#/owner/orders">Orders<span class="sub">All orders, cancel, status</span></a>' +
    '<a class="role-cell" href="#/owner/stats">Reports<span class="sub">Sales, profit, per table</span></a>' +
    '<a class="role-cell" href="#/owner/settings">Settings<span class="sub">Name, WiFi, deal price, staff code</span></a>' +
    '</div></div>' +
    '<div class="statgrid">' +
    '<div class="stat"><div class="k">TABLES</div><div class="v">' + occupied + ' / 6</div></div>' +
    '<div class="stat"><div class="k">ORDERS</div><div class="v">' + orders.length + '</div></div>' +
    '<div class="stat"><div class="k">SALES</div><div class="v amber">' + money(sales) + '</div></div>' +
    '<div class="stat"><div class="k">COLLECTED</div><div class="v green">' + money(collected) + '</div></div>' +
    '<div class="stat"><div class="k">RATING</div><div class="v">' + rating + '</div></div>' +
    '</div>' +
    '<div class="small-text muted" style="margin-bottom:14px">SALES is the gross of all placed orders, paid or not. COLLECTED counts only bills confirmed as paid.</div>' +
    '<div class="card"><h2>Floor at a glance</h2><div class="minimap">';
  TABLES.forEach(function (n) {
    var st = deriveTableState(n);
    h += '<div class="tcell s-' + st + '"><div class="tn">T' + n + '</div><div class="ts">' + st + '</div></div>';
  });
  h += '</div></div>' +
    '<div class="card"><h2>Recent reviews</h2>';
  if (!rep.reviews.length) h += '<div class="muted small-text">No reviews yet.</div>';
  rep.reviews.slice(0, 10).forEach(function (r) {
    h += '<div class="reviewrow"><span class="st">' + "&#9733;".repeat(r.stars) + '</span>' +
      '<span class="chip-mini">' + (r.table ? "Table " + r.table : "No table") + '</span>' +
      '<span class="grow">' + esc(r.comment || "(no comment)") + '</span>' +
      '<span class="muted small-text">' + fmtClock(r.at) + '</span></div>';
  });
  h += '</div>' +
    '<div class="center mt12"><button class="btn small ghost" data-act="logout">Sign out</button></div>' +
    footHtml() + '</div>';
  return h;
}

/* ---------------- navigation helpers ---------------- */
function backbar(title, fallback) {
  return '<div class="backbar"><button class="btn small ghost" data-act="nav-back" data-fallback="' + esc(fallback) + '">&#8592; Back</button>' +
    (title ? '<h1>' + esc(title) + '</h1>' : '') + '</div>';
}
function openSheet(u, id) {
  u.sheet = id; u.sheetSize = null; u.sheetQty = 1; u.sheetPushed = false;
  try { history.pushState({ spice: "sheet" }, ""); u.sheetPushed = true; } catch (e) {}
  render();
}
function closeSheet(u) {
  var pushed = u.sheetPushed;
  u.sheet = null; u.sheetPushed = false;
  if (pushed) { try { history.back(); } catch (e) {} }
  render();
}

/* ---------------- owner: menu manager ---------------- */
var dishFormImg = null;
function renderOwnerMenu() {
  var menu = getMenu();
  var h = '<div class="shell">' + brandHtml(null) + backbar("Food items", "#/owner");
  h += '<div class="card"><div class="rowflex"><h2 class="grow">Menu items (' + menu.length + ')</h2>' +
    '<a class="btn small" href="#/owner/menu/new">+ Add dish</a></div>' +
    (state.menu.length
      ? '<div class="small-text muted" style="margin-bottom:10px">Your menu is live on the server: changes reach every device within about 10 seconds. Orders already placed keep their old names and prices.</div>'
      : '<div class="small-text muted" style="margin-bottom:10px">No menu on the server yet - customers see a "menu is being set up" note until you add real dishes. Saving any change publishes your menu to every device. To bring back the menu and photos saved on this device by the older app version, use Settings &rarr; Import.</div>');
  getCats().filter(function (c) { return c !== "All"; }).forEach(function (cat) {
    h += '<h3 class="mt12">' + esc(cat) + '</h3>';
    menu.forEach(function (d) {
      if (d.cat !== cat) return;
      h += '<div class="dish orow">' +
        (d.img ? '<img class="dishimg" src="' + esc(d.img) + '" alt="">' : '<span class="vegdot' + (d.veg ? "" : " nonveg") + '"></span>') +
        '<div class="info"><div class="name">' + esc(d.name) + (d.veg ? "" : ' <span class="chip-mini">non-veg</span>') + '</div>' +
        '<div class="desc">' + esc(d.desc || "") + '</div>' +
        '<div class="price">' + money(d.price) + (d.sizes ? ' <span class="muted" style="font-weight:400">half ' + money(d.sizes[0].price) + '</span>' : "") + '</div></div>' +
        '<a class="btn small ghost" href="#/owner/menu/edit/' + d.id + '">Edit</a>' +
        '<button class="btn small danger" data-act="dish-delete" data-id="' + d.id + '">Delete</button></div>';
    });
  });
  h += '</div>';
  h += footHtml() + '</div>';
  return h;
}

function renderDishForm(id) {
  var d = id ? dishById(id) : null;
  if (id && !d) {
    return '<div class="shell">' + brandHtml(null) + backbar("Food items", "#/owner/menu") +
      '<div class="card"><div class="muted">Dish not found. It may have been deleted.</div></div></div>';
  }
  dishFormImg = d && d.img ? d.img : null;
  var cats = getCats().filter(function (c) { return c !== "All"; });
  var isNewCat = d && cats.indexOf(d.cat) === -1;
  var h = '<div class="shell">' + brandHtml(null) + backbar(d ? "Edit dish" : "Add dish", "#/owner/menu");
  h += '<div class="card"><div id="df-err" class="formerr hidden"></div>' +
    '<label class="flabel">Dish name</label><input class="finput" id="df-name" maxlength="60" value="' + (d ? esc(d.name) : "") + '" placeholder="e.g. Paneer Tikka">' +
    '<div class="frow"><div class="fcol"><label class="flabel">Price (Rs)</label><input class="finput" id="df-price" type="number" min="1" max="100000" value="' + (d ? d.price : "") + '" placeholder="240"></div>' +
    '<div class="fcol"><label class="flabel">Cost to make (Rs) - optional</label><input class="finput" id="df-cost" type="number" min="0" max="100000" value="' + (d && d.cost ? d.cost : "") + '" placeholder="for profit report"></div></div>' +
    '<div class="small-text muted" style="margin:-4px 0 4px">Cost is frozen onto each order when it is placed; editing it later does not rewrite old orders.</div>' +
    '<div class="frow"><div class="fcol"><label class="flabel">Prep time (min)</label><input class="finput" id="df-prep" type="number" min="1" max="120" value="' + (d ? d.prep : 10) + '"></div></div>' +
    '<label class="flabel">Category</label><select class="finput" id="df-cat">' + cats.map(function (c) { return '<option' + (d && d.cat === c ? " selected" : "") + '>' + esc(c) + '</option>'; }).join("") + '<option value="__new"' + (isNewCat ? " selected" : "") + '>New category...</option></select>' +
    '<input class="finput' + (isNewCat ? "" : " hidden") + '" id="df-catnew" maxlength="30" placeholder="New category name" value="' + (isNewCat ? esc(d.cat) : "") + '">' +
    '<label class="flabel">Description</label><input class="finput" id="df-desc" maxlength="120" value="' + (d ? esc(d.desc || "") : "") + '" placeholder="Short description">' +
    '<div class="frow"><div class="fcol"><label class="flabel">Type</label><select class="finput" id="df-veg"><option value="1"' + (!d || d.veg ? " selected" : "") + '>Veg</option><option value="0"' + (d && !d.veg ? " selected" : "") + '>Non-veg</option></select></div>' +
    '<div class="fcol"><label class="flabel">Kitchen station</label><select class="finput" id="df-station">' + ["TANDOOR", "CURRY", "DRINKS"].map(function (s2) { return '<option' + (d && d.station === s2 ? " selected" : "") + '>' + s2 + '</option>'; }).join("") + '</select></div></div>' +
    '<label class="flabel">Spice level</label><select class="finput" id="df-spice">' + [0, 1, 2, 3].map(function (sp) { return '<option value="' + sp + '"' + (d && d.spice === sp ? " selected" : "") + '>' + ["None", "Mild", "Medium", "Hot"][sp] + '</option>'; }).join("") + '</select>' +
    '<label class="flabel">Allergens (comma separated)</label><input class="finput" id="df-allergens" maxlength="80" value="' + (d ? esc((d.allergens || []).join(", ")) : "") + '" placeholder="Dairy, Nuts">' +
    '<label class="fcheck"><input type="checkbox" id="df-sizes"' + (d && d.sizes ? " checked" : "") + '> Has Half / Full sizes</label>' +
    '<div class="frow' + (d && d.sizes ? "" : " hidden") + '" id="df-sizerow"><div class="fcol"><label class="flabel">Half price (Rs)</label><input class="finput" id="df-half" type="number" min="1" value="' + (d && d.sizes ? d.sizes[0].price : "") + '"></div>' +
    '<div class="fcol"><label class="flabel">Full price (Rs)</label><input class="finput" id="df-full" type="number" min="1" value="' + (d && d.sizes ? d.sizes[1].price : "") + '"></div></div>' +
    '<label class="flabel">Deal dish</label><select class="finput" id="df-deal"><option value="0"' + (!d || !d.deal ? " selected" : "") + '>No</option><option value="1"' + (d && d.deal ? " selected" : "") + '>Yes - sells at the deal price from Settings</option></select>' +
    '<label class="flabel">Photo</label>' +
    '<div id="df-photobox">' + (dishFormImg ? '<img class="sheetimg" id="df-preview" src="' + esc(dishFormImg) + '" alt="">' : '<div class="small-text muted" id="df-nophoto">No photo yet</div>') + '</div>' +
    '<div class="frow"><div class="fcol"><label class="btn small ghost block" for="df-file" style="text-align:center">Upload photo</label><input type="file" id="df-file" accept="image/*" class="hidden"></div>' +
    '<div class="fcol"><input class="finput" id="df-imgurl" placeholder="or paste image URL"></div></div>' +
    (dishFormImg ? '<button class="btn small ghost mt8" data-act="dish-photo-remove">Remove photo</button>' : '') +
    '<div class="small-text muted mt8">Uploaded photos are resized on this device, then saved to the server so every phone sees them.</div>' +
    '<hr class="sep">' +
    '<button class="btn block" data-act="dish-save" data-id="' + (d ? d.id : "") + '">Save dish</button>' +
    '<a class="btn ghost block mt8" href="#/owner/menu" style="text-align:center">Cancel</a>' +
    '</div>' + footHtml() + '</div>';
  return h;
}

/* ---------------- owner: orders manager ---------------- */
function renderOwnerOrders() {
  var rep = state.reports || { orders: [] };
  var orders = rep.orders.slice().sort(function (a, b) { return a.placedAt < b.placedAt ? 1 : -1; });
  var h = '<div class="shell">' + brandHtml(null) + backbar("Orders", "#/owner");
  h += '<div class="card"><h2>All orders (' + orders.length + ')</h2>';
  if (!orders.length) h += '<div class="muted small-text">No orders yet. Place one from a table screen first.</div>';
  orders.forEach(function (o) {
    h += '<div class="ocard"><div class="top"><span class="tno">Table ' + o.table + ' · Order #' + o.number + '</span>' + pill(o.status) + '</div>' +
      '<div class="muted small-text">Placed ' + fmtClock(o.placedAt) + ' · ' + o.guests + ' guests</div>' +
      o.items.map(function (l) { return '<div class="billline"><span><span class="qty">' + l.qty + 'x</span>' + esc(l.name) + (l.size ? ' <span class="muted">(' + l.size + ')</span>' : "") + '</span><span>' + money(l.price * l.qty) + '</span></div>'; }).join("") +
      '<div class="billtotal"><span>Total</span><span>' + money(o.total) + '</span></div>' +
      '<div class="rowflex mt8">' +
      (o.status === "PLACED" ? '<button class="btn small" data-act="send-kitchen" data-o="' + o.id + '">Send to kitchen</button>' : "") +
      (o.status === "READY" ? '<button class="btn small ok" data-act="serve" data-o="' + o.id + '">Mark served</button>' : "") +
      (o.status !== "PAID" && o.status !== "CANCELED" ? '<button class="btn small danger" data-act="order-cancel" data-o="' + o.id + '">Cancel order</button>' : "") +
      '</div></div>';
  });
  h += '</div>' + footHtml() + '</div>';
  return h;
}

/* ---------------- owner: reports ---------------- */
function renderOwnerStats() {
  var rep = state.reports || { orders: [], bills: [] };
  var orders = rep.orders;
  var live = orders.filter(function (o) { return o.status !== "CANCELED"; });
  var canceled = orders.filter(function (o) { return o.status === "CANCELED"; });
  var bills = rep.bills;
  var itemsSold = live.reduce(function (s, o) { return s + o.items.reduce(function (a, l) { return a + l.qty; }, 0); }, 0);
  var sales = live.reduce(function (s, o) { return s + o.total; }, 0);
  var collected = bills.reduce(function (s, b) { return s + b.total; }, 0);
  var pending = live.filter(function (o) { return o.status !== "PAID"; }).reduce(function (s, o) { return s + o.total; }, 0);
  var canceledAmt = canceled.reduce(function (s, o) { return s + o.total; }, 0);

  var h = '<div class="shell">' + brandHtml(null) + backbar("Reports", "#/owner");
  h += '<div class="statgrid">' +
    '<div class="stat"><div class="k">ORDERS</div><div class="v">' + live.length + '</div></div>' +
    '<div class="stat"><div class="k">ITEMS SOLD</div><div class="v">' + itemsSold + '</div></div>' +
    '<div class="stat"><div class="k">SALES</div><div class="v amber">' + money(sales) + '</div></div>' +
    '<div class="stat"><div class="k">COLLECTED</div><div class="v green">' + money(collected) + '</div></div>' +
    '<div class="stat"><div class="k">AWAITING PAYMENT</div><div class="v">' + money(pending) + '</div></div>' +
    '<div class="stat"><div class="k">CANCELED</div><div class="v">' + canceled.length + '</div></div>' +
    '</div>' +
    '<div class="small-text muted" style="margin-bottom:14px">SALES counts every placed order, paid or not' +
    (canceled.length ? ' (' + canceled.length + ' canceled, ' + money(canceledAmt) + ' excluded)' : ' (canceled excluded)') +
    '. COLLECTED is bills confirmed as paid, tips included. AWAITING PAYMENT is food ordered but not paid yet.</div>';

  /* daily earnings (India time) */
  function istDay(iso) { try { return new Date(iso).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }); } catch (e) { return ""; } }
  var days = {};
  function dayRec(d) { return days[d] || (days[d] = { collected: 0, bills: 0, cash: 0, upi: 0, tips: 0, orders: 0, sales: 0 }); }
  bills.forEach(function (b) {
    var d = istDay(b.paidAt); if (!d) return; var r = dayRec(d);
    r.collected += b.total; r.bills += 1; r.tips += (b.tip || 0);
    if (String(b.method).toLowerCase() === "cash") r.cash += b.total; else r.upi += b.total;
  });
  live.forEach(function (o) { var d = istDay(o.placedAt); if (!d) return; var r = dayRec(d); r.orders += 1; r.sales += o.total; });
  var todayKey = istDay(new Date().toISOString());
  var dayKeys = Object.keys(days); if (dayKeys.indexOf(todayKey) === -1) dayKeys.push(todayKey);
  dayKeys.sort().reverse();
  var tr = dayRec(todayKey);
  h += '<div class="card"><h2>Today\'s earnings</h2>' +
    '<div class="statgrid" style="margin-top:8px">' +
    '<div class="stat"><div class="k">COLLECTED TODAY</div><div class="v green">' + money(tr.collected) + '</div></div>' +
    '<div class="stat"><div class="k">BILLS PAID</div><div class="v">' + tr.bills + '</div></div>' +
    '<div class="stat"><div class="k">CASH</div><div class="v">' + money(tr.cash) + '</div></div>' +
    '<div class="stat"><div class="k">UPI</div><div class="v">' + money(tr.upi) + '</div></div></div>' +
    '<div class="small-text muted">Tips today ' + money(tr.tips) + ' (included in collected). Days run midnight to midnight, India time.</div>' +
    '<h3 class="mt12">Day by day</h3>';
  dayKeys.slice(0, 14).forEach(function (d) {
    var r = dayRec(d);
    h += '<div class="billline"><span>' + (d === todayKey ? '<b>Today</b> ' : '') + esc(d) + ' <span class="muted small-text">' + r.bills + (r.bills === 1 ? ' bill' : ' bills') + ' · cash ' + money(r.cash) + ' · UPI ' + money(r.upi) + '</span></span><span><b>' + money(r.collected) + '</b></span></div>';
  });
  h += '</div>';

  /* per-table breakdown */
  h += '<div class="card"><h2>Per table</h2>' +
    '<div class="small-text muted" style="margin-bottom:10px">Every order on the server, by table. Paid bills stay here after a table frees up for the next customers.</div>';
  TABLES.forEach(function (n) {
    var tOrders = orders.filter(function (o) { return o.table === n; }).sort(function (a, b) { return a.placedAt < b.placedAt ? -1 : 1; });
    var tLive = tOrders.filter(function (o) { return o.status !== "CANCELED"; });
    var tCollected = bills.filter(function (b) { return b.table === n; }).reduce(function (s, b) { return s + b.total; }, 0);
    var tValue = tLive.reduce(function (s, o) { return s + o.total; }, 0);
    var tItems = tLive.reduce(function (s, o) { return s + o.items.reduce(function (a, l) { return a + l.qty; }, 0); }, 0);
    h += '<div class="ocard"><div class="top"><span class="tno">Table ' + n + '</span><span class="chip-mini">' + deriveTableState(n) + '</span></div>' +
      '<div class="muted small-text">' + tLive.length + ' orders · ' + tItems + ' items · ordered ' + money(tValue) + ' · collected ' + money(tCollected) + '</div>';
    if (!tOrders.length) h += '<div class="muted small-text mt8">No orders yet.</div>';
    tOrders.forEach(function (o) {
      h += '<div class="billline"><span><span class="qty">#' + o.number + '</span>' +
        o.items.map(function (l) { return l.qty + "x " + esc(l.name); }).join(", ") + '</span>' +
        '<span>' + pill(o.status) + ' ' + money(o.total) + '</span></div>';
    });
    h += '</div>';
  });
  h += '</div>';

  /* dishes sold */
  var byDish = {};
  live.forEach(function (o) { o.items.forEach(function (l) {
    if (!byDish[l.name]) byDish[l.name] = { qty: 0, rev: 0 };
    byDish[l.name].qty += l.qty; byDish[l.name].rev += l.qty * l.price;
  }); });
  var top = Object.keys(byDish).map(function (nm) { return { name: nm, qty: byDish[nm].qty, rev: byDish[nm].rev }; })
    .sort(function (a, b) { return b.qty - a.qty; }).slice(0, 8);
  h += '<div class="card"><h2>Dishes sold</h2>';
  if (!top.length) h += '<div class="muted small-text">Nothing sold yet.</div>';
  top.forEach(function (d2) {
    h += '<div class="billline"><span><span class="qty">' + d2.qty + 'x</span>' + esc(d2.name) + '</span><span>' + money(d2.rev) + '</span></div>';
  });
  h += '</div>';

  /* profit: only items with a cost snapshot count; unknown cost is never treated as zero.
     Cost and price are frozen onto each order line when the order is placed. */
  var profitKnown = 0, knownQty = 0, unknownQty = 0;
  live.forEach(function (o) { o.items.forEach(function (l) {
    if (typeof l.cost === "number" && l.cost > 0) { profitKnown += (l.price - l.cost) * l.qty; knownQty += l.qty; }
    else unknownQty += l.qty;
  }); });
  var other = Number(state.settings.otherCosts) || 0;
  var tipsTotal = bills.reduce(function (s, b) { return s + (b.tip || 0); }, 0);
  h += '<div class="card"><h2>Profit (estimated)</h2>';
  if (!live.length) {
    h += '<div class="muted small-text">No sales yet.</div>';
  } else if (knownQty === 0) {
    h += '<div class="muted small-text">No dish costs entered yet. Open Food items, edit a dish and fill "Cost to make"; it applies to orders placed after you save. Sales alone are not profit.</div>';
  } else {
    h += '<div class="billline"><span>Profit on ' + knownQty + ' item' + (knownQty === 1 ? '' : 's') + ' with cost set</span><span>' + money(profitKnown) + '</span></div>';
    if (other > 0) {
      h += '<div class="billline"><span>Other costs (from Settings)</span><span>- ' + money(other) + '</span></div>' +
        '<div class="billtotal"><span>Estimated profit after other costs</span><span>' + money(profitKnown - other) + '</span></div>';
    }
    if (unknownQty > 0) h += '<div class="small-text muted mt8">' + unknownQty + ' sold item' + (unknownQty === 1 ? ' has' : 's have') + ' no cost set, so this is not the full profit yet. Add "Cost to make" in Food items; it applies to new orders.</div>';
  }
  if (tipsTotal > 0) h += '<div class="billline mt8"><span>Tips collected (not counted in profit)</span><span>' + money(tipsTotal) + '</span></div>';
  h += '<div class="small-text muted mt8">Counts sold items (canceled excluded), paid or not. Each line uses the price and cost frozen when its order was placed; orders without a cost count as unknown, never zero.</div>';
  h += '</div>';

  h += footHtml() + '</div>';
  return h;
}

/* ---------------- owner: settings ---------------- */
function renderOwnerSettings() {
  var st = state.settings;
  var deal = getDealDish();
  var ss = state.setupStatus || {};
  var legacy = legacyState();
  var h = '<div class="shell">' + brandHtml(null) + backbar("Settings", "#/owner");
  h += '<div class="card"><h2>Restaurant details</h2>' +
    '<label class="flabel">Restaurant name</label><input class="finput" id="set-name" maxlength="40" value="' + esc(st.name) + '">' +
    '<label class="flabel">City / tagline</label><input class="finput" id="set-city" maxlength="40" value="' + esc(st.city) + '">' +
    '<label class="flabel">WiFi name (SSID)</label><input class="finput" id="set-wifissid" maxlength="32" value="' + esc(st.wifiSsid) + '">' +
    '<label class="flabel">WiFi password</label><input class="finput" id="set-wifipass" maxlength="32" value="' + esc(st.wifiPass) + '">' +
    '<label class="flabel">Deal price (Rs)' + (deal ? " - " + esc(deal.name) : " - no deal dish on the menu") + '</label><input class="finput" id="set-deal" type="number" min="0" value="' + st.dealPrice + '">' +
    '<label class="flabel">Today\'s special - title (leave empty to hide)</label><input class="finput" id="set-sptitle" maxlength="40" placeholder="e.g. Butter Chicken Combo" value="' + esc(st.specialTitle || "") + '">' +
    '<label class="flabel">Today\'s special - offer line</label><input class="finput" id="set-sptext" maxlength="120" placeholder="e.g. Rs 199 only, with naan and lassi" value="' + esc(st.specialText || "") + '">' +
    '<label class="flabel">Other costs (Rs) - optional</label><input class="finput" id="set-costs" type="number" min="0" value="' + (Number(st.otherCosts) || 0) + '">' +
    '<div class="small-text muted" style="margin:-4px 0 4px">Rent, staff, packaging and so on, for the report period. Used only in the profit report.</div>' +
    '<button class="btn block mt12" data-act="settings-save">Save settings</button>' +
    '<div class="small-text muted mt8">Saved to the server - every device updates within about 10 seconds.</div></div>';

  h += '<div class="card"><h2>UPI payments</h2>' +
    '<div class="small-text muted">Guests pay by UPI to this ID. Money goes straight to your bank account. Staff confirm each payment.</div>' +
    '<label class="flabel">UPI ID (name@bank)</label><input class="finput" id="set-upi" maxlength="64" value="' + esc(renderOwnerSettings.upi || "") + '" placeholder="loading...">' +
    '<label class="flabel">Name shown in the payment link</label><input class="finput" id="set-upiname" maxlength="40" value="' + esc(renderOwnerSettings.upiName || "") + '">' +
    '<button class="btn block mt12" data-act="upi-save">Save UPI details</button></div>';
  h += '<div class="card"><h2>Staff access</h2>' +
    '<div class="small-text muted">Staff and kitchen screens open with no code - anyone with the staff link can use them. Only this owner area is protected by your PIN.</div></div>';

  h += '<div class="card"><h2>Owner PIN</h2>' +
    '<label class="flabel">Current PIN</label><input class="finput" id="set-pin-cur" type="password" autocomplete="current-password" maxlength="64">' +
    '<label class="flabel">New PIN (4-64 characters)</label><input class="finput" id="set-pin-new" type="password" autocomplete="new-password" maxlength="64">' +
    '<button class="btn block mt12" data-act="pin-save">Change PIN</button></div>';

  h += '<div class="card"><h2>Import this device&#39;s saved data</h2>' +
    '<div class="small-text muted" style="margin-bottom:10px">' +
    (legacy
      ? 'This device has data saved by the older device-only version of this app: menu, dish photos and settings. Import it to the server so every device uses it.'
      : 'No older device-only data found on this device.') + '</div>' +
    (legacy ? '<button class="btn block" data-act="import-legacy">Import menu, photos and settings to the server</button>' : '') +
    '<div class="small-text muted mt8" id="import-msg">' +
    (state.menu.length ? 'The server already has a menu - you will be asked to confirm before it is replaced.' : 'The server has no menu yet, so this import fills it directly.') + '</div></div>';

  h += '<div class="card"><h2>This device</h2>' +
    '<div class="small-text muted" style="margin-bottom:10px">Clears only this device&#39;s cache and local extras (carts, quiz scores, reward points). Orders, bills, reviews, menu and settings stay saved on the server; there is no server data wipe.</div>' +
    '<button class="btn ghost block" data-act="reset-local">Clear this device&#39;s local data</button></div>';

  h += '<div class="card"><button class="btn ghost block" data-act="logout">Sign out (owner + staff on this tab)</button></div>';
  h += footHtml() + '</div>';
  return h;
}

/* ---------------- landing ---------------- */
var landPick = null;
var scanStream = null, scanTimer = null;
function stopScan() { if (scanTimer) { clearInterval(scanTimer); scanTimer = null; } if (scanStream) { scanStream.getTracks().forEach(function (tr) { tr.stop(); }); scanStream = null; } }
function handleScanned(txt) {
  var m = String(txt || '').match(/#\/table\/(\d+)(\?k=[A-Za-z0-9-]+)?/);
  if (!m) return false;
  stopScan(); landPick = null; location.hash = m[0]; render(); return true;
}
function startScan() {
  var msg = el('scan-msg'), vid = el('scan-video');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !('BarcodeDetector' in window)) { if (msg) msg.textContent = 'This browser cannot scan inside the page. Open your phone camera app, point it at the QR on your table and tap the link.'; return; }
  var det = new BarcodeDetector({ formats: ['qr_code'] });
  navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }).then(function (st) {
    scanStream = st; vid.srcObject = st; vid.setAttribute('playsinline', ''); vid.play(); vid.classList.remove('hidden');
    if (msg) msg.textContent = 'Point the camera at the QR on your table.';
    scanTimer = setInterval(function () { det.detect(vid).then(function (r) { if (r && r.length) handleScanned(r[0].rawValue); }).catch(function () {}); }, 400);
  }).catch(function () { if (msg) msg.textContent = 'Camera permission was blocked. Allow the camera, or use your phone camera app to scan the table QR.'; });
}
function lastTable() { try { var n = Number(localStorage.getItem('spice_last_table')); return TABLES.indexOf(n) !== -1 ? n : 0; } catch (e) { return 0; } }
function goTable(n, tab) { cu(n).tab = tab; landPick = null; location.hash = '#/table/' + n; render(); window.scrollTo(0, 0); }
function renderLanding() {
  var st = state.settings;
  var menu = getMenu().filter(function (d) { return d.available !== false; });
  var pop = menu.slice(0, 4);
  var h = '<div class="shell landing"><div class="wrap">' +
    '<div class="hero2"><div class="crest"><img class="crestimg" src="/icons/cafe-192.png" alt=""></div><h1>' + esc(st.name) + '</h1>' +
    '<div class="tag">Scan. Order. Enjoy. Fresh food straight to your table.</div>' +
    '<div class="chips"><span>Dine-in</span><span>Live order tracking</span><span>Call a waiter anytime</span></div></div>';

  h += specialBanner();
  h += '<div class="card pull"><div class="sechead"><h2>How it works</h2></div><div class="steps3">' +
    '<div class="s" role="button" tabindex="0" data-act="land-scan"><span class="i">' + emo("📱") + '</span>Scan<small>QR on your table</small></div>' +
    '<div class="s" role="button" tabindex="0" data-act="land-order"><span class="i">' + emo("🍽️") + '</span>Order<small>Pick from the menu</small></div>' +
    '<div class="s" role="button" tabindex="0" data-act="land-track"><span class="i">' + emo("🔔") + '</span>Track<small>See it cooking live</small></div></div></div>';
  var tstat = state.tableStatus || {};
  var LBL = { FREE: "AVAILABLE", BOOKED: "BOOKED", EATING: "OCCUPIED", BILL: "BILL TIME" };
  h += '<div class="card"><div class="sechead"><h2>Live table status <span class="livedot"></span></h2></div>' +
    '<div class="small-text muted" style="margin-bottom:10px">Updates on its own. Green means free: scan the QR on that table and book it.</div>' +
    '<div class="floormap minimap">' +
    TABLES.map(function (n) {
      var st2 = tstat[n] || "FREE";
      return '<a class="tcell s-' + st2 + '" href="#/table/' + n + '"><div class="tn">T' + n + '</div><div class="ts">' + (LBL[st2] || st2) + '</div></a>';
    }).join("") + '</div></div>';

  if (landPick === "scan") {
    h += '<div class="card" id="pick-card"><h2>Scan your table QR</h2>' +
      '<div class="small-text muted" id="scan-msg" style="margin-bottom:10px">Tap the button and point your camera at the QR on your table.</div>' +
      '<video id="scan-video" class="scanvid hidden" muted></video>' +
      '<button class="btn block mt8" data-act="scan-start">Open camera</button>' +
      '<button class="btn ghost block mt8" data-act="scan-close">Close</button></div>';
  } else if (landPick) {
    h += '<div class="card" id="pick-card"><h2>' + (landPick === "track" ? "Which table are you at?" : "Choose your table") + '</h2>' +
      '<div class="small-text muted" style="margin-bottom:10px">' + (landPick === "track" ? "Open your table to see your order cooking live." : "Open your table to see the menu and order.") + '</div>' +
      '<div class="tblrow">' + TABLES.map(function (n) { return '<a href="#" data-act="pick-table" data-t="' + n + '">Table ' + n + '</a>'; }).join("") + '</div></div>';
  }

  if (pop.length) {
    h += '<div class="card"><div class="sechead"><h2>On the menu</h2><span class="muted small-text">' + menu.length + ' dishes</span></div><div class="pop">' +
      pop.map(function (d) { return '<div class="p"><span class="e">' + dishEmoji(d) + '</span><b>' + esc(d.name) + '</b><span>' + money(d.price) + '</span></div>'; }).join("") + '</div>' +
      '<div class="small-text muted mt8">Scan your table QR to see the full menu and order.</div></div>';
  } else {
    h += '<div class="card"><div class="sechead"><h2>On the menu</h2></div>' +
      '<div class="small-text muted">The menu is being set up. Please ask our staff for today\'s menu.</div></div>';
  }

  h += '<div class="card" id="yt-qr"><div class="sechead"><h2>Ahkam Seekho</h2></div>' +
    '<div class="center"><img src="/icons/yt-ahkam-qr.png" alt="Scan to open the Ahkam Seekho YouTube channel" width="180" height="180" style="width:180px;height:180px;background:#fff;border-radius:10px"></div>' +
    '<div class="small-text muted center mt8">Scan to watch one ahkam video every day - Ahkam Seekho</div></div>';

  h += '<div class="card"><h2>At your table</h2><div class="info small-text">' +
    '<div>' + emo('📶') + '<span>' + (state.settings.wifiSsid ? 'Free guest WiFi, details are on your table page' : 'WiFi: ask our staff for the password') + '</span></div>' +
    '<div>' + emo('🧑‍🍳') + '<span>Call a waiter or ask for the bill from your phone</span></div>' +
    '<div>' + emo('⭐') + '<span>Rate your meal after you pay</span></div></div></div>';

  h += '<div class="card" id="table-qrs"><div class="sechead"><h2>Table QR codes</h2><button class="btn small ghost noprint" data-act="print-qrs">Print</button></div>' +
    '<div class="small-text muted" style="margin-bottom:10px">Scan a table QR with your phone camera to open that table.</div><div class="grid tables">' +
    TABLES.map(function (n) { return '<div class="qr-cell"><div class="qrbox" data-qrsize="200" data-qr="' + esc(location.origin + location.pathname + '#/table/' + n) + '"></div><div><a class="tlink" href="#/table/' + n + '">Table ' + n + '</a></div></div>'; }).join("") + '</div></div>';

  h += '<div class="card center"><h2>Open this site on another phone</h2><div class="qrbox-wrap" style="margin:10px auto;background:#fff;display:inline-block;padding:10px;border-radius:14px"><div data-qr="' + esc(location.origin + location.pathname) + '" data-qrsize="160"></div></div>' +
    '<div class="small-text muted">Scan with any phone camera. Table QR codes for printing are in the Staff screen (Table QR codes).</div></div>';

  h += '<div class="card"><h2>Team access</h2><div class="crew">' +
    '<a href="#/staff">Staff<small>Floor and orders</small></a>' +
    '<a href="#/kitchen">Kitchen<small>Live tickets</small></a>' +
    '<a href="#/owner">Owner<small>Menu and reports</small></a></div></div>';

  h += footHtml() + '</div></div>';
  return h;
}

/* ---------------- router + render ---------------- */
function route() {
  var h = location.hash || "#/";
  var m = h.match(/^#\/table\/(\d+)/);
  var km = h.match(/^#\/table\/(\d+)\?k=([A-Za-z0-9-]+)/);
  if (km && TABLES.indexOf(Number(km[1])) !== -1) {
    setTableKey(Number(km[1]), km[2]);
    try { history.replaceState(null, "", location.pathname + location.search + "#/table/" + km[1]); } catch (e) {}
  }
  if (m && TABLES.indexOf(Number(m[1])) !== -1) { try { localStorage.setItem('spice_last_table', m[1]); } catch (e) {} }
  if (m && TABLES.indexOf(Number(m[1])) !== -1) return { name: "table", table: Number(m[1]) };
  if (h === "#/staff") return { name: "staff" };
  if (h === "#/kitchen") return { name: "kitchen" };
  if (h === "#/owner") return { name: "owner" };
  if (h === "#/owner/menu") return { name: "owner-menu" };
  if (h === "#/owner/menu/new") return { name: "dish-form", id: null };
  var em = h.match(/^#\/owner\/menu\/edit\/(.+)$/);
  if (em) return { name: "dish-form", id: em[1] };
  if (h === "#/owner/orders") return { name: "owner-orders" };
  if (h === "#/owner/stats") return { name: "owner-stats" };
  if (h === "#/owner/settings") return { name: "owner-settings" };
  return { name: "home" };
}

function ownerPage(r) {
  if (r.name === "owner-menu") return renderOwnerMenu();
  if (r.name === "dish-form") return renderDishForm(r.id);
  if (r.name === "owner-orders") return renderOwnerOrders();
  if (r.name === "owner-stats") return renderOwnerStats();
  if (r.name === "owner-settings") return renderOwnerSettings();
  return renderOwner();
}

function render() {
  var r = route();
  var app = el("app");
  var searchEl = el("menu-search");
  var hadFocus = searchEl && document.activeElement === searchEl;
  var selStart = hadFocus ? searchEl.selectionStart : null;
  if (r.name === "table") app.innerHTML = renderCustomer(r.table);
  else if (r.name === "staff") app.innerHTML = staffToken() ? renderStaff() : renderCrewLogin("staff");
  else if (r.name === "kitchen") app.innerHTML = staffToken() ? renderKitchen() : renderCrewLogin("kitchen");
  else if (r.name.slice(0, 5) === "owner" || r.name === "dish-form") app.innerHTML = ownerToken() ? ownerPage(r) : renderOwnerGate();
  else app.innerHTML = renderLanding();

  /* draw QRs */
  var qrs = app.querySelectorAll("[data-qr]");
  if (qrs.length && typeof QRCode !== "undefined") {
    qrs.forEach(function (box) {
      box.innerHTML = "";
      try {
        new QRCode(box, { text: box.getAttribute("data-qr"), width: Number(box.getAttribute("data-qrsize")) || 96, height: Number(box.getAttribute("data-qrsize")) || 96, correctLevel: QRCode.CorrectLevel.M });
      } catch (e) {}
    });
  }
  var s2 = el("menu-search");
  if (hadFocus && s2) { s2.focus(); try { s2.setSelectionRange(selStart, selStart); } catch (e) {} }
  document.title = r.name === "table" ? "Table " + r.table + " - " + state.settings.name : state.settings.name + " - Order from your table";
  lastFp = mirrorFp();
}
window.addEventListener("hashchange", function () { render(); syncForRoute(); });

/* ---------------- poll-friendly rendering ----------------
   The 10s sync must not rebuild the page (scroll/focus) when nothing
   changed, so renders triggered by sync compare a mirror fingerprint. */
var lastFp = "";
function mirrorFp() {
  try {
    return JSON.stringify({
      pp: pendingPays, o: state.orders, t: state.tables, a: state.alerts, m: state.menu, ts: state.tableStatus,
      rep: state.reports ? [state.reports.orders, state.reports.bills, state.reports.reviews] : null,
      s: { n: state.settings.name, c: state.settings.city, w: state.settings.wifiSsid, wp: state.settings.wifiPass, dp: state.settings.dealPrice, oc: state.settings.otherCosts, mv: state.settings.menuVersion, st: state.settings.specialTitle, sx: state.settings.specialText }
    });
  } catch (e) { return String(Date.now()); }
}
function maybeRender() {
  var r = route();
  /* don't rebuild a form while someone types in it */
  if (r.name === "dish-form" || r.name === "owner-settings") return;
  if (mirrorFp() !== lastFp) render();
}

/* ---------------- events ---------------- */
document.addEventListener("click", function (e) {
  var t = e.target.closest("[data-act]");
  if (!t) return;
  var act = t.getAttribute("data-act");
  var r = route();
  var table = r.name === "table" ? r.table : null;
  var u = table ? cu(table) : null;

  switch (act) {
    case "print-qrs": window.print(); break;
    case "land-scan": { landPick = "scan"; render(); var pc3 = el("pick-card"); if (pc3) pc3.scrollIntoView({ behavior: "smooth", block: "center" }); break; }
    case "scan-start": startScan(); break;
    case "scan-close": stopScan(); landPick = null; render(); break;
    case "land-order": { var lo = lastTable(); if (lo) goTable(lo, "menu"); else { landPick = "order"; render(); var pc = el("pick-card"); if (pc) pc.scrollIntoView({ behavior: "smooth", block: "center" }); } break; }
    case "land-track": { var lt = lastTable(); if (lt) goTable(lt, "orders"); else { landPick = "track"; render(); var pc2 = el("pick-card"); if (pc2) pc2.scrollIntoView({ behavior: "smooth", block: "center" }); } break; }
    case "pick-table": { e.preventDefault(); goTable(Number(t.getAttribute("data-t")), landPick === "track" ? "orders" : "menu"); break; }
    case "cat": u.cat = t.getAttribute("data-c"); render(); break;
    case "open-sheet": openSheet(u, t.getAttribute("data-id")); break;
    case "close-sheet": closeSheet(u); break;
    case "sheet-size": u.sheetSize = t.getAttribute("data-s"); render(); break;
    case "sheet-minus": if (u.sheetQty > 1) u.sheetQty--; render(); break;
    case "sheet-plus": u.sheetQty++; render(); break;
    case "sheet-add": {
      var d = dishById(u.sheet);
      if (d) {
        var size = d.sizes ? (u.sheetSize || d.sizes[d.sizes.length - 1].label) : null;
        var unit = d.sizes ? d.sizes.filter(function (s) { return s.label === size; })[0].price : d.price;
        addToCart(table, { dishId: d.id, name: d.name, qty: u.sheetQty, price: unit, size: size, station: d.station, prep: d.prep, deal: false });
      }
      closeSheet(u); break;
    }
    case "add-deal": {
      var dd = getDealDish();
      if (dd) addToCart(table, { dishId: dd.id, name: dd.name, qty: 1, price: state.settings.dealPrice, size: null, station: dd.station, prep: dd.prep, deal: true });
      closeSheet(u); break;
    }
    case "cart-minus": {
      var idx = Number(t.getAttribute("data-idx"));
      var c = cartOf(table);
      if (c[idx]) setCartQty(table, idx, c[idx].qty - 1);
      break;
    }
    case "book-table": {
      apiCall("book-table", { table: table, guests: state.guests[table] || 2 }).then(function (r2) {
        if (r2 && r2.busy) { try { alert("Someone else just booked this table."); } catch (e2) {} }
        syncTable(table).then(render);
      });
      break;
    }
    case "place-order": placeOrder(table); u.view = "status"; render(); break;
    case "view-bill": setBillRequested(table, true); cu(table).tab = "bill"; render(); break;
    case "cust-tab": cu(table).tab = t.getAttribute("data-v"); render(); break;
    case "receipt-done": { var uu2 = cu(table); uu2.receiptDone = true; uu2.tab = "menu"; render(); break; }
    case "guests-minus": mutate(function (s) { s.guests[table] = Math.max(1, (s.guests[table] || 2) - 1); }); break;
    case "guests-plus": mutate(function (s) { s.guests[table] = Math.min(12, (s.guests[table] || 2) + 1); }); break;
    case "copy-wifi": {
      var msg = t.closest(".card").querySelector("[data-wifimsg]");
      var wtext = getWifi().ssid + " / " + getWifi().pass;
      var done = function () { if (msg) msg.innerHTML = '<span style="color:var(--green);font-weight:700">Copied &#10003;</span>'; };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(wtext).then(done, function () { legacyCopy(wtext, done); });
      } else legacyCopy(wtext, done);
      break;
    }
    case "call-waiter": callAlert(table, "Call waiter"); break;
    case "call-water": callAlert(table, "Water"); break;
    case "call-napkins": callAlert(table, "Napkins"); break;
    case "call-bill": callAlert(table, "Bill"); break;
    case "split-minus": if (u.splitN > 1) u.splitN--; render(); break;
    case "split-plus": if (u.splitN < 6) u.splitN++; render(); break;
    case "tip": u.tipPct = Number(t.getAttribute("data-p")); render(); break;
    case "pay-method": u.payMethod = t.getAttribute("data-m"); render(); break;
    case "pay-now": {
      if (!u.payMethod || u.pay) break;
      var sub = tableBillAmount(table);
      if (sub <= 0) break;
      var tipPctNow = u.tipPct, methodNow = u.payMethod, splitN = u.splitN, names = u.splitNames.slice();
      var tip = Math.round(sub * tipPctNow / 100);
      var total = sub + tip;
      var share = Math.round(total / splitN);
      var guests = [];
      for (var i = 0; i < splitN; i++) guests.push({ name: names[i] || ("Guest " + (i + 1)), share: share });
      u.payMsg = "";
      payBill(table, guests, tipPctNow, methodNow, function (pay, err) {
        if (err) { cu(table).payMsg = err; }
        render();
      });
      break;
    }
    case "pay-cancel": cancelPay(table); break;
    case "staff-pay-ok": staffPay(t.getAttribute("data-id"), true); break;
    case "staff-pay-no": staffPay(t.getAttribute("data-id"), false); break;
    case "upi-save": {
      var vv = (el("set-upi") || {}).value || "", nn = (el("set-upiname") || {}).value || "";
      apiCall("upi-save", { upi_id: vv.trim(), upi_name: nn.trim() }, ownerToken()).then(function (r3) {
        if (authFail(r3, true)) return;
        try { alert(r3.error ? ("Not saved: " + r3.error) : "UPI payment details saved."); } catch (e3) {}
      });
      break;
    }
    case "bill-pdf": if (lastReceiptBill) { try { downloadBillPdf(lastReceiptBill); } catch (e5) { alert("Could not make the PDF. Please screenshot the bill instead."); } } break;
    case "send-receipt": {
      var input = el("receipt-email");
      var v = input ? input.value.trim() : "";
      if (!v || v.indexOf("@") === -1) { if (input) input.focus(); break; }
      var lb = u.lastBillId;
      if (lb) queueEmail(lb, v);
      render(); break;
    }
    case "star": u.reviewStars = Number(t.getAttribute("data-n")); render(); break;
    case "post-review": {
      var cm = el("review-comment");
      postReview(table, u.reviewStars, cm ? cm.value.trim() : "");
      u.reviewStars = 0;
      render(); break;
    }
    case "quiz-join": {
      var ni = el("quiz-name");
      var name = ni && ni.value.trim() ? ni.value.trim() : "Guest";
      quizJoin(table, name);
      u.quiz = { name: name, idx: 0, score: 0, done: false };
      render(); break;
    }
    case "quiz-answer": {
      var qi = Number(t.getAttribute("data-i"));
      var q = QUIZ[u.quiz.idx];
      if (qi === q.a) u.quiz.score++;
      u.quiz.idx++;
      if (u.quiz.idx >= QUIZ.length) {
        u.quiz.done = true;
        quizScore(table, u.quiz.name, u.quiz.score);
      }
      render(); break;
    }
    case "quiz-again": u.quiz.idx = 0; u.quiz.score = 0; u.quiz.done = false; render(); break;

    /* staff */
    case "join-table": {
      var jt = Number(t.getAttribute("data-t"));
      var ji = el("tk-input");
      setTableKey(jt, ji ? ji.value : "");
      syncTable(jt).then(function () { renderCustomer.badCode = lockedTables[jt] ? jt : null; render(); });
      break;
    }
    case "qr-open": {
      var qt = staffToken();
      if (!qt) break;
      apiCall("table-codes", { tables: TABLES }, qt).then(function (r) {
        if (authFail(r, !crewToken())) return;
        renderStaff.qr = (r.codes || []);
        render();
      });
      break;
    }
    case "qr-close": renderStaff.qr = null; render(); break;
    case "qr-print": try { window.print(); } catch (e3) {} break;
    case "staff-table": {
      renderStaff.sel = Number(t.getAttribute("data-t"));
      renderStaff.selPushed = false;
      try { history.pushState({ spice: "staff-table" }, ""); renderStaff.selPushed = true; } catch (e2) {}
      render(); break;
    }
    case "staff-table-close": {
      var spushed = renderStaff.selPushed;
      renderStaff.sel = null; renderStaff.selPushed = false;
      if (spushed) { try { history.back(); } catch (e2) {} }
      render(); break;
    }
    case "send-kitchen": sendToKitchen(t.getAttribute("data-o")); break;
    case "serve": markServed(t.getAttribute("data-o")); break;
    case "ack": ackAlert(Number(t.getAttribute("data-t")), t.getAttribute("data-a")); break;
    case "resolve": resolveAlert(Number(t.getAttribute("data-t")), t.getAttribute("data-a")); break;
    case "clear-table": {
      var ctn = Number(t.getAttribute("data-t"));
      if (window.confirm("Free Table " + ctn + " for the next customer? Old names, cart and order status clear from this table. Paid bills and sales stay saved with the owner.")) clearTable(ctn);
      break;
    }

    /* kitchen */
    case "ticket-done": ticketDone(t.getAttribute("data-t")); break;

    /* navigation */
    case "nav-back": {
      var fb = t.getAttribute("data-fallback") || "#/";
      if (window.history && history.length > 1) history.back();
      else location.hash = fb;
      break;
    }

    /* sign-in */
    case "crew-login-go": {
      var code = (el("crew-code") || {}).value || "";
      if (!code.trim()) break;
      authNote = "";
      apiCall("crew-login", { code: code.trim() }).then(function (r2) {
        if (r2.error === "locked") { authNote = "Too many wrong tries - locked for a while. Try again later."; render(); return; }
        if (r2.error === "crew code not set") { authNote = "The owner has not set a crew code yet."; render(); return; }
        if (r2.error) { authNote = "Wrong code."; render(); return; }
        authNote = ""; setCrewToken(r2.token);
        syncCrew().then(render);
      });
      break;
    }
    case "owner-login-go": {
      var pin = (el("own-pin") || {}).value || "";
      if (!pin) break;
      authNote = "";
      apiCall("owner-login", { pin: pin }).then(function (r2) {
        if (r2.error === "locked") { authNote = "Too many wrong tries - locked. Try again in " + (r2.retryAfterSec || 900) + " seconds."; render(); return; }
        if (r2.error === "not set up") { syncSetupStatus().then(render); return; }
        if (r2.error) { authNote = "Wrong PIN."; render(); return; }
        authNote = ""; setOwnerToken(r2.token);
        syncSetupStatus().then(function () { syncOwnerPage(route()).then(render); });
      });
      break;
    }
    case "owner-setup-go": {
      var key = (el("own-key") || {}).value || "";
      var p1 = (el("own-pin") || {}).value || "";
      var p2 = (el("own-pin2") || {}).value || "";
      if (p1.length < 4 || p1.length > 64) { authNote = "PIN must be 4-64 characters."; render(); break; }
      if (p1 !== p2) { authNote = "The two PINs do not match."; render(); break; }
      authNote = "";
      apiCall("owner-setup", { setupKey: key, pin: p1 }).then(function (r2) {
        if (r2.error) { authNote = r2.error === "bad setup key" ? "Wrong setup key." : ("Setup failed: " + r2.error); render(); return; }
        authNote = "Owner access created - now sign in with your new PIN.";
        if (!state.setupStatus) state.setupStatus = {};
        state.setupStatus.needsSetup = false;
        save(); render();
      });
      break;
    }
    case "logout": {
      setOwnerToken(null); setCrewToken(null); authNote = "";
      location.hash = "#/";
      render(); break;
    }

    /* owner: orders */
    case "order-cancel": {
      if (window.confirm("Cancel this order? The table and kitchen screens update right away.")) cancelOrder(t.getAttribute("data-o"));
      break;
    }

    /* owner: menu manager */
    case "dish-delete": deleteDish(t.getAttribute("data-id")); break;
    case "dish-save": saveDishForm(t.getAttribute("data-id") || null); break;
    case "dish-photo-remove": {
      dishFormImg = null;
      var pb = el("df-photobox");
      if (pb) pb.innerHTML = '<div class="small-text muted" id="df-nophoto">No photo yet</div>';
      t.classList.add("hidden");
      break;
    }

    /* owner: settings */
    case "settings-save": {
      var base = state.settings || {};
      var fields = [
        ["name", "Restaurant name", (el("set-name").value.trim() || "The Royal Cafe"), base.name],
        ["city", "City / tagline", (el("set-city").value.trim() || "Table service"), base.city],
        ["wifiSsid", "WiFi name", el("set-wifissid").value.trim(), base.wifiSsid],
        ["wifiPass", "WiFi password", el("set-wifipass").value.trim(), base.wifiPass],
        ["dealPrice", "Deal price", Math.round(Number(el("set-deal").value)) || 0, Number(base.dealPrice) || 0],
        ["otherCosts", "Other costs", Math.max(0, Math.round(Number(el("set-costs").value) || 0)), Number(base.otherCosts) || 0],
        ["specialTitle", "Special title", (el("set-sptitle").value || "").trim().slice(0, 40), base.specialTitle || ""],
        ["specialText", "Special offer line", (el("set-sptext").value || "").trim().slice(0, 120), base.specialText || ""]
      ];
      var data = Object.assign({}, base);
      var changes = [], kept = [];
      fields.forEach(function (f) {
        var key = f[0], label = f[1], val = f[2], old = f[3];
        var oldShown = String(old === undefined || old === null ? "" : old);
        /* a blank field means "leave it as it is", never "clear it" */
        var blank = (typeof val === "string" && !val.trim()) || (key === "dealPrice" && !val && Number(old) > 0);
        if (blank) {
          if (oldShown.trim() !== "") kept.push(label);
          return;
        }
        data[key] = val;
        if (String(val) !== oldShown) changes.push(label + ": " + (oldShown === "" ? "(खाली)" : oldShown) + " → " + val);
      });
      if (!changes.length && !kept.length) {
        banner("कुछ भी नहीं बदला - सब पहले जैसा है।", "ok");
        break;
      }
      settingsPreview(changes, kept, function () {
        apiCall("settings-save", { data: data }, ownerToken()).then(function (r2) {
          if (authFail(r2, true)) return;
          if (r2.error) { banner(r2.message || ("सेव नहीं हो सका: " + r2.error), "err"); return; }
          mutate(function (s) {
            for (var k in data) if (Object.prototype.hasOwnProperty.call(data, k)) s.settings[k] = data[k];
          });
          banner("सेव हो गया। हर डिवाइस लगभग 10 सेकंड में अपडेट हो जाएगा।", "ok");
        });
      });
      break;
    }
    case "crewcode-save": {
      var cc2 = (el("set-crewcode") || {}).value || "";
      if (cc2.length < 4 || cc2.length > 32) { try { alert("Crew code must be 4-32 characters."); } catch (e2) {} break; }
      apiCall("set-crew-code", { code: cc2 }, ownerToken()).then(function (r2) {
        if (authFail(r2, true)) return;
        if (r2.error) { try { alert("Could not save: " + r2.error); } catch (e2) {} return; }
        if (!state.setupStatus) state.setupStatus = {};
        state.setupStatus.crewSet = true; save();
        try { alert("Crew code saved. Staff and kitchen screens can sign in with it now."); } catch (e2) {}
        render();
      });
      break;
    }
    case "pin-save": {
      var cur = (el("set-pin-cur") || {}).value || "";
      var nw = (el("set-pin-new") || {}).value || "";
      if (nw.length < 4 || nw.length > 64) { try { alert("New PIN must be 4-64 characters."); } catch (e2) {} break; }
      apiCall("change-pin", { currentPin: cur, newPin: nw }, ownerToken()).then(function (r2) {
        if (authFail(r2, true)) return;
        if (r2.error) { try { alert(r2.error === "current PIN wrong" ? "Current PIN is wrong." : "Could not change PIN: " + r2.error); } catch (e2) {} return; }
        try { alert("Owner PIN changed."); } catch (e2) {}
        render();
      });
      break;
    }
    case "import-legacy": {
      var legacy = legacyState();
      if (!legacy) break;
      var lmenu = legacy.menu || [];
      var lset = legacy.settings || null;
      importMenuToServer(lmenu, defaultCats(lmenu), lset, function (ok) {
        var m = el("import-msg");
        if (m) m.textContent = ok
          ? "Imported - the server now uses this device's menu, photos and settings."
          : "Import canceled or failed - nothing on the server was changed.";
        if (ok) render();
      });
      break;
    }
    case "reset-local": {
      if (window.confirm("Clear this device's local data (cache, carts, quiz scores, points)? Orders, bills, menu and settings stay saved on the server.")) {
        try { localStorage.removeItem(KEY); } catch (e2) {}
        state = freshState();
        custUI = {};
        save(); render(); syncForRoute();
      }
      break;
    }
  }
});

function legacyCopy(text, done) {
  var ta = document.createElement("textarea");
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand("copy"); done(); } catch (e) {}
  document.body.removeChild(ta);
}

/* search input (delegated, keeps focus) */
document.addEventListener("input", function (e) {
  if (e.target && e.target.id === "menu-search") {
    var r = route();
    if (r.name === "table") { cu(r.table).q = e.target.value; render(); }
  }
  if (e.target && e.target.id === "order-note") {
    var r2 = route();
    if (r2.name === "table") cu(r2.table).orderNote = e.target.value;
  }
});

/* ---------------- publish guards (2026-12-13) ----------------
   An empty menu, or a blank settings field, can never replace what is live.
   The server checks the same rules again (edge function + database triggers),
   so an older installed copy cannot get past them either. */
var CONFIRM_PHRASE = "DELETE ALL DISHES";
function banner(msg, kind) {
  var id = "guard-banner";
  var old = document.getElementById(id);
  if (old && old.parentNode) old.parentNode.removeChild(old);
  var d = document.createElement("div");
  d.id = id;
  d.setAttribute("role", "alert");
  d.style.cssText = "position:fixed;left:10px;right:10px;top:10px;z-index:99999;padding:14px 16px;border-radius:14px;" +
    "font-size:15px;line-height:1.45;box-shadow:0 8px 24px rgba(0,0,0,.18);" +
    (kind === "ok" ? "background:#e7f6ec;color:#14532d;border:1px solid #9dd8b0;" : "background:#fdecec;color:#7f1d1d;border:1px solid #f0b4b4;");
  d.innerHTML = '<div style="display:flex;gap:10px;align-items:flex-start"><div style="flex:1">' + esc(msg) + '</div>' +
    '<button type="button" aria-label="Close" style="border:0;background:transparent;font-size:20px;line-height:1;cursor:pointer;color:inherit">&times;</button></div>';
  d.querySelector("button").onclick = function () { if (d.parentNode) d.parentNode.removeChild(d); };
  document.body.appendChild(d);
  setTimeout(function () { if (d.parentNode) d.parentNode.removeChild(d); }, 9000);
}
function askTyped(text) {
  var typed = window.prompt(text, "");
  return !!typed && typed.trim().toUpperCase() === CONFIRM_PHRASE;
}
function settingsPreview(changes, kept, onPublish) {
  var wrap = document.createElement("div");
  wrap.style.cssText = "position:fixed;inset:0;z-index:99998;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:16px";
  var box = document.createElement("div");
  box.style.cssText = "background:#fff;color:#1f2937;border-radius:18px;max-width:520px;width:100%;max-height:85vh;overflow:auto;padding:18px 18px 14px";
  var h = '<h2 style="margin:0 0 6px;font-size:18px">ये बदलाव सर्वर पर भेजें?</h2>' +
    '<div style="font-size:14px;color:#4b5563;margin-bottom:10px">नीचे वही फ़ील्ड हैं जो बदलेंगे।</div>';
  if (changes.length) {
    h += '<ul style="margin:0 0 12px 18px;padding:0;font-size:14px">' +
      changes.map(function (c) { return '<li style="margin:4px 0">' + esc(c) + '</li>'; }).join("") + '</ul>';
  } else {
    h += '<div style="font-size:14px;margin-bottom:12px">कोई भी भरा हुआ फ़ील्ड नहीं बदलेगा।</div>';
  }
  if (kept.length) {
    h += '<div style="font-size:13px;color:#4b5563;margin-bottom:4px">ये खाली छोड़े गए हैं, इसलिए पुराना मान ही रहेगा:</div>' +
      '<div style="font-size:13px;color:#4b5563;margin-bottom:12px">' + esc(kept.join(", ")) + '</div>';
  }
  h += '<div style="display:flex;gap:10px;justify-content:flex-end">' +
    '<button type="button" data-preview="cancel" style="padding:10px 14px;border-radius:12px;border:1px solid #d1d5db;background:#fff;font-size:15px">रद्द करें</button>' +
    '<button type="button" data-preview="ok" style="padding:10px 14px;border-radius:12px;border:0;background:#8e1f2f;color:#fff;font-size:15px">प्रकाशित करें</button></div>';
  box.innerHTML = h;
  wrap.appendChild(box);
  document.body.appendChild(wrap);
  function close() { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); }
  box.querySelector('[data-preview="cancel"]').onclick = close;
  box.querySelector('[data-preview="ok"]').onclick = function () { close(); onPublish(); };
}

/* ---------------- owner menu server actions ---------------- */
function defaultCats(menu) {
  var seen = [];
  menu.forEach(function (d) { if (seen.indexOf(d.cat) === -1) seen.push(d.cat); });
  return seen;
}
function importMenuToServer(menu, cats, settings, cb) {
  var st = settings ? Object.assign({}, settings) : Object.assign({}, state.settings);
  delete st.menuVersion; /* the server bumps it */
  /* always read the live menu first: an empty payload must never replace a real one */
  apiCall("menu-list", {}, ownerToken()).then(function (live) {
    if (authFail(live, true)) return cb(false);
    if (live && live.error) {
      banner("सर्वर से मेन्यू पढ़ा नहीं जा सका, इसलिए कुछ प्रकाशित नहीं किया गया।", "err");
      return cb(false);
    }
    var serverCount = (live && live.menu) ? live.menu.length : 0;
    if (!menu.length) {
      if (serverCount > 0) {
        banner("खाली मेन्यू सर्वर पर नहीं भेजा जा सकता। सर्वर पर अभी " + serverCount + " डिश मौजूद हैं, इसलिए यह प्रकाशन रोक दिया गया।", "err");
      } else {
        banner("इस डिवाइस में कोई डिश नहीं मिली, इसलिए कुछ प्रकाशित नहीं किया गया।", "err");
      }
      return cb(false);
    }
    publish(serverCount);
  });

  function publish(serverCount) {
    apiCall("import-local", { menu: menu, categories: cats, settings: st }, ownerToken()).then(function (r) {
      if (authFail(r, true)) return cb(false);
      if (r.needsConfirm) {
        if (window.confirm("The server already has a menu (" + serverCount + " dishes). Replace it with this one (" + menu.length + " dishes)?")) {
          apiCall("import-local", { menu: menu, categories: cats, settings: st, confirm: true }, ownerToken()).then(function (r2) {
            if (authFail(r2, true)) return cb(false);
            if (r2.error) { banner(r2.message || ("प्रकाशित नहीं हो सका: " + r2.error), "err"); return cb(false); }
            syncMenu().then(function () { maybeFetchPhotos(); banner("मेन्यू सर्वर पर प्रकाशित हो गया।", "ok"); cb(true); });
          });
          return;
        }
        return cb(false);
      }
      if (r.error) { banner(r.message || ("प्रकाशित नहीं हो सका: " + r.error), "err"); return cb(false); }
      syncMenu().then(function () { maybeFetchPhotos(); banner("मेन्यू सर्वर पर प्रकाशित हो गया।", "ok"); cb(true); });
    });
  }
}
function seedMenuIfEmpty(then) {
  /* nothing is seeded: the live menu only ever holds dishes the owner saved */
  then();
}
function deleteDish(id) {
  var d = dishById(id);
  if (!d) return;
  if (!window.confirm("Delete '" + d.name + "' from the menu? Orders already placed keep their records.")) return;
  var confirmText = "";
  if (state.menu.length <= 1) {
    if (!askTyped("यह मेन्यू की आखिरी डिश है। पूरा मेन्यू खाली करना है तो " + CONFIRM_PHRASE + " टाइप करें:")) {
      banner("आखिरी डिश नहीं हटाई गई - टाइप करके पुष्टि नहीं मिली।", "err");
      return;
    }
    confirmText = CONFIRM_PHRASE;
  }
  apiCall("menu-delete", { id: id, confirmText: confirmText }, ownerToken()).then(function (r) {
    if (authFail(r, true)) return;
    if (r.error) { banner(r.message || ("डिश नहीं हटी: " + r.error), "err"); return; }
    syncMenu().then(function () { maybeFetchPhotos(); render(); });
  });
}
function saveDishForm(existingId) {
  var err = el("df-err");
  function fail(msg) { if (err) { err.textContent = msg; err.classList.remove("hidden"); } }
  var name = (el("df-name") ? el("df-name").value : "").trim();
  var price = Math.round(Number(el("df-price") ? el("df-price").value : 0));
  if (!name) return fail("Dish name is required.");
  if (!(price > 0)) return fail("Enter a price in Rs (a number above 0).");
  var catSel = el("df-cat");
  var cat = catSel && catSel.value === "__new" ? ((el("df-catnew").value.trim()) || "Specials") : (catSel ? catSel.value : "Specials");
  var prep = Math.max(1, Math.min(120, Math.round(Number(el("df-prep").value) || 10)));
  var desc = el("df-desc").value.trim();
  var veg = el("df-veg").value === "1";
  var station = el("df-station").value;
  var spice = Number(el("df-spice").value) || 0;
  var allergens = el("df-allergens").value.split(",").map(function (a) { return a.trim(); }).filter(Boolean);
  var imgurl = el("df-imgurl").value.trim();
  var img = imgurl || dishFormImg || null;
  var cost = Math.round(Number(el("df-cost") ? el("df-cost").value : 0));
  var deal = el("df-deal") && el("df-deal").value === "1";
  var sizes = null;
  if (el("df-sizes").checked) {
    var half = Math.round(Number(el("df-half").value));
    var full = Math.round(Number(el("df-full").value));
    if (!(half > 0) || !(full > 0)) return fail("Enter both Half and Full prices, or untick sizes.");
    sizes = [{ label: "Half", price: half }, { label: "Full", price: full }];
    price = full;
  }
  var dish = {
    id: existingId || uid("d"), name: name, price: price, cat: cat, station: station,
    prep: prep, desc: desc, veg: veg, spice: spice, allergens: allergens, img: img, deal: deal
  };
  if (sizes) dish.sizes = sizes;
  if (cost > 0) dish.cost = cost;
  var pos = 0, existingDish = null;
  state.menu.forEach(function (d2, i) { if (d2.id === dish.id) existingDish = d2; else pos = Math.max(pos, i + 1); });
  if (existingDish && typeof existingDish.position === "number") pos = existingDish.position;
  seedMenuIfEmpty(function () {
    apiCall("menu-upsert", { dish: serverDishRow(dish, pos) }, ownerToken()).then(function (r) {
      if (authFail(r, true)) return;
      if (r.error) return fail("Save failed: " + r.error);
      syncMenu().then(function () {
        maybeFetchPhotos();
        location.hash = "#/owner/menu";
        render();
      });
    });
  });
}

/* form widget behaviour (no full re-render while typing) */
document.addEventListener("change", function (e) {
  var id = e.target && e.target.id;
  if (id === "df-sizes") {
    var row = el("df-sizerow");
    if (row) row.classList.toggle("hidden", !e.target.checked);
  } else if (id === "df-cat") {
    var cn = el("df-catnew");
    if (cn) cn.classList.toggle("hidden", e.target.value !== "__new");
  } else if (id === "df-file") {
    handleDishFile(e.target);
  }
});
function handleDishFile(input) {
  var f = input.files && input.files[0];
  if (!f) return;
  var reader = new FileReader();
  reader.onload = function () {
    var img = new Image();
    img.onload = function () {
      var max = 480;
      var scale = Math.min(1, max / Math.max(img.width, img.height));
      var cw = Math.max(1, Math.round(img.width * scale));
      var ch = Math.max(1, Math.round(img.height * scale));
      var cv = document.createElement("canvas");
      cv.width = cw; cv.height = ch;
      cv.getContext("2d").drawImage(img, 0, 0, cw, ch);
      try {
        dishFormImg = cv.toDataURL("image/jpeg", 0.8);
        var pb = el("df-photobox");
        if (pb) pb.innerHTML = '<img class="sheetimg" id="df-preview" src="' + dishFormImg + '" alt="">';
      } catch (err) {}
    };
    img.src = String(reader.result);
  };
  reader.readAsDataURL(f);
}

/* browser / Android back button: close sheet or staff detail first */
window.addEventListener("popstate", function () {
  var r = route();
  if (r.name === "table") {
    var u = cu(r.table);
    if (u.sheet) { u.sheet = null; u.sheetPushed = false; }
  }
  if (r.name === "staff" && renderStaff.sel) {
    renderStaff.sel = null; renderStaff.selPushed = false;
  }
  render();
});

/* ---------------- ticker: clocks, countups, countdown ring, ticket colours ---------------- */
setInterval(function () {
  var now = Date.now();
  document.querySelectorAll("[data-countup]").forEach(function (n) {
    var start = new Date(n.getAttribute("data-countup")).getTime();
    if (!isNaN(start)) n.textContent = fmtDur((now - start) / 1000);
  });
  document.querySelectorAll("[data-clock]").forEach(function (n) { n.textContent = fmtClock(null); });
  document.querySelectorAll("[data-ring]").forEach(function (ring) {
    var total = Number(ring.getAttribute("data-total")) || 0;
    var startStr = ring.getAttribute("data-start");
    var status = ring.getAttribute("data-status") || "";
    var remaining = total;
    if (status === "READY" || status === "SERVED") remaining = 0;
    else if (startStr) {
      var start = new Date(startStr).getTime();
      remaining = Math.max(0, total - (now - start) / 1000);
    }
    var txt = ring.querySelector("[data-ringtext]");
    if (txt) txt.textContent = fmtDur(remaining);
    var fg = ring.querySelector(".fg");
    if (fg) {
      var frac = total > 0 ? remaining / total : 0;
      fg.setAttribute("stroke-dashoffset", String(326.7 * (1 - frac)));
      fg.setAttribute("stroke", remaining <= 0 && startStr ? "#34d399" : "#f59e0b");
    }
  });
  document.querySelectorAll("[data-ticket]").forEach(function (tk) {
    var prep = Number(tk.getAttribute("data-prep")) * 60;
    var start = new Date(tk.getAttribute("data-start")).getTime();
    if (isNaN(start)) return;
    var elapsed = (now - start) / 1000;
    tk.classList.toggle("warn", elapsed > prep && elapsed <= prep * 1.5);
    tk.classList.toggle("late", elapsed > prep * 1.5);
  });
}, 1000);

/* ---------------- boot ---------------- */
render();
lastFp = mirrorFp();
syncForRoute();
setInterval(syncForRoute, POLL_MS);
/* faster checks only while a payment is waiting */
setInterval(function () {
  var r = route();
  if (r.name === "table") { var uu = cu(r.table); if (uu.pay && uu.pay.status === "PENDING") checkPay(r.table); }
  else if (r.name === "staff" && staffToken()) syncCrew().then(maybeRender);
}, 4000);
})();


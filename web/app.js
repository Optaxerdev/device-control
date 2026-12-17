import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

const { SUPABASE_URL, SUPABASE_ANON_KEY } = window.DC_CONFIG || {};
const $ = (id) => document.getElementById(id);

const ONLINE_SECONDS = 20;   // agent polls every 5s, so 20s of silence = offline
const REFRESH_MS = 4000;

const ACTIONS = [
  { id: "lock",            label: "Lock",      icon: "lock" },
  { id: "message",         label: "Message",   icon: "message", prompt: true },
  { id: "sleep",           label: "Sleep",     icon: "moon",    confirm: true },
  { id: "restart",         label: "Restart",   icon: "restart", confirm: true, danger: true },
  { id: "shutdown",        label: "Shut down", icon: "power",   confirm: true, danger: true, power: true },
];
const MORE_ACTIONS = [
  { id: "cancel_shutdown", label: "Cancel shutdown", icon: "x" },
  { id: "logoff",          label: "Log off",   icon: "exit", confirm: true, danger: true },
  { id: "hibernate",       label: "Hibernate", icon: "moon", confirm: true },
  { id: "restart_autologin",  label: "Restart + login",  icon: "restart", confirm: true, danger: true, autologin: true },
  { id: "shutdown_autologin", label: "Shut down + login next start", icon: "power", confirm: true, danger: true, autologin: true },
];
const CLOSE_ALL = { id: "close_apps", label: "Close all apps", icon: "x", confirm: true, danger: true };
const CANCEL = MORE_ACTIONS[0];
const ACTION_LABEL = {
  ...Object.fromEntries([...ACTIONS, ...MORE_ACTIONS, CLOSE_ALL].map((a) => [a.id, a.label])),
  minimize_app: "Minimize", close_app: "Close",
};

// Icons (24x24 line paths)
const ICONS = {
  lock: ["M6 11h12v9H6z", "M8.5 11V8a3.5 3.5 0 0 1 7 0v3"],
  message: ["M4 5h16v11H10l-5 4v-4H4z", "M8 9h8M8 12h5"],
  moon: ["M19 14.5A8 8 0 0 1 9.5 5a8 8 0 1 0 9.5 9.5z"],
  restart: ["M19 12a7 7 0 1 1-2.2-5.1", "M19 3.5v4.2h-4.2"],
  power: ["M12 3.5v8", "M7 6.8a7.3 7.3 0 1 0 10 0"],
  x: ["M6 6l12 12M18 6L6 18"],
  min: ["M6 17h12"],
  exit: ["M13 4H5v16h8", "M10 12h10M16.5 8.5L20 12l-3.5 3.5"],
  down: ["M12 4v11M7.5 11l4.5 4.5 4.5-4.5", "M5 20h14"],
};

let sb = null;
let refreshTimer = null;
let refreshing = false;
let refreshLoop = 0;
let fastUntil = 0;        // refresh faster for a while after sending a command
let latest = null;        // { version, size } of the setup exe on this website

// ---------------------------------------------------------------------------
// Small DOM helpers (textContent only, never innerHTML with data)
// ---------------------------------------------------------------------------
function el(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return n;
}

const SVG = "http://www.w3.org/2000/svg";
function svg(tag, attrs, ...kids) {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...kids);
  return n;
}
function icon(name) {
  return svg("svg", { class: "ic", viewBox: "0 0 24 24", "aria-hidden": "true" }, ...ICONS[name].map((d) => svg("path", { d })));
}
// Change text only when it differs, so the page stays still between refreshes
function setText(node, text) { if (node.textContent !== text) node.textContent = text; }
// Play a leaving animation, then remove
function leave(node) {
  if (node.classList.contains("bye")) return;
  node.classList.add("bye");
  setTimeout(() => node.remove(), 360);
}

function show(viewId) {
  for (const id of ["view-login", "view-mfa", "view-enroll", "view-dash"]) {
    $(id).classList.toggle("hidden", id !== viewId);
  }
  $("gate").classList.toggle("hidden", viewId === "view-dash");
  $("topbar").classList.toggle("hidden", viewId === "view-login");
}

let toastTimer;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("on"), 3200);
}

function timeAgo(iso) {
  if (!iso) return "never";
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function fmtTime(iso) {
  return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------
function modal(title, bodyNodes, buttons) {
  return new Promise((resolve) => {
    const dlg = $("modal");
    const finish = (value) => { dlg.oncancel = null; dlg.close(); resolve(value); };
    $("modal-title").textContent = title;
    $("modal-body").replaceChildren(...[].concat(bodyNodes));
    $("modal-actions").replaceChildren(
      ...buttons.map((b) => el("button", { class: `btn ${b.class || ""}`, type: "button",
        onclick: () => finish(b.value) }, b.label)));
    dlg.oncancel = (e) => { e.preventDefault(); finish(false); };   // Esc = cancel
    dlg.showModal();
  });
}

function confirmBox(title, text, okLabel = "Confirm") {
  return modal(title, el("p", { class: "muted", text }), [
    { label: "Cancel", value: false, class: "ghost" },
    { label: okLabel, value: true, class: "primary" },
  ]);
}

function promptBox(title, label, { initial = "", max = 60, ok = "Save", long = false } = {}) {
  const input = el(long ? "textarea" : "input", { id: "prompt-input", maxlength: String(max) });
  input.value = initial;
  if (!long) input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); $("modal-actions").lastElementChild.click(); }
  });
  const done = modal(title, el("label", {}, label, input), [
    { label: "Cancel", value: false, class: "ghost" },
    { label: ok, value: true, class: "primary" },
  ]);
  input.focus();
  return done.then((yes) => (yes ? input.value.trim() : null));
}

// ---------------------------------------------------------------------------
// Auth + 2FA
// ---------------------------------------------------------------------------
async function route() {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) { stopRefresh(); show("view-login"); return; }
  $("user-email").textContent = session.user.email || "";

  const { data: aal, error } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
  if (error) { $("login-error").textContent = error.message; show("view-login"); return; }

  if (aal.currentLevel === "aal2") { show("view-dash"); startRefresh(); return; }
  if (aal.nextLevel === "aal2") { show("view-mfa"); $("mfa-code").focus(); return; }
  await startEnroll();
}

async function startEnroll() {
  show("view-enroll");
  $("enroll-error").textContent = "";
  // Remove half-finished enrollments from earlier attempts
  const { data: factors } = await sb.auth.mfa.listFactors();
  for (const f of factors?.all || []) {
    if (f.status !== "verified") await sb.auth.mfa.unenroll({ factorId: f.id });
  }
  const { data, error } = await sb.auth.mfa.enroll({ factorType: "totp", friendlyName: "Device Control" });
  if (error) { $("enroll-error").textContent = error.message; return; }
  $("enroll-qr").src = data.totp.qr_code;
  $("enroll-secret").textContent = data.totp.secret;
  $("form-enroll").dataset.factorId = data.id;
  $("enroll-code").focus();
}

$("form-login").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("login-error").textContent = "";
  const { error } = await sb.auth.signInWithPassword({
    email: $("login-email").value.trim(),
    password: $("login-password").value,
  });
  $("login-password").value = "";
  if (error) { $("login-error").textContent = error.message; return; }
  route();
});

$("form-mfa").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("mfa-error").textContent = "";
  const { data: factors } = await sb.auth.mfa.listFactors();
  const factor = factors?.totp?.[0];
  if (!factor) { route(); return; }
  const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: factor.id, code: $("mfa-code").value.trim() });
  $("mfa-code").value = "";
  if (error) { $("mfa-error").textContent = error.message; return; }
  route();
});

$("form-enroll").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("enroll-error").textContent = "";
  const factorId = e.target.dataset.factorId;
  const { error } = await sb.auth.mfa.challengeAndVerify({ factorId, code: $("enroll-code").value.trim() });
  $("enroll-code").value = "";
  if (error) { $("enroll-error").textContent = error.message; return; }
  toast("2FA is on");
  route();
});

$("btn-logout").addEventListener("click", async () => {
  stopRefresh();
  await sb.auth.signOut();
  route();
});

// ---------------------------------------------------------------------------
// Dashboard data
// ---------------------------------------------------------------------------
function startRefresh() {
  stopRefresh();
  if (!latest) loadLatest();
  const loop = ++refreshLoop;   // an older loop that is still waiting stops itself
  const tick = async () => {
    if (!document.hidden) await refresh();
    if (refreshTimer !== null && loop === refreshLoop) refreshTimer = setTimeout(tick, Date.now() < fastUntil ? 1500 : REFRESH_MS);
  };
  refreshTimer = 0;
  tick();
}
function stopRefresh() { clearTimeout(refreshTimer); refreshTimer = null; }
document.addEventListener("visibilitychange", () => { if (!document.hidden && refreshTimer !== null) refresh(); });

const COMMAND_COLS = "id,device_id,action,payload,status,result,created_at";
let commandCols = COMMAND_COLS;

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const commandsQuery = () => sb.from("commands").select(commandCols).order("id", { ascending: false }).limit(100);
    let [devRes, cmdRes, auditRes] = await Promise.all([
      sb.from("devices").select("id,name,hostname,os,last_seen,status,created_at").order("created_at"),
      commandsQuery(),
      sb.from("audit_log").select("id,device_id,event,detail,created_at").order("id", { ascending: false }).limit(40),
    ]);
    if (cmdRes.error && /payload/i.test(cmdRes.error.message)) {   // database update 1.5 not run yet
      commandCols = COMMAND_COLS.replace("payload,", "");
      cmdRes = await commandsQuery();
    }
    if (refreshTimer === null) return;   // logged out meanwhile
    const err = devRes.error || cmdRes.error || auditRes.error;
    if (err) {
      setText($("dash-error"), err.message);
      if (/JWT|expired/i.test(err.message)) route();
      return;
    }
    setText($("dash-error"), commandCols === COMMAND_COLS ? ""
      : "Database update needed: run supabase/update-1.5-apps-messages.sql in Supabase. Until then, Message and the app buttons won't work.");
    renderDevices(devRes.data, cmdRes.data);
    renderAudit(auditRes.data, devRes.data);
  } catch (e) {
    setText($("dash-error"), `Connection problem: ${e.message}`);
  } finally {
    refreshing = false;
  }
}

function isOnline(d) {
  return !!d.last_seen && (Date.now() - new Date(d.last_seen).getTime()) / 1000 < ONLINE_SECONDS;
}

// ---------------------------------------------------------------------------
// App download / updates
// ---------------------------------------------------------------------------
const IS_WINDOWS = /Windows/i.test(navigator.userAgent);

async function loadLatest() {
  try {
    const r = await fetch("version.json", { cache: "no-store" });
    if (r.ok) latest = await r.json();
  } catch { /* the download button still works without it */ }
  $("btn-download").replaceChildren(icon("down"), latest ? `Download app ${latest.version}` : "Download app");
}

function isOlder(a, b) {
  const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
  return false;
}

async function downloadApp(updating) {
  const steps = el("ol", {},
    !IS_WINDOWS && el("li", { text: "Open this website on the Windows PC or laptop itself, and press Download there." }),
    el("li", { text: "Open DeviceControlSetup.exe from Downloads. If Windows warns about it, choose More info, then Run anyway." }),
    el("li", { text: "Click Yes when Windows asks for permission." }),
    el("li", { text: updating ? "Press Enter to update, then Enter again to keep the registration."
      : "New PC: sign in with your website account. Already installed: press Enter to update." }),
    el("li", { text: "The PC shows up here within a minute." }));
  const go = await modal(updating ? "Update this device" : "Get the app", steps, [
    { label: "Cancel", value: false, class: "ghost" },
    { label: IS_WINDOWS ? "Download" : "Download anyway", value: true, class: "primary" },
  ]);
  if (!go) return;
  const a = el("a", { href: `DeviceControlSetup.exe?v=${latest?.version || Date.now()}`, download: "DeviceControlSetup.exe" });
  document.body.append(a);
  a.click();
  a.remove();
  toast("Downloading DeviceControlSetup.exe");
}

// ---------------------------------------------------------------------------
// Device panels: built once, then updated in place so animations run smoothly
// ---------------------------------------------------------------------------
const panels = new Map();   // device id -> panel

function rig() {
  const desk = el("div", { class: "desk" });
  const fx = el("div", { class: "fx" });
  const off = el("div", { class: "offmsg" });
  const scr = el("div", { class: "scr" }, off, desk, fx);
  const node = el("div", { class: "rig", "aria-hidden": "true" },
    el("div", { class: "bezel" }, scr), el("div", { class: "stand" }), el("div", { class: "foot" }));
  return { node, desk, fx, off, scr };
}

function gauge(label) {
  const arc = "M24.6 95.4A50 50 0 1 1 95.4 95.4";
  const val = svg("path", { class: "val", d: arc, fill: "none", "stroke-width": 7, "stroke-linecap": "round", pathLength: 100, "stroke-dasharray": "0 200" });
  const needle = svg("g", { class: "needle" },
    svg("path", { d: "M60 24L62.4 60h-4.8z", fill: "#ff5a14" }), svg("circle", { cx: 60, cy: 60, r: 5, fill: "#ff5a14" }));
  const num = el("span", { text: "–" });
  const sub = el("span");
  const node = el("div", { class: "gauge" },
    el("div", { class: "dial" },
      svg("svg", { viewBox: "0 0 120 112", "aria-hidden": "true" },
        svg("path", { class: "trk", d: arc, fill: "none", "stroke-width": 7, "stroke-linecap": "round" }), val, needle),
      el("div", { class: "num" }, num, el("small", { text: "%" }))),
    el("p", {}, el("b", { text: label }), " ", sub));
  let shown = 0, raf = 0;
  return {
    node,
    set(pct, extra = "", lowIsBad = false) {
      setText(sub, extra);
      if (pct == null) { setText(num, "–"); return; }
      const p = Math.min(100, Math.max(0, pct));
      const level = lowIsBad ? (p <= 10 ? "crit" : p <= 25 ? "warn" : "") : p >= 90 ? "crit" : p >= 75 ? "warn" : "";
      node.className = `gauge ${level}`;
      val.setAttribute("stroke-dasharray", `${p} 200`);
      needle.style.transform = `rotate(${-135 + p * 2.7}deg)`;
      cancelAnimationFrame(raf);
      const from = shown, t0 = performance.now();
      const run = (t) => {
        const k = Math.min(1, Math.max(0, (t - t0) / 900));
        shown = from + (p - from) * (1 - (1 - k) ** 3);
        setText(num, String(Math.round(shown)));
        if (k < 1) raf = requestAnimationFrame(run);
      };
      setText(num, String(Math.round(p)));   // correct even if animation frames are paused
      if (Math.round(from) !== Math.round(p) && !document.hidden) raf = requestAnimationFrame(run);
      else shown = p;
    },
  };
}

function createPanel(first) {
  let d = first, s = {}, on = false;
  const name = el("div", { class: "device-name" });
  const sub = el("p", { class: "muted small" });
  const pillText = el("span");
  const strips = el("div");
  const screen = rig();
  const clockUser = el("span"), clockTime = el("span");
  screen.desk.append(el("div", { class: "clock" }, clockUser, clockTime));
  const g = { cpu: gauge("CPU"), ram: gauge("Memory"), disk: gauge("Disk"), bat: gauge("Battery") };
  const meta = el("div", { class: "meta" });
  const appsTitle = el("h3");
  const apps = el("ul", { class: "apps" });
  const history = el("ul", { class: "history" });
  const lastSeen = el("span", { class: "muted small" });
  const buttons = [];

  const play = (iconName) => {
    screen.fx.replaceChildren(icon(iconName));
    screen.fx.classList.remove("go");
    void screen.fx.offsetWidth;
    screen.fx.classList.add("go");
  };
  const send = async (a, payload) => {
    if (await sendCommand(d, a, payload)) {
      if (a.icon) play(a.icon);
      if (/^(shutdown|restart)/.test(a.id)) showCountdown(a);
    }
  };
  const key = (a) => {
    const b = el("button", { class: `key ${a.power ? "power" : ""}`, type: "button", onclick: () => send(a) }, icon(a.icon), a.label);
    buttons.push({ b, a });
    return b;
  };
  const closeAll = el("button", { class: "btn danger", type: "button", onclick: () => send(CLOSE_ALL) }, icon("x"), "Close all apps");
  buttons.push({ b: closeAll, a: CLOSE_ALL });

  let countdown = null;
  function showCountdown(a) {
    clearInterval(countdown?.timer);
    countdown?.node.remove();
    let left = 15;
    const text = el("span");
    const verb = a.id.startsWith("restart") ? "Restarting" : "Shutting down";
    const node = el("div", { class: "strip" }, text,
      el("button", { class: "btn", type: "button", onclick: () => { stop(); send(CANCEL); } }, "Cancel"));
    const stop = () => { clearInterval(countdown.timer); node.remove(); };
    const tick = () => { setText(text, `${verb} soon. You can still cancel (${left}s)`); if (left-- <= 0) stop(); };
    countdown = { node, timer: setInterval(tick, 1000) };
    strips.append(node);
    tick();
  }

  const node = el("article", { class: "device" },
    el("div", { class: "device-head" }, el("div", {}, name, sub), el("span", { class: "pill" }, el("i"), pillText)),
    strips,
    el("div", { class: "cockpit" }, screen.node, el("div", { class: "gauges" }, g.cpu.node, g.ram.node, g.disk.node, g.bat.node)),
    el("div", { class: "keys" }, ACTIONS.map(key)),
    el("details", { class: "more" }, el("summary", { text: "More controls" }), el("div", { class: "keys" }, MORE_ACTIONS.map(key))),
    el("div", { class: "lower" },
      el("section", {}, el("div", { class: "sec-head" }, appsTitle, closeAll), apps),
      el("section", {}, el("div", { class: "sec-head" }, el("h3", { text: "Recent commands" })), history)),
    el("div", { class: "device-foot" }, el("div", {}, lastSeen, meta),
      el("div", {},
        el("button", { class: "btn link", type: "button", onclick: () => renameDevice(d) }, "Rename"),
        el("button", { class: "btn link", type: "button", onclick: () => revokeAccess(d) }, "Block access"),
        el("button", { class: "btn link", type: "button", onclick: () => deleteDevice(d) }, "Remove"))));

  let updateStrip = null, historySig = "", metaSig = "";
  const SPOTS = [[6, 9], [48, 16], [20, 36], [52, 42]];

  function updateApps(list) {
    // rows
    const rows = new Map([...apps.children].filter((n) => n.dataset.app && !n.classList.contains("bye")).map((n) => [n.dataset.app, n]));
    apps.querySelector(".note")?.remove();
    for (const a of list || []) {
      let row = rows.get(a.name);
      if (!row) {
        row = el("li", { "data-app": a.name },
          el("span", { class: "tile", "aria-hidden": "true", text: a.name.slice(0, 1).toUpperCase() }), el("span", { class: "nm" }),
          el("button", { class: "btn link", type: "button", title: `Minimize ${a.name}`, "aria-label": `Minimize ${a.name}`,
            onclick: () => send({ id: "minimize_app", label: `Minimize ${a.name}` }, { app: a.name }) }, icon("min")),
          el("button", { class: "btn link", type: "button", title: `Close ${a.name}`, "aria-label": `Close ${a.name}`,
            onclick: () => send({ id: "close_app", label: `Close ${a.name}`, confirm: true }, { app: a.name }) }, icon("x")));
        apps.append(row);
      }
      setText(row.children[1], a.windows > 1 ? `${a.name} (${a.windows})` : a.name);
      row.children[1].title = `${a.name}, ${a.windows} open window${a.windows > 1 ? "s" : ""}`;
      rows.delete(a.name);
    }
    rows.forEach(leave);
    if (!list?.length) {
      apps.append(el("li", { class: "note", text: !on ? "Open apps appear here when the device is online."
        : list ? "No apps are open." : "The app list isn't available. Update the app on this device, or sign in to Windows on it." }));
    }
    setText(appsTitle, list?.length ? `${list.length} open ${list.length === 1 ? "app" : "apps"}` : "Open apps");
    // little windows on the drawn screen
    const wins = new Map([...screen.desk.querySelectorAll(".win:not(.bye)")].map((n) => [n.dataset.app, n]));
    (list || []).slice(0, 4).forEach((a, i) => {
      let w = wins.get(a.name);
      if (!w) { w = el("div", { class: "win", "data-app": a.name }, el("b", { text: a.name })); screen.desk.append(w); }
      w.style.left = `${SPOTS[i][0]}%`;
      w.style.top = `${SPOTS[i][1]}%`;
      wins.delete(a.name);
    });
    wins.forEach(leave);
  }

  return {
    node,
    update(device, commands) {
      d = device; s = d.status || {}; on = isOnline(d);
      node.classList.toggle("online", on);
      screen.node.classList.toggle("lap", !!s.battery);
      setText(name, d.name);
      setText(sub, d.hostname ? `${d.hostname} · ${(d.os || "").replace(/ \(.*/, "")}` : "App not connected yet");
      setText(pillText, on ? "Online" : "Offline");
      setText(screen.off, d.last_seen ? `Offline, last seen ${timeAgo(d.last_seen)}` : "Waiting for first connection");
      setText(clockUser, s.users?.length ? s.users.join(", ") : "No one signed in");
      setText(clockTime, new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
      g.cpu.set(s.cpu_percent);
      g.ram.set(s.ram_percent, s.ram_total_gb ? `of ${s.ram_total_gb} GB` : "");
      g.disk.set(s.disk_percent, s.disk_free_gb != null ? `${s.disk_free_gb} GB free` : "");
      g.bat.node.classList.toggle("hidden", !s.battery);
      if (s.battery) {
        g.bat.set(s.battery.percent, s.battery.plugged ? "charging" : "on battery", true);
      }
      updateApps(on ? s.apps : null);

      const busy = new Set(commands.filter((c) => c.status === "pending" || c.status === "running").map((c) => c.action));
      for (const { b, a } of buttons) {
        const needsLogin = a.autologin && s.autologin !== "ready";
        b.disabled = !on || needsLogin || (a === CLOSE_ALL && Array.isArray(s.apps) && !s.apps.length);
        b.title = !on ? "Device is offline" : needsLogin ? "Set up auto-login on this PC first (setup app, option 2)" : "";
        b.classList.toggle("busy", on && busy.has(a.id));
      }

      const outdated = latest && s.agent_version && isOlder(s.agent_version, latest.version);
      if (outdated && !updateStrip) {
        updateStrip = el("div", { class: "strip" }, el("span"),
          el("button", { class: "btn primary", type: "button", onclick: () => downloadApp(true) }, icon("down"), "Update"));
        strips.prepend(updateStrip);
      } else if (!outdated && updateStrip) { updateStrip.remove(); updateStrip = null; }
      if (updateStrip) setText(updateStrip.firstChild, `Update available: ${s.agent_version} to ${latest.version}`);

      const facts = [
        s.uptime_hours != null && `On for ${s.uptime_hours} h`,
        s.agent_version && `App ${s.agent_version}`,
        s.autologin && (s.autologin_armed ? "Auto-login armed for next start" : s.autologin === "ready" ? "Auto-login ready" : "Auto-login not set up"),
      ].filter(Boolean);
      if (metaSig !== (metaSig = facts.join("|"))) meta.replaceChildren(...facts.map((f) => el("span", { text: f })));
      setText(lastSeen, `Last seen ${timeAgo(d.last_seen)}`);

      const recent = commands.slice(0, 6);
      const sig = recent.map((c) => `${c.id}${c.status}${timeAgo(c.created_at)}`).join();
      if (sig !== historySig || !history.children.length) {
        historySig = sig;
        history.replaceChildren(...(recent.length ? recent.map((c) => el("li", {},
          el("span", { text: `${ACTION_LABEL[c.action] || c.action}${c.payload?.app ? ` ${c.payload.app}` : ""} · ${timeAgo(c.created_at)}` }),
          el("span", { class: `st ${c.status}`, title: c.result || "", text: c.status }))) : [el("li", { text: "Nothing sent yet" })]));
      }
    },
  };
}

function renderDevices(devices, commands) {
  const online = devices.filter(isOnline).length;
  setText($("dash-summary"), !devices.length ? "Add your first device"
    : online === devices.length ? (online === 1 ? "Your device is online" : `All ${online} devices online`)
    : `${online} of ${devices.length} online`);
  setText($("dash-sub"), !devices.length ? "Install the app on a PC or laptop and it appears here."
    : devices.map((d) => d.name).join(", "));

  const box = $("devices");
  box.querySelector(".empty")?.remove();
  if (!devices.length) {
    box.append(el("div", { class: "empty" }, el("p", { class: "muted", text: "No devices yet." }),
      el("button", { class: "btn primary", type: "button", onclick: () => downloadApp(false) }, icon("down"), "Download app")));
  }

  const ids = new Set(devices.map((d) => d.id));
  for (const [id, p] of panels) if (!ids.has(id)) { p.node.remove(); panels.delete(id); }

  const byDevice = {};
  for (const c of commands) (byDevice[c.device_id] ||= []).push(c);
  devices.forEach((d, i) => {
    let p = panels.get(d.id);
    if (!p) {
      p = createPanel(d);
      p.node.style.animationDelay = `${i * 90}ms`;
      panels.set(d.id, p);
      box.append(p.node);
      void p.node.offsetWidth;   // start from zero so the gauges sweep up
    }
    p.update(d, byDevice[d.id] || []);
  });
}

const EVENT_TEXT = {
  command_sent: (x) => `Sent "${ACTION_LABEL[x.action] || x.action}${x.app ? ` ${x.app}` : ""}"`,
  command_done: (x) => `"${ACTION_LABEL[x.action] || x.action}" done${x.result && x.result !== "executing" ? `: ${x.result}` : ""}`,
  command_failed: (x) => `"${ACTION_LABEL[x.action] || x.action}" failed: ${x.result || ""}`,
  device_online: (x) => `Came online (${x.reason || "back"}${x.offline_minutes ? `, offline ${x.offline_minutes} min` : ""})`,
  device_started: (x) => `Started up${x.boot_time ? ` (powered on ${fmtTime(x.boot_time)})` : ""}${x.user ? ` · ${x.user} logged in` : ""}`,
  device_registered: () => "Device added",
  token_rotated: () => "Access token replaced",
};

const EVENT_KIND = { device_online: "up", device_started: "up", command_done: "", command_failed: "bad", command_sent: "cmd" };
let auditSig = "", auditTop = null;

function renderAudit(rows, devices) {
  const names = Object.fromEntries(devices.map((d) => [d.id, d.name]));
  const sig = JSON.stringify([rows.map((r) => r.id), names]);
  if (sig === auditSig) return;
  auditSig = sig;
  if (!rows.length) { $("audit").replaceChildren(el("li", {}, el("i"), el("span", { class: "muted", text: "No activity yet" }))); return; }
  $("audit").replaceChildren(...rows.map((r) => el("li", { class: `${EVENT_KIND[r.event] || ""} ${auditTop !== null && r.id > auditTop ? "new" : ""}` },
    el("i"),
    el("time", { text: fmtTime(r.created_at) }),
    el("span", { text: `${names[r.device_id] || "Removed device"}: ${(EVENT_TEXT[r.event] || (() => r.event))(r.detail || {})}` }))));
  auditTop = rows[0].id;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
async function sendCommand(device, action, payload = null) {
  if (action.prompt) {
    const text = await promptBox(`Message ${device.name}`, "This pops up on the PC's screen", { max: 500, ok: "Send", long: true });
    if (!text) return false;
    payload = { text };
    if (new TextEncoder().encode(JSON.stringify(payload)).length > 950) { toast("That message is too long. Please shorten it."); return false; }
  }
  if (action.confirm) {
    const ok = await confirmBox(action.id.startsWith("close_") ? `${action.label} on ${device.name}?` : `${action.label}: ${device.name}?`,
      action.id === "close_app"
        ? `${payload?.app} will be asked to close. If it's still open after 10 seconds (for example, waiting on "Save changes?"), it is force-closed and unsaved work in it is lost.`
      : action.id === "close_apps"
        ? `Every open app on this PC will be asked to close. After 10 seconds, any that are still open (for example, waiting on "Save changes?") are force-closed and unsaved work in them is lost.`
      : action.id === "restart_autologin"
        ? `The PC will restart in 10 seconds and then log into Windows by itself (one time only). Unsaved work may be lost. "Cancel shutdown" stops it.`
      : action.id === "shutdown_autologin"
        ? `The PC will shut down in 10 seconds. The NEXT time it is turned on, it will log into Windows by itself (one time only). "Cancel shutdown" stops it.`
      : action.id === "shutdown" || action.id === "restart"
        ? `The PC will ${action.label.toLowerCase()} in 10 seconds. Unsaved work on it may be lost. You can still press "Cancel shutdown" during those 10 seconds.`
        : `This will ${action.label.toLowerCase()} the device now.`,
      action.label);
    if (!ok) return false;
  }
  const row = { device_id: device.id, action: action.id };
  if (payload) row.payload = payload;
  const { error } = await sb.from("commands").insert(row);
  if (error) { toast(`Failed: ${error.message}`); return false; }
  toast(`${action.label} sent to ${device.name}`);
  fastUntil = Date.now() + 20000;
  startRefresh();
  return true;
}

$("btn-add").addEventListener("click", () => downloadApp(false));
$("btn-download").addEventListener("click", () => downloadApp(false));

async function renameDevice(d) {
  const name = await promptBox("Rename device", "New name", { initial: d.name });
  if (!name || name === d.name) return;
  const { error } = await sb.from("devices").update({ name }).eq("id", d.id);
  if (error) toast(`Failed: ${error.message}`); else refresh();
}

async function revokeAccess(d) {
  const ok = await confirmBox(`Block ${d.name}?`,
    "Use this if the device is lost or stolen. Its app is cut off immediately, so you can't control it from here anymore either. To connect it again, run the setup app on it and answer N when it asks to keep the registration.",
    "Block access");
  if (!ok) return;
  const { error } = await sb.rpc("rotate_device_token", { p_device: d.id });   // the new token is never shown, so nothing can use it
  toast(error ? `Failed: ${error.message}` : `${d.name} is blocked`);
  refresh();
}

async function deleteDevice(d) {
  const ok = await confirmBox(`Remove ${d.name}?`,
    "Its app can't connect anymore, and its command history is deleted. To remove the app from the PC too, run the setup app there and choose Uninstall.",
    "Remove");
  if (!ok) return;
  const { error } = await sb.from("devices").delete().eq("id", d.id);
  if (error) toast(`Failed: ${error.message}`); else { toast("Removed"); refresh(); }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
{
  const art = rig();
  art.node.classList.add("awake");
  const lock = icon("lock");
  lock.lastElementChild.setAttribute("class", "shackle");
  art.scr.append(el("div", { class: "keyhole" }, lock));
  $("gate-art").append(art.node);
}
if (!SUPABASE_URL || SUPABASE_URL.includes("PASTE") || !SUPABASE_ANON_KEY || SUPABASE_ANON_KEY.includes("PASTE")) {
  show("view-login");
  $("form-login").classList.add("hidden");
  $("login-error").textContent = "Setup needed: put your Supabase URL and anon key in web/config.js.";
} else {
  sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  sb.auth.onAuthStateChange((event) => { if (event === "SIGNED_OUT") route(); });
  route();
}

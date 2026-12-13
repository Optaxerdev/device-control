import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

const { SUPABASE_URL, SUPABASE_ANON_KEY } = window.DC_CONFIG || {};
const $ = (id) => document.getElementById(id);

const ONLINE_SECONDS = 20;   // agent polls every 2s, so 20s of silence = offline
const REFRESH_MS = 4000;

const ACTIONS = [
  { id: "lock",            label: "Lock" },
  { id: "close_apps",      label: "Close all apps", confirm: true, danger: true },
  { id: "message",         label: "Send message", prompt: true },
  { id: "sleep",           label: "Sleep",     confirm: true },
  { id: "restart",         label: "Restart",   confirm: true, danger: true },
  { id: "shutdown",        label: "Shut down", confirm: true, danger: true },
  { id: "logoff",          label: "Log off",   confirm: true },
  { id: "hibernate",       label: "Hibernate", confirm: true },
  { id: "cancel_shutdown", label: "Cancel shutdown" },
  { id: "restart_autologin",  label: "Restart + login",  confirm: true, danger: true, autologin: true },
  { id: "shutdown_autologin", label: "Shut down + login next start", confirm: true, danger: true, autologin: true },
];
const ACTION_LABEL = {
  ...Object.fromEntries(ACTIONS.map((a) => [a.id, a.label])),
  minimize_app: "Minimize", close_app: "Close app",
};

let sb = null;
let refreshTimer = null;
let devicesCache = [];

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

function show(viewId) {
  for (const id of ["view-login", "view-mfa", "view-enroll", "view-dash"]) {
    $(id).classList.toggle("hidden", id !== viewId);
  }
  $("topbar").classList.toggle("hidden", viewId === "view-login");
}

let toastTimer;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 3000);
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
    $("modal-title").textContent = title;
    $("modal-body").replaceChildren(...[].concat(bodyNodes));
    const close = (val) => { $("modal").classList.add("hidden"); resolve(val); };
    $("modal-actions").replaceChildren(
      ...buttons.map((b) => el("button", { class: `btn ${b.class || ""}`, onclick: () => close(b.value) }, b.label))
    );
    $("modal").classList.remove("hidden");
  });
}

function confirmBox(title, text, okLabel = "Confirm", danger = false) {
  return modal(title, el("p", { text }), [
    { label: "Cancel", value: false, class: "ghost" },
    { label: okLabel, value: true, class: danger ? "danger" : "primary" },
  ]);
}

function promptBox(title, label, initial = "", maxLength = 60) {
  const input = el("input", { type: "text", maxlength: String(maxLength), value: initial });
  setTimeout(() => input.focus(), 50);
  return modal(title, el("label", {}, label, input), [
    { label: "Cancel", value: false, class: "ghost" },
    { label: "Save", value: true, class: "primary" },
  ]).then((ok) => (ok ? input.value.trim() : null));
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
  refresh();
  refreshTimer = setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
}
function stopRefresh() { clearInterval(refreshTimer); refreshTimer = null; }

async function refresh() {
  const [devRes, cmdRes, auditRes] = await Promise.all([
    sb.from("devices").select("id,name,hostname,os,last_seen,status,created_at").order("created_at"),
    sb.from("commands").select("id,device_id,action,payload,status,result,created_at").order("id", { ascending: false }).limit(100),
    sb.from("audit_log").select("id,device_id,event,detail,created_at").order("id", { ascending: false }).limit(40),
  ]);
  const err = devRes.error || cmdRes.error || auditRes.error;
  if (err) {
    $("dash-error").textContent = err.message;
    if (/JWT|expired/i.test(err.message)) route();
    return;
  }
  $("dash-error").textContent = "";
  devicesCache = devRes.data;
  renderDevices(devRes.data, cmdRes.data);
  renderAudit(auditRes.data, devRes.data);
}

function isOnline(d) {
  return d.last_seen && (Date.now() - new Date(d.last_seen).getTime()) / 1000 < ONLINE_SECONDS;
}

function statBar(label, pct, extra = "") {
  const cls = pct >= 90 ? "crit" : pct >= 75 ? "warn" : "";
  const fill = el("span", { class: cls });
  fill.style.width = `${Math.min(100, Math.max(0, pct ?? 0))}%`;
  return el("div", {},
    el("div", { class: "stat-label" }, el("span", { text: label }), el("span", { text: pct == null ? "–" : `${pct}%${extra}` })),
    el("div", { class: "bar" }, fill));
}

function renderDevices(devices, commands) {
  const online = devices.filter(isOnline).length;
  $("dash-summary").textContent = devices.length
    ? `${online} of ${devices.length} online`
    : "No devices yet";

  if (!devices.length) {
    $("devices").replaceChildren(el("div", { class: "card empty" },
      el("p", { text: "Add your first device, then install the agent on that PC." })));
    return;
  }

  const byDevice = {};
  for (const c of commands) (byDevice[c.device_id] ||= []).push(c);

  $("devices").replaceChildren(...devices.map((d) => {
    const on = isOnline(d);
    const s = d.status || {};
    const hist = (byDevice[d.id] || []).slice(0, 4);
    const battery = s.battery
      ? statBar("Battery", s.battery.percent, s.battery.plugged ? " ⚡" : "")
      : null;
    return el("div", { class: "card device" },
      el("div", { class: "device-head" },
        el("div", {},
          el("div", { class: "device-name", text: d.name }),
          el("div", { class: "device-sub", text: d.hostname ? `${d.hostname} · ${d.os || ""}` : "Agent not connected yet" })),
        el("span", { class: `pill ${on ? "online" : ""}`, text: on ? "Online" : `Offline · ${timeAgo(d.last_seen)}` })),
      el("div", { class: "stats" },
        statBar("CPU", s.cpu_percent),
        statBar("RAM", s.ram_percent, s.ram_total_gb ? ` of ${s.ram_total_gb} GB` : ""),
        statBar("Disk", s.disk_percent, s.disk_free_gb != null ? ` · ${s.disk_free_gb} GB free` : ""),
        battery),
      el("div", { class: "meta" },
        s.uptime_hours != null && el("span", { text: `Up ${s.uptime_hours}h` }),
        s.users && el("span", { text: s.users.length ? `User: ${s.users.join(", ")}` : "No one logged in" }),
        s.agent_version && el("span", { text: `Agent ${s.agent_version}` }),
        s.autologin && el("span", { text: s.autologin_armed ? "Auto-login: armed for next start"
          : s.autologin === "ready" ? "Auto-login: ready" : "Auto-login: not set up" })),
      on && Array.isArray(s.apps) ? el("div", {},
        el("div", { class: "stat-label", text: s.apps.length ? `Open apps (${s.apps.length})` : "Open apps: none" }),
        s.apps.length ? el("ul", { class: "history" }, s.apps.map((a) => el("li", {},
          el("span", { text: a.windows > 1 ? `${a.name} (${a.windows} windows)` : a.name }),
          el("span", {},
            el("button", { class: "btn link", title: `Minimize ${a.name}`,
              onclick: () => sendCommand(d, { id: "minimize_app", label: `Minimize ${a.name}` }, { app: a.name }) }, "Minimize"),
            el("button", { class: "btn link", title: `Close ${a.name}`,
              onclick: () => sendCommand(d, { id: "close_app", label: `Close ${a.name}`, confirm: true, danger: true }, { app: a.name }) }, "Close"))))) : null) : null,
      el("div", { class: "actions" },
        ACTIONS.map((a) => el("button", {
          class: `btn ${a.danger ? "danger" : ""}`,
          disabled: !on || (a.autologin && s.autologin !== "ready"),
          title: !on ? "Device is offline"
            : a.autologin && s.autologin !== "ready" ? "Set up auto-login on this PC first (see README)" : "",
          onclick: () => sendCommand(d, a),
        }, a.label))),
      hist.length ? el("ul", { class: "history" }, hist.map((c) => el("li", {},
        el("span", { text: `${ACTION_LABEL[c.action] || c.action}${c.payload?.app ? ` ${c.payload.app}` : ""} · ${timeAgo(c.created_at)}` }),
        el("span", { class: `st ${c.status}`, title: c.result || "", text: c.status })))) : null,
      el("div", { class: "device-foot" },
        el("span", { class: "muted small", text: `Last seen ${timeAgo(d.last_seen)}` }),
        el("div", {},
          el("button", { class: "btn link", onclick: () => renameDevice(d) }, "Rename"),
          el("button", { class: "btn link", onclick: () => rotateToken(d) }, "New token"),
          el("button", { class: "btn link", onclick: () => deleteDevice(d) }, "Remove"))));
  }));
}

const EVENT_TEXT = {
  command_sent: (x) => `Sent "${ACTION_LABEL[x.action] || x.action}${x.app ? ` ${x.app}` : ""}"`,
  command_done: (x) => `"${ACTION_LABEL[x.action] || x.action}" done${x.result && x.result !== "executing" ? `: ${x.result}` : ""}`,
  command_failed: (x) => `"${ACTION_LABEL[x.action] || x.action}" failed: ${x.result || ""}`,
  device_online: (x) => `🟢 Came online (${x.reason || "back"}${x.offline_minutes ? `, offline ${x.offline_minutes} min` : ""})`,
  device_started: (x) => `🟢 Came online: started up${x.boot_time ? ` (powered on ${fmtTime(x.boot_time)})` : ""}${x.user ? ` · ${x.user} logged in` : ""}`,
  device_registered: () => "Device added",
  token_rotated: () => "Device token replaced",
};

function renderAudit(rows, devices) {
  const names = Object.fromEntries(devices.map((d) => [d.id, d.name]));
  if (!rows.length) { $("audit").replaceChildren(el("li", { class: "muted", text: "No activity yet" })); return; }
  $("audit").replaceChildren(...rows.map((r) => el("li", {},
    el("time", { text: fmtTime(r.created_at) }),
    el("span", { text: `${names[r.device_id] || "Removed device"} — ${(EVENT_TEXT[r.event] || (() => r.event))(r.detail || {})}` }))));
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
async function sendCommand(device, action, payload = null) {
  if (action.prompt) {
    const text = await promptBox(`Message to "${device.name}"`, "This text pops up on the PC's screen", "", 500);
    if (!text) return;
    payload = { text };
  }
  if (action.confirm) {
    const ok = await confirmBox(`${action.label} "${device.name}"?`,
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
      action.label, action.danger);
    if (!ok) return;
  }
  const row = { device_id: device.id, action: action.id };
  if (payload) row.payload = payload;
  const { error } = await sb.from("commands").insert(row);
  if (error) { toast(`Failed: ${error.message}`); return; }
  toast(`"${action.label}" sent to ${device.name}`);
  refresh();
}

function credentialsView(deviceId, token) {
  const cmd = `powershell -ExecutionPolicy Bypass -File .\\install-agent.ps1 -SupabaseUrl "${SUPABASE_URL}" -AnonKey "${SUPABASE_ANON_KEY}" -DeviceId "${deviceId}" -DeviceToken "${token}"`;
  const copyBtn = (text) => el("button", { class: "btn link", onclick: async () => {
    await navigator.clipboard.writeText(text); toast("Copied");
  } }, "Copy");
  return [
    el("div", { class: "warn-box", text: "Save the token now: it is shown only once. Anyone with it can control this device's agent, so keep it private." }),
    el("p", { class: "small muted" }, "Device ID ", copyBtn(deviceId)),
    el("div", { class: "secret-box", text: deviceId }),
    el("p", { class: "small muted" }, "Device token ", copyBtn(token)),
    el("div", { class: "secret-box", text: token }),
    el("p", { class: "small muted" }, "Install command (run in an Admin PowerShell, inside the agent folder) ", copyBtn(cmd)),
    el("div", { class: "secret-box", text: cmd }),
  ];
}

$("btn-add").addEventListener("click", async () => {
  const name = await promptBox("Add device", "Name (e.g. Gaming PC, Work Laptop)");
  if (!name) return;
  const { data, error } = await sb.rpc("register_device", { p_name: name });
  if (error) { toast(`Failed: ${error.message}`); return; }
  const row = data[0];
  await modal(`"${name}" added`, credentialsView(row.device_id, row.token), [{ label: "I saved it", value: true, class: "primary" }]);
  refresh();
});

async function renameDevice(d) {
  const name = await promptBox("Rename device", "New name", d.name);
  if (!name || name === d.name) return;
  const { error } = await sb.from("devices").update({ name }).eq("id", d.id);
  if (error) toast(`Failed: ${error.message}`); else refresh();
}

async function rotateToken(d) {
  const ok = await confirmBox(`New token for "${d.name}"?`,
    "The old token stops working immediately (use this if a device is lost or stolen). You will need to re-run the installer on the device with the new token.",
    "Replace token", true);
  if (!ok) return;
  const { data, error } = await sb.rpc("rotate_device_token", { p_device: d.id });
  if (error) { toast(`Failed: ${error.message}`); return; }
  await modal(`New token for "${d.name}"`, credentialsView(d.id, data), [{ label: "I saved it", value: true, class: "primary" }]);
  refresh();
}

async function deleteDevice(d) {
  const ok = await confirmBox(`Remove "${d.name}"?`,
    "Its agent will stop being able to connect. Its command history is deleted. Run uninstall-agent.ps1 on that PC to remove the agent itself.",
    "Remove", true);
  if (!ok) return;
  const { error } = await sb.from("devices").delete().eq("id", d.id);
  if (error) toast(`Failed: ${error.message}`); else { toast("Removed"); refresh(); }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
if (!SUPABASE_URL || SUPABASE_URL.includes("PASTE") || !SUPABASE_ANON_KEY || SUPABASE_ANON_KEY.includes("PASTE")) {
  show("view-login");
  $("form-login").classList.add("hidden");
  $("login-error").textContent = "Setup needed: put your Supabase URL and anon key in web/config.js.";
} else {
  sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  sb.auth.onAuthStateChange((event) => { if (event === "SIGNED_OUT") route(); });
  route();
}

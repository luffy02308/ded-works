/**
 * app.js — DED-Monitor frontend logic
 * Handles: login/logout, navigation, real-time state polling,
 * WebSocket updates, sensor tile rendering, doctor dashboard.
 *
 * Place this file in the SAME folder as ded_monitor.html.
 */

"use strict";

// ═══════════════════════════════════════════════════════════
//  CONFIG
// ═══════════════════════════════════════════════════════════
const BACKEND_HOST = "192.168.100.4";
const BACKEND_PORT = "8000";
const API_BASE = `http://${BACKEND_HOST}:${BACKEND_PORT}`;
const WS_URL = `ws://${BACKEND_HOST}:${BACKEND_PORT}/ws`;

console.log("[APP] API_BASE configured:", API_BASE);
console.log("[APP] WS_URL configured:", WS_URL);

const POLL_INTERVAL_MS = 2000;   // how often to call /api/state
const HISTORY_LIMIT    = 7;

// ═══════════════════════════════════════════════════════════
//  STATE
// ═══════════════════════════════════════════════════════════
let currentRole   = null;   // "patient" | "doctor"
let currentUser   = {};
let _wsSocket     = null;
let _pollTimer    = null;
let _clockTimer   = null;
let _histChart    = null;
let _docChart     = null;
let _patients     = JSON.parse(localStorage.getItem("ded_patients") || "[]");
let _lastSnap     = null;

// ═══════════════════════════════════════════════════════════
//  SCREEN NAVIGATION
// ═══════════════════════════════════════════════════════════
function showScreen(id) {
  document.querySelectorAll(".screen").forEach(s => {
    s.classList.remove("active");
    s.style.display = "none";
    s.style.opacity = "0";
  });
  const el = document.getElementById(id);
  if (!el) return;
  el.style.display = "flex";
  requestAnimationFrame(() => {
    el.classList.add("active");
    el.style.opacity = "1";
  });
}

function goToSplash() { showScreen("splash"); }

function selectRole(role) {
  currentRole = role;
  const title = document.getElementById("loginTitle");
  const sub   = document.getElementById("loginSubtitle");
  const idLbl = document.getElementById("loginIdLabel");
  const spGrp = document.getElementById("loginSpecialtyGroup");
  if (role === "patient") {
    title.textContent = "Connexion Patient";
    sub.textContent   = "Accédez à votre tableau de bord de santé oculaire";
    idLbl.textContent = "Code Patient / Email";
    spGrp.style.display = "none";
  } else {
    title.textContent = "Connexion Médecin";
    sub.textContent   = "Accédez à la plateforme clinique DED";
    idLbl.textContent = "Email professionnel";
    spGrp.style.display = "";
  }
  showScreen("login-screen");
}

// ═══════════════════════════════════════════════════════════
//  LOGIN / LOGOUT
// ═══════════════════════════════════════════════════════════
function doLogin() {
  const name = (document.getElementById("loginName")?.value || "").trim();
  const id   = (document.getElementById("loginId")?.value   || "").trim();
  const err  = document.getElementById("loginError");

  if (!name || !id) {
    err.style.display = "block";
    err.textContent   = "Veuillez remplir tous les champs.";
    return;
  }
  err.style.display = "none";

  currentUser = { name, id, role: currentRole };
  _saveUser();

  if (currentRole === "patient") {
    _initPatientApp();
    showScreen("patient-app");
  } else {
    _initDoctorApp();
    showScreen("doctor-app");
  }
}

function doLogout() {
  _stopPolling();
  _closeWS();
  clearInterval(_clockTimer);
  currentUser = {};
  currentRole = null;
  showScreen("splash");
}

function _saveUser() {
  try { localStorage.setItem("ded_user", JSON.stringify(currentUser)); } catch (_) {}
}

// ═══════════════════════════════════════════════════════════
//  PATIENT APP INIT
// ═══════════════════════════════════════════════════════════
function _initPatientApp() {
  // Fill name elements
  const n = currentUser.name || "—";
  const initials = n.split(" ").map(w => w[0]).join("").toUpperCase().slice(0, 2) || "AT";
  _setText("patientGreetName", n);
  _setText("patientName", n);
  _setText("patientAvatar", initials);
  _setText("pSideAvatar", initials);
  _setText("pProfileName", n);
  _setText("pProfileAvatar", initials);

  // Clock
  _startClock("pTime");

  // Charts
  _initHistChart();

  // Start live data
  _startPolling();
  _connectWS();
}

// ═══════════════════════════════════════════════════════════
//  DOCTOR APP INIT
// ═══════════════════════════════════════════════════════════
function _initDoctorApp() {
  const n = currentUser.name || "Médecin";
  const initials = n.split(" ").map(w => w[0]).join("").toUpperCase().slice(0, 2) || "DR";
  _setText("doctorName", n);
  _setText("doctorGreeting", n.split(" ")[0]);
  _setText("doctorAvatar", initials);
  _setText("dSideAvatar", initials);
  _setText("dProfileName", n);
  _setText("dProfileAvatar", initials);

  _startClock("dTime");
  _initDocChart();
  _renderPatientList();
  _startPolling();
  _connectWS();
}

// ═══════════════════════════════════════════════════════════
//  NAVIGATION TABS
// ═══════════════════════════════════════════════════════════
window.pShowTab = function(tab, btn) {
  document.querySelectorAll("#patient-app .tab-panel").forEach(p => p.classList.remove("active"));
  document.querySelectorAll("#patient-app .nav-item").forEach(b => b.classList.remove("active"));
  const panel = document.getElementById("ptab-" + tab);
  if (panel) panel.classList.add("active");
  if (btn)   btn.classList.add("active");
};

window.dShowTab = function(tab, btn) {
  document.querySelectorAll("#doctor-app .tab-panel").forEach(p => p.classList.remove("active"));
  document.querySelectorAll("#doctor-app .nav-item").forEach(b => b.classList.remove("active"));
  const panel = document.getElementById("dtab-" + tab);
  if (panel) panel.classList.add("active");
  if (btn)   btn.classList.add("active");
};

window.toggleTheme = function() {
  document.documentElement.classList.toggle("dark");
};

// ═══════════════════════════════════════════════════════════
//  CLOCK
// ═══════════════════════════════════════════════════════════
function _startClock(elId) {
  clearInterval(_clockTimer);
  function tick() {
    const now = new Date();
    const hh  = String(now.getHours()).padStart(2, "0");
    const mm  = String(now.getMinutes()).padStart(2, "0");
    _setText(elId, `${hh}:${mm}`);
  }
  tick();
  _clockTimer = setInterval(tick, 10000);
}

// ═══════════════════════════════════════════════════════════
//  POLLING  (/api/state every 2 s)
// ═══════════════════════════════════════════════════════════
function _startPolling() {
  _stopPolling();
  _fetchState();
  _pollTimer = setInterval(_fetchState, POLL_INTERVAL_MS);
}

function _stopPolling() {
  clearInterval(_pollTimer);
  _pollTimer = null;
}

async function _fetchState() {
  try {
    const url = API_BASE + "/api/state";
    console.log("[APP] Fetching state from:", url);
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const snap = await res.json();
    console.log("[APP] State fetched successfully:", snap);
    _lastSnap = snap;
    updateUIComponents(snap);
    _setConnectionStatus(true);
  } catch (e) {
    console.error("[APP] Fetch error:", e);
    _setConnectionStatus(false);
  }
}

// ═══════════════════════════════════════════════════════════
//  WEBSOCKET  (instant push from backend)
// ═══════════════════════════════════════════════════════════
function _connectWS() {
  _closeWS();
  const wsUrl = WS_URL;
  console.log("[APP] Connecting WebSocket to:", wsUrl);
  try {
    _wsSocket = new WebSocket(wsUrl);
    _wsSocket.onopen = () => { console.log("[APP] WebSocket connected"); };
    _wsSocket.onmessage = (ev) => {
      try {
        const snap = JSON.parse(ev.data);
        if (snap.type === "state_update" || snap.sensors) {
          console.log("[APP] WebSocket update received:", snap);
          _lastSnap = snap;
          updateUIComponents(snap);
        }
      } catch (err) { console.error("[APP] WebSocket parse error:", err); }
    };
    _wsSocket.onerror = (err) => { console.error("[APP] WebSocket error:", err); };
    _wsSocket.onclose = () => { console.warn("[APP] WebSocket closed, reconnecting in 5s..."); setTimeout(_connectWS, 5000); };
  } catch (err) { console.error("[APP] WebSocket connection failed:", err); }
}

function _closeWS() {
  if (_wsSocket) { try { _wsSocket.close(); } catch (_) {} _wsSocket = null; }
}

// ═══════════════════════════════════════════════════════════
//  MAIN RENDER  — applies a /api/state snapshot to the UI
// ═══════════════════════════════════════════════════════════
function updateUIComponents(data) {
  // ✅ DEBUG: Log incoming data structure
  console.log("[APP] Snapshot received:", data);
  console.log("[APP] Sensors data:", data.sensors);
  
  const rawSensors    = data.sensors    || {};
  const rawVision     = data.vision     || {};
  const prediction    = data.prediction || {};
  const status        = data.status     || {};

  const temp = rawSensors.temperature ?? rawSensors.temp ?? rawSensors.ambient ?? rawSensors.eye_temp ?? "--";
  const humidity = rawSensors.humidity ?? rawSensors.hum ?? rawSensors.humidity_pct ?? "--";
  const lux = rawSensors.lux ?? rawSensors.light ?? rawSensors.illumination ?? "--";
  const eye_temp = rawSensors.eye_temp ?? rawSensors.temp_eye ?? rawSensors.eyeTemperature ?? "--";

  const sensors = { temperature: temp, humidity, lux, eye_temp };

  const vision = {
    eye_state:            rawVision.eye_state             ?? rawVision.state ?? rawVision.eyeState ?? "--",
    blink_count:          rawVision.blink_count          ?? rawVision.blinks ?? null,
    blink_rate_per_minute: rawVision.blink_rate_per_minute ?? rawVision.blink_rate ?? null,
    eye_confidence:       rawVision.eye_confidence       ?? rawVision.confidence ?? null,
  };

  function _updateFallbackField(id, value, unit = "") {
    const el = document.getElementById(id);
    if (!el) return;
    if (value == null || Number.isNaN(Number(value))) {
      el.textContent = `--${unit ? ` ${unit}` : ""}`;
      return;
    }
    el.textContent = `${parseFloat(value).toFixed(1)}${unit ? ` ${unit}` : ""}`;
  }

  _updateFallbackField("val-temp", temp, "°C");
  _updateFallbackField("val-hum", humidity, "%");
  _updateFallbackField("val-lux", lux, "lux");
  _updateFallbackField("val-eye", eye_temp, "°C");

  const isConnected = status.mqtt_connected || false;
  _setConnectionStatus(isConnected);

  // ── PATIENT: sensor tiles (home tab) ─────────────────────
  // ✅ DEBUG: Log sensor values before rendering
  console.log("[APP] Rendering tiles:", sensors, "vision:", vision, "prediction:", prediction);
  
  _setSensorTile("sv-temp",      "sc-temp",      sensors.temperature, "°C",   _tempStatus);
  _setSensorTile("sv-hum",       "sc-hum",       sensors.humidity,    "%",    _humStatus);
  _setSensorTile("sv-lux",       "sc-lux",       sensors.lux,         " lux", _luxStatus);
  _setSensorTile("sv-eye",       "sc-eye",       sensors.eye_temp,    "°C",   _eyeTempStatus);
  _setSensorTile("sv-blink",     "sc-blink",     vision.blink_rate_per_minute, "/min", _blinkStatus);
  _setSensorTile("sv-eye-state", "sc-eye-state", null, "", null, vision.eye_state || "--");

  // ── PATIENT: blink meter bar ──────────────────────────────
  const brpm = vision.blink_rate_per_minute ?? 0;
  _setText("blinkRate", brpm != null ? brpm.toFixed(1) : "--");
  const barEl = document.getElementById("blinkBar");
  if (barEl) {
    const pct = Math.min(100, (brpm / 30) * 100);
    barEl.style.width = pct + "%";
    barEl.style.background = brpm < 7 ? "var(--danger)" : brpm < 12 ? "var(--warn)" : "var(--ok)";
  }

  // ── PATIENT: AI banner ────────────────────────────────────
  const banner = document.getElementById("aiBanner");
  if (banner && prediction.label && prediction.label !== "En attente") {
    banner.style.display = "flex";
    banner.className = "ai-banner " + _predClass(prediction.label);
    _setText("aiTitle", prediction.label);
    _setText("aiSub", prediction.recommendation || "");
  }

  // ── PATIENT: JSON raw box ─────────────────────────────────
  _setText("patientJsonBox", JSON.stringify({ sensors, vision, prediction }, null, 2));

  // ── PATIENT: last sync ────────────────────────────────────
  if (status.last_update) {
    const d = new Date(status.last_update);
    _setText("lastSync", d.toLocaleTimeString("fr-FR"));
  }

  // ── SCAN TAB: vision fields ───────────────────────────────
  _setText("scanBlinks",   vision.blink_count ?? "--");
  _setText("scanBlinkRate",(vision.blink_rate_per_minute != null ? vision.blink_rate_per_minute.toFixed(1) : "--") + " /min");
  _setText("scanEyeState", vision.eye_state ?? "--");
  _setText("camBlinkCount",vision.blink_count ?? "--");
  _setText("camEyeState",  vision.eye_state ?? "--");

  // ── SCAN TAB: CNN status & prediction ────────────────────
  const cnnDot  = document.getElementById("cnnDot");
  const cnnText = document.getElementById("cnnStatusText");
  if (cnnDot && cnnText) {
    const active = vision.eye_state && vision.eye_state !== "unknown";
    cnnDot.style.background  = active ? "#00ff88" : "var(--warn)";
    cnnText.textContent      = active ? "CNN actif — détection en cours" : "CNN en attente de flux…";
  }
  const predResult = document.getElementById("classificationResult");
  const predScore  = document.getElementById("classificationScore");
  if (predResult) {
    predResult.textContent = prediction.label || "--";
    predResult.style.color = _predColor(prediction.label || "");
  }
  if (predScore) {
    predScore.textContent = prediction.confidence != null
      ? (prediction.confidence * 100).toFixed(1) + "%" : "--";
  }
  const jsonBox2 = document.getElementById("patientJsonBox2");
  if (jsonBox2) jsonBox2.textContent = JSON.stringify(vision, null, 2);

  // ── DOCTOR: sensor summary ────────────────────────────────
  _setDocSensorTile("doc-sv-temp", "doc-sc-temp", sensors.temperature, "°C",   _tempStatus);
  _setDocSensorTile("doc-sv-hum",  "doc-sc-hum",  sensors.humidity,    "%",    _humStatus);
  _setDocSensorTile("doc-sv-lux",  "doc-sc-lux",  sensors.lux,         " lux", _luxStatus);
  _setDocSensorTile("doc-sv-eye",  "doc-sc-eye",  sensors.eye_temp,    "°C",   _eyeTempStatus);

  // ── DOCTOR: live badge ────────────────────────────────────
  const dLiveBadge = document.getElementById("dLiveBadge");
  const dLiveText  = document.getElementById("dLiveBadgeText");
  if (dLiveBadge && dLiveText) {
    dLiveText.textContent = isConnected ? "LIVE" : "Hors ligne";
    dLiveBadge.style.borderColor = isConnected ? "rgba(16,185,129,0.4)" : "rgba(220,38,38,0.4)";
  }

  // ── DOCTOR: JSON box ──────────────────────────────────────
  _setText("doctorJsonBox", JSON.stringify(data, null, 2));

  // ── DOCTOR: chart push ────────────────────────────────────
  if (_docChart && sensors.temperature != null) {
    const label = new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    const ds = _docChart.data;
    ds.labels.push(label);
    ds.datasets[0].data.push(sensors.temperature);
    ds.datasets[1].data.push(sensors.humidity);
    if (ds.labels.length > 20) {
      ds.labels.shift();
      ds.datasets.forEach(d => d.data.shift());
    }
    _docChart.update("none");
  }
}

// ═══════════════════════════════════════════════════════════
//  SENSOR TILE HELPERS
// ═══════════════════════════════════════════════════════════
function _setTileValue(valEl, text, unit) {
  if (!valEl) return;
  let unitEl = valEl.querySelector(".s-unit");
  let textNode = Array.from(valEl.childNodes).find(node => node.nodeType === Node.TEXT_NODE);
  if (!textNode) {
    textNode = document.createTextNode("");
    valEl.insertBefore(textNode, valEl.firstChild);
  }
  textNode.textContent = text;
  if (!unitEl) {
    unitEl = document.createElement("span");
    unitEl.className = "s-unit";
    valEl.appendChild(unitEl);
  }
  unitEl.textContent = unit ? ` ${unit}` : "";
}

function _setSensorTile(valId, chipId, value, unit, statusFn, override) {
  const valEl  = document.getElementById(valId);
  const chipEl = document.getElementById(chipId);
  if (!valEl) return;

  if (override !== undefined) {
    _setTileValue(valEl, override, unit || "");
    if (chipEl) { chipEl.textContent = ""; chipEl.className = "s-chip"; }
    return;
  }

  if (value == null || Number.isNaN(Number(value))) {
    _setTileValue(valEl, "--", unit);
    if (chipEl) { chipEl.textContent = "—"; chipEl.className = "s-chip chip-warn"; }
    return;
  }

  const num = parseFloat(value).toFixed(1);
  _setTileValue(valEl, num, unit);
  if (chipEl && statusFn) {
    const { label, cls } = statusFn(parseFloat(value));
    chipEl.textContent = label;
    chipEl.className   = "s-chip " + cls;
  }
}

// Doctor sensor tiles have inline units in the HTML itself
function _setDocSensorTile(valId, chipId, value, unit, statusFn) {
  const valEl  = document.getElementById(valId);
  const chipEl = document.getElementById(chipId);
  if (!valEl) return;

  if (value == null || Number.isNaN(Number(value))) {
    _setTileValue(valEl, "--", unit);
    if (chipEl) { chipEl.textContent = "—"; chipEl.className = "s-chip chip-warn"; }
    return;
  }

  const num = parseFloat(value).toFixed(1);
  _setTileValue(valEl, num, unit);
  if (chipEl && statusFn) {
    const { label, cls } = statusFn(parseFloat(value));
    chipEl.textContent = label;
    chipEl.className   = "s-chip " + cls;
  }
}

// ── Status functions (return {label, cls}) ────────────────
function _tempStatus(v)    { return v < 18 ? {label:"Froid",    cls:"chip-warn"}
                                   : v > 26 ? {label:"Chaud",    cls:"chip-warn"}
                                            : {label:"Normal",   cls:"chip-ok"}; }
function _humStatus(v)     { return v < 30 ? {label:"Sec",       cls:"chip-danger"}
                                   : v > 60 ? {label:"Humide",   cls:"chip-warn"}
                                            : {label:"Normal",   cls:"chip-ok"}; }
function _luxStatus(v)     { return v < 100 ? {label:"Sombre",   cls:"chip-warn"}
                                   : v > 1000? {label:"Intense",  cls:"chip-warn"}
                                             : {label:"Normal",   cls:"chip-ok"}; }
function _eyeTempStatus(v) { return v < 33 ? {label:"Froid",    cls:"chip-warn"}
                                   : v > 36 ? {label:"Élevée",   cls:"chip-warn"}
                                            : {label:"Normal",   cls:"chip-ok"}; }
function _blinkStatus(v)   { return v < 7  ? {label:"Critique", cls:"chip-danger"}
                                   : v < 12 ? {label:"Bas",      cls:"chip-warn"}
                                            : {label:"Normal",   cls:"chip-ok"}; }

function _predClass(label) {
  const l = label.toLowerCase();
  return l.includes("sévère") || l.includes("severe") ? "severe"
       : l.includes("moderate") || l.includes("légère") || l.includes("sec") ? "dry"
       : "normal";
}
function _predColor(label) {
  const l = label.toLowerCase();
  return l.includes("sévère") || l.includes("severe") ? "#ff3b30"
       : l.includes("moderate") || l.includes("légère") ? "#ff9800"
       : "#00c853";
}

// ═══════════════════════════════════════════════════════════
//  CONNECTION STATUS
// ═══════════════════════════════════════════════════════════
function _setConnectionStatus(ok) {
  // Patient live badge
  const pBadge = document.getElementById("pLiveBadge");
  const pText  = document.getElementById("pLiveBadgeText");
  if (pBadge && pText) {
    pText.textContent = ok ? "LIVE" : "Hors ligne";
    pBadge.style.borderColor  = ok ? "rgba(16,185,129,0.4)" : "rgba(220,38,38,0.4)";
    pBadge.style.background   = ok ? "rgba(16,185,129,0.1)" : "rgba(220,38,38,0.08)";
    const dot = pBadge.querySelector(".live-dot");
    if (dot) dot.style.background = ok ? "var(--ok)" : "var(--danger)";
  }
  const bsEl = document.getElementById("backendStatus");
  if (bsEl) bsEl.textContent = ok ? "✅ FastAPI connecté" : "⚠️ Backend hors ligne";
}

// ═══════════════════════════════════════════════════════════
//  CHARTS
// ═══════════════════════════════════════════════════════════
function _initHistChart() {
  const canvas = document.getElementById("histCanvas");
  if (!canvas || !window.Chart) return;
  if (_histChart) { _histChart.destroy(); _histChart = null; }
  _histChart = new Chart(canvas.getContext("2d"), {
    type: "line",
    data: {
      labels: [],
      datasets: [{
        label: "Score santé (%)",
        data: [],
        borderColor: "#4d8fff",
        backgroundColor: "rgba(77,143,255,0.08)",
        fill: true,
        tension: 0.4,
        pointRadius: 3,
      }]
    },
    options: {
      responsive: true, animation: false,
      plugins: { legend: { display: false } },
      scales: { y: { min: 0, max: 100, grid: { color: "rgba(0,0,0,0.05)" } } }
    }
  });
}

function _initDocChart() {
  const canvas = document.getElementById("docMainChart");
  if (!canvas || !window.Chart) return;
  if (_docChart) { _docChart.destroy(); _docChart = null; }
  _docChart = new Chart(canvas.getContext("2d"), {
    type: "line",
    data: {
      labels: [],
      datasets: [
        { label: "Temp. ambiante (°C)", data: [], borderColor: "#ff9800", tension: 0.4, pointRadius: 2, fill: false },
        { label: "Humidité (%)",         data: [], borderColor: "#4d8fff", tension: 0.4, pointRadius: 2, fill: false },
      ]
    },
    options: {
      responsive: true, animation: false,
      plugins: { legend: { labels: { color: "rgba(100,140,200,0.8)", font: { size: 11 } } } },
      scales: { y: { grid: { color: "rgba(0,0,0,0.05)" } } }
    }
  });
}

// ═══════════════════════════════════════════════════════════
//  HISTORY TAB  (/api/history)
// ═══════════════════════════════════════════════════════════
async function _fetchHistory() {
  try {
    const res = await fetch(API_BASE + `/api/history?limit=${HISTORY_LIMIT}`);
    if (!res.ok) return;
    const rows = await res.json();
    _renderHistoryTable(rows);
  } catch (_) {}
}

function _renderHistoryTable(rows) {
  const tbody = document.getElementById("historyRows");
  const noEl  = document.getElementById("noHistory");
  if (!tbody) return;
  if (!rows.length) {
    tbody.innerHTML = "";
    if (noEl) noEl.style.display = "";
    return;
  }
  if (noEl) noEl.style.display = "none";
  tbody.innerHTML = rows.slice().reverse().map(r => `
    <tr>
      <td>${r.timestamp ? new Date(r.timestamp).toLocaleString("fr-FR") : "--"}</td>
      <td>${r.temperature != null ? r.temperature.toFixed(1) + " °C" : "--"}</td>
      <td>${r.humidity    != null ? r.humidity.toFixed(1) + " %" : "--"}</td>
      <td>${r.lux         != null ? r.lux.toFixed(0) + " lux" : "--"}</td>
      <td>${r.eye_temp    != null ? r.eye_temp.toFixed(1) + " °C" : "--"}</td>
      <td>${r.prediction  || "--"}</td>
    </tr>`).join("");
}

// ═══════════════════════════════════════════════════════════
//  PATIENT MANAGEMENT  (doctor)
// ═══════════════════════════════════════════════════════════
function _savePatients() {
  try { localStorage.setItem("ded_patients", JSON.stringify(_patients)); } catch (_) {}
}

window.addPatient = function() {
  const name     = (document.getElementById("apName")?.value     || "").trim();
  const code     = (document.getElementById("apCode")?.value     || "").trim();
  const age      = document.getElementById("apAge")?.value  || "";
  const gender   = document.getElementById("apGender")?.value || "—";
  const email    = document.getElementById("apEmail")?.value || "";
  const severity = document.getElementById("apSeverity")?.value || "Légère";
  const notes    = document.getElementById("apNotes")?.value || "";

  if (!name || !code) { showToast("Nom et code patient requis."); return; }

  _patients.push({ name, code, age, gender, email, severity, notes, createdAt: new Date().toISOString() });
  _savePatients();
  _renderPatientList();
  _closeModal("addPatientModal");
  showToast("Patient ajouté ✓");
};

function _renderPatientList() {
  const container  = document.getElementById("patientListCard");
  const countLabel = document.getElementById("patientCountLabel");
  const total      = document.getElementById("totalPatients");
  const critical   = document.getElementById("criticalCount");
  const stable     = document.getElementById("stableCount");

  if (countLabel) countLabel.textContent = `${_patients.length} patient(s) enregistré(s)`;
  if (total)    total.textContent    = _patients.length;
  if (critical) critical.textContent = _patients.filter(p => p.severity === "Sévère").length;
  if (stable)   stable.textContent   = _patients.filter(p => p.severity === "Légère").length;

  if (!container) return;
  if (!_patients.length) {
    container.innerHTML = `<div class="empty-state"><div class="empty-icon">👁</div>
      <div class="empty-title">Aucun patient enregistré</div>
      <div class="empty-sub">Utilisez le bouton <b>+ Ajouter</b> pour commencer.</div></div>`;
    return;
  }

  const badgeCls = { "Légère": "badge-normal", "Modérée": "badge-dry", "Sévère": "badge-severe" };
  const avCls    = { "Légère": "av-green",     "Modérée": "av-yellow", "Sévère": "av-red"     };

  container.innerHTML = _patients.map((p, i) => `
    <div class="patient-item" onclick="showPatientDetail(${i})">
      <div class="patient-avatar ${avCls[p.severity] || 'av-green'}">${(p.name[0] || "?").toUpperCase()}</div>
      <div style="flex:1;">
        <div class="p-name">${p.name}</div>
        <div class="p-meta">${p.code} · Âge: ${p.age || "—"} · ${p.gender}</div>
      </div>
      <div class="p-badge ${badgeCls[p.severity] || 'badge-normal'}">${p.severity}</div>
    </div>`).join("");

  // Populate selects
  const selects = ["msgPatientSelect", "reportPatientSelect", "histPatientFilter"];
  selects.forEach(sid => {
    const sel = document.getElementById(sid);
    if (!sel) return;
    const def = sel.options[0]?.text || "";
    sel.innerHTML = `<option value="">${def}</option>` +
      _patients.map(p => `<option value="${p.code}">${p.name}</option>`).join("");
  });
}

window.showPatientDetail = function(idx) {
  const p = _patients[idx];
  if (!p) return;
  const snap = _lastSnap || {};
  const s = snap.sensors || {};
  const v = snap.vision  || {};
  const pr= snap.prediction || {};

  _setText("detailPatientName", p.name);
  const body = document.getElementById("patientDetailBody");
  if (body) body.innerHTML = `
    <div class="grid-2" style="margin-bottom:12px;">
      <div class="dkpi"><div class="dkpi-label">Code</div><div class="dkpi-val">${p.code}</div></div>
      <div class="dkpi"><div class="dkpi-label">Sévérité</div><div class="dkpi-val">${p.severity}</div></div>
      <div class="dkpi"><div class="dkpi-label">Temp. ambiante</div><div class="dkpi-val">${s.temperature != null ? s.temperature.toFixed(1)+"°C" : "--"}</div></div>
      <div class="dkpi"><div class="dkpi-label">Humidité</div><div class="dkpi-val">${s.humidity != null ? s.humidity.toFixed(1)+"%" : "--"}</div></div>
      <div class="dkpi"><div class="dkpi-label">Luminosité</div><div class="dkpi-val">${s.lux != null ? s.lux.toFixed(0)+" lux" : "--"}</div></div>
      <div class="dkpi"><div class="dkpi-label">Temp. oculaire</div><div class="dkpi-val">${s.eye_temp != null ? s.eye_temp.toFixed(1)+"°C" : "--"}</div></div>
      <div class="dkpi"><div class="dkpi-label">Clignements/min</div><div class="dkpi-val">${v.blink_rate_per_minute != null ? v.blink_rate_per_minute : "--"}</div></div>
      <div class="dkpi"><div class="dkpi-label">Prédiction DED</div><div class="dkpi-val" style="font-size:13px;">${pr.label || "--"}</div></div>
    </div>
    <div style="font-size:12px;color:var(--text2);margin-top:8px;">${p.notes || "Aucune note."}</div>`;

  _openModal("patientDetailModal");
};

// ═══════════════════════════════════════════════════════════
//  MESSAGING
// ═══════════════════════════════════════════════════════════
async function _sendMessage() {
  const sel  = document.getElementById("msgPatientSelect");
  const txt  = document.getElementById("docMessage");
  if (!sel?.value || !txt?.value.trim()) { showToast("Sélectionnez un patient et écrivez un message."); return; }

  try {
    await fetch(API_BASE + "/api/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ patient_id: sel.value, message: txt.value.trim(), from: currentUser.name, ts: new Date().toISOString() })
    });
    txt.value = "";
    showToast("Message envoyé ✓");
  } catch (_) { showToast("Erreur réseau."); }
}

// ═══════════════════════════════════════════════════════════
//  MOTOR CONTROL  (MQTT via backend)
// ═══════════════════════════════════════════════════════════
window.toggleMotor = function(on) {
  // Publish via backend or directly — currently just a UI toggle
  showToast(on ? "Micro-vibrateur activé" : "Micro-vibrateur désactivé");
};

let _sessionTimer = null;
window.startSession = function(minutes) {
  clearInterval(_sessionTimer);
  document.getElementById("sessionTimer").style.display = "";
  document.getElementById("stopSessionBtn").style.display = "";
  ["sessBtn3","sessBtn5","sessBtn10"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.remove("active-session");
  });
  document.getElementById(`sessBtn${minutes}`)?.classList.add("active-session");

  let secs = minutes * 60;
  function update() {
    const m = String(Math.floor(secs / 60)).padStart(2, "0");
    const s = String(secs % 60).padStart(2, "0");
    _setText("timerDisplay", `${m}:${s}`);
    if (secs-- <= 0) { clearInterval(_sessionTimer); window.stopSession(); }
  }
  update();
  _sessionTimer = setInterval(update, 1000);
};

window.stopSession = function() {
  clearInterval(_sessionTimer);
  document.getElementById("sessionTimer").style.display = "none";
  document.getElementById("stopSessionBtn").style.display = "none";
  ["sessBtn3","sessBtn5","sessBtn10"].forEach(id => document.getElementById(id)?.classList.remove("active-session"));
};

// ═══════════════════════════════════════════════════════════
//  PROFILE SAVE
// ═══════════════════════════════════════════════════════════
function _bindProfileSave() {
  document.getElementById("pSaveProfileBtn")?.addEventListener("click", () => {
    const n = document.getElementById("pEditName")?.value.trim() || currentUser.name;
    currentUser.name = n;
    _saveUser();
    _setText("patientName", n);
    _setText("patientGreetName", n);
    showToast("Profil enregistré ✓");
  });
  document.getElementById("docSaveProfileBtn")?.addEventListener("click", () => {
    const n = document.getElementById("dEditName")?.value.trim() || currentUser.name;
    currentUser.name = n;
    _saveUser();
    _setText("doctorName", n);
    showToast("Profil enregistré ✓");
  });
  document.getElementById("pProfileLogoutBtn")?.addEventListener("click", doLogout);
  document.getElementById("docProfileLogoutBtn")?.addEventListener("click", doLogout);
  document.getElementById("pSidebarLogoutBtn")?.addEventListener("click", doLogout);
  document.getElementById("dSidebarLogoutBtn")?.addEventListener("click", doLogout);
}

// ═══════════════════════════════════════════════════════════
//  MODALS
// ═══════════════════════════════════════════════════════════
function _openModal(id)  { document.getElementById(id)?.classList.add("visible"); }
function _closeModal(id) { document.getElementById(id)?.classList.remove("visible"); }

// ═══════════════════════════════════════════════════════════
//  TOAST
// ═══════════════════════════════════════════════════════════
window.showToast = function(msg, duration = 2500) {
  const t = document.getElementById("toast");
  if (!t) return;
  t.textContent = msg;
  t.classList.add("show");
  setTimeout(() => t.classList.remove("show"), duration);
};

// ═══════════════════════════════════════════════════════════
//  EXPORT CSV
// ═══════════════════════════════════════════════════════════
async function _exportCsv() {
  try {
    const res  = await fetch(API_BASE + "/api/history?limit=50");
    const rows = await res.json();
    const header = "timestamp,temperature,humidity,lux,eye_temp,blink_rate,prediction\n";
    const body   = rows.map(r =>
      [r.timestamp, r.temperature, r.humidity, r.lux, r.eye_temp, r.blink_rate, r.prediction].join(",")
    ).join("\n");
    const blob = new Blob([header + body], { type: "text/csv" });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement("a");
    a.href = url; a.download = "ded_history.csv"; a.click();
    URL.revokeObjectURL(url);
  } catch (_) { showToast("Impossible d'exporter."); }
}

// ═══════════════════════════════════════════════════════════
//  UTILITY
// ═══════════════════════════════════════════════════════════
function _setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val ?? "";
}

// ═══════════════════════════════════════════════════════════
//  BOOTSTRAP  — wire up everything on DOM ready
// ═══════════════════════════════════════════════════════════
document.addEventListener("DOMContentLoaded", () => {
  // Modal close buttons
  document.getElementById("closePatientDetailModal")?.addEventListener("click", () => _closeModal("patientDetailModal"));
  document.getElementById("closeAddPatientModal")?.addEventListener("click",    () => _closeModal("addPatientModal"));
  document.getElementById("docAddPatientBtn")?.addEventListener("click",        () => _openModal("addPatientModal"));
  document.getElementById("addPatientSubmitBtn")?.addEventListener("click",     window.addPatient);

  // Messages
  document.getElementById("docSendMsgBtn")?.addEventListener("click", _sendMessage);

  // Export
  document.getElementById("docExportCsvBtn")?.addEventListener("click", _exportCsv);
  document.getElementById("exportDataBtn")?.addEventListener("click", _exportCsv);

  // Profile
  _bindProfileSave();

  // JSON clear
  document.getElementById("docClearJsonBtn")?.addEventListener("click", () => {
    _setText("doctorJsonBox", "{}");
  });

  // History tab — fetch on click
  document.getElementById("pnav-history")?.addEventListener("click", _fetchHistory);
  document.getElementById("dnav-history")?.addEventListener("click", _fetchHistory);

  // Restore session if user left mid-session
  try {
    const saved = JSON.parse(localStorage.getItem("ded_user") || "null");
    if (saved?.name && saved?.role) {
      currentUser = saved;
      currentRole = saved.role;
      // Don't auto-login; just pre-fill the login form
      document.getElementById("loginName") && (document.getElementById("loginName").value = saved.name);
      document.getElementById("loginId")   && (document.getElementById("loginId").value   = saved.id || "");
    }
  } catch (_) {}
});

// Expose globals needed by inline onclick handlers in HTML
window.selectRole = selectRole;
window.doLogin    = doLogin;
window.doLogout   = doLogout;
window.goToSplash = goToSplash;
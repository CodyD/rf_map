/* app.js */

/* =========================
   Cache helpers
========================= */
const CACHE_KEY = "rfPlanner.cache.v1";
const CACHE_COOKIE = "rfPlannerHasCache"; // optional tiny flag

let __googleLoaded = false;

function setLockedUI(locked) {
  const fetchBtn = document.getElementById("btnFetch");
  // You can still allow Calculate from CSV; but fetch/map need unlock
  if (fetchBtn) fetchBtn.disabled = locked;
  const status = document.getElementById("unlockStatus");
  if (status) status.textContent = locked ? "Map locked" : "Map unlocked";
}

function loadGoogleMaps(apiKey) {
  return new Promise((resolve, reject) => {
    if (__googleLoaded) return resolve();

    // Google Maps callback must be global
    window.__initMapAfterLoad = () => {
      __googleLoaded = true;
      resolve();
    };

    const s = document.createElement("script");
    s.async = true;
    s.defer = true;

    // If you need geometry library: add &libraries=geometry
    s.src =
      "https://maps.googleapis.com/maps/api/js?key=" +
      encodeURIComponent(apiKey) +
      "&callback=__initMapAfterLoad&libraries=geometry";

    s.onerror = () => reject(new Error("Failed to load Google Maps script."));
    document.head.appendChild(s);
  });
}

async function unlockMapFlow() {
  const pass = (document.getElementById("passcode")?.value || "").trim();
  if (!pass) {
    document.getElementById("unlockStatus").textContent = "Enter a passcode.";
    return;
  }

  try {
    const apiKey = await decryptFixedSecret({
      blob: window.ENCRYPTED_CONFIG,
      passcode: pass,
    });

    await loadGoogleMaps(apiKey);

    // IMPORTANT: call your existing initMap (or equivalent) AFTER maps loads.
    // If your current code auto-calls initMap on page load, remove that and call it here.
    if (typeof initMap === "function") {
      initMap();
    }

    const c = document.getElementById("elevChart");
    if (c) {
      c.style.cursor = "crosshair";
      c.addEventListener("click", onChartClick);
    }

    setLockedUI(false);
    document.getElementById("unlockStatus").textContent = "Unlocked.";
  } catch (e) {
    setLockedUI(true);
    document.getElementById("unlockStatus").textContent = e.message || "Unlock failed.";
  }
}

function setCookie(name, value, days = 30) {
  const expires = new Date(Date.now() + days * 864e5).toUTCString();
  document.cookie = `${encodeURIComponent(name)}=${encodeURIComponent(value)}; expires=${expires}; path=/; SameSite=Lax`;
}
function getCookie(name) {
  const key = encodeURIComponent(name) + "=";
  return document.cookie.split("; ").find(row => row.startsWith(key))?.slice(key.length) || "";
}
function deleteCookie(name) {
  document.cookie = `${encodeURIComponent(name)}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; SameSite=Lax`;
}
function saveCache(state) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(state));
    setCookie(CACHE_COOKIE, "1", 30);
  } catch (e) {
    console.warn("Failed to save cache:", e);
  }
}
function loadCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) {
    console.warn("Failed to load cache:", e);
    return null;
  }
}
function clearCache() {
  try { localStorage.removeItem(CACHE_KEY); } catch {}
  deleteCookie(CACHE_COOKIE);
}
function pathSignature(tx, rx, samples, units) {
  const r = (x) => Number(x).toFixed(6);
  return `${r(tx.lat)},${r(tx.lng)}|${r(rx.lat)},${r(rx.lng)}|s=${samples}|u=${units}`;
}

/* =========================
   Output rendering + ratings
========================= */
function escHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"
  }[c]));
}

function marginClass(marginDb){
  if (marginDb >= 20) return "good";   // Excellent
  if (marginDb >= 10) return "good";   // Nominal
  if (marginDb >= 0)  return "warn";   // Marginal
  return "bad";                        // Bad
}

function fresnelClass(worstClearanceM, losBlocked){
  if (losBlocked) return "bad";
  if (worstClearanceM >= 3) return "good";     // Good
  if (worstClearanceM >= 0) return "good";     // Nominal
  if (worstClearanceM >= -5) return "warn";    // Marginal
  return "bad";                                 // Bad
}

function verdictClass(okPower, okClear){
  if (okPower && okClear) return "good";
  if (okPower || okClear) return "warn";
  return "bad";
}

function renderLines(outputEl, lines){
  outputEl.innerHTML = lines.map(l => {
    const cls = l.cls || "neutral";
    if (!l.text) return `<div class="line neutral">&nbsp;</div>`;
    return `<div class="line ${cls}">${escHtml(l.text)}</div>`;
  }).join("");
}

/* =========================
   Math helpers
========================= */
function log10(x){ return Math.log(x)/Math.LN10; }
function fsplDb(freqMHz, distKm){
  if (distKm <= 0) return 0;
  return 32.44 + 20*log10(freqMHz) + 20*log10(distKm);
}
function knifeEdgeLossDb(v){
  if (v <= -0.78) return 0;
  const term = Math.sqrt((v - 0.1)*(v - 0.1) + 1) + v - 0.1;
  return 6.9 + 20*log10(term);
}
function metersToFeet(m){ return m * 3.280839895; }

/* =========================
   Profile parsing
========================= */
function parseProfile(csvText){
  const lines = csvText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const pts = [];
  for (const line of lines){
    if (line.toLowerCase().startsWith("distance")) continue;
    const parts = line.split(/[,\t; ]+/).filter(Boolean);
    if (parts.length < 2) continue;
    const d = Number(parts[0]);
    const h = Number(parts[1]);
    if (!Number.isFinite(d) || !Number.isFinite(h)) continue;
    pts.push({d_m: d, terr_m: h});
  }
  pts.sort((a,b)=>a.d_m-b.d_m);
  if (pts.length < 2) throw new Error("Profile needs at least 2 points.");
  if (pts[0].d_m !== 0) throw new Error("First profile point must be distance 0.");
  return pts;
}

/* =========================
   RF calculation + color-coded output
========================= */
function calcFromProfile(){
  const freqMHz = Number(document.getElementById("freqMHz").value);
  const rxThreshDbm = Number(document.getElementById("rxThreshDbm").value);

  const txPowerDbm = Number(document.getElementById("txPowerDbm").value);
  const txGainDbi = Number(document.getElementById("txGainDbi").value);
  const rxGainDbi = Number(document.getElementById("rxGainDbi").value);
  const txLossDb = Number(document.getElementById("txLossDb").value);
  const rxLossDb = Number(document.getElementById("rxLossDb").value);

  const txH_m = Number(document.getElementById("txH_m").value);
  const rxH_m = Number(document.getElementById("rxH_m").value);
  const fresnelFrac = Number(document.getElementById("fresnelRule").value);
  const units = document.getElementById("units").value;

  const profileText = document.getElementById("profileCsv").value;
  const pts = parseProfile(profileText);

  const total_m = pts[pts.length-1].d_m;
  if (total_m <= 0) throw new Error("Last profile distance must be > 0.");

  const txGround = pts[0].terr_m;
  const rxGround = pts[pts.length-1].terr_m;

  const txAntASL = txGround + txH_m;
  const rxAntASL = rxGround + rxH_m;

  const lambda = 299792458 / (freqMHz * 1e6);

  const eirpDbm = txPowerDbm + txGainDbi - txLossDb;
  const distKm = total_m / 1000;
  const fspl = fsplDb(freqMHz, distKm);

  let worstLOS = {v: -Infinity, d1: null, h: null};
  let worstClearance = {clear: Infinity, d_m: null};

  for (const p of pts){
    const d1 = p.d_m;
    const d2 = total_m - d1;
    const losLine = txAntASL + (rxAntASL - txAntASL) * (d1 / total_m);

    let r1 = 0;
    if (d1 > 0 && d2 > 0){
      r1 = Math.sqrt(lambda * (d1*d2) / (d1 + d2));
    }
    const requiredClear = fresnelFrac * r1;
    const clearance = losLine - p.terr_m - requiredClear;

    if (clearance < worstClearance.clear){
      worstClearance = {clear: clearance, d_m: d1};
    }

    const h = p.terr_m - losLine;
    if (h > 0 && d1 > 0 && d2 > 0){
      const v = h * Math.sqrt((2 / lambda) * ((d1 + d2) / (d1 * d2)));
      if (v > worstLOS.v) worstLOS = {v, d1, h};
    }
  }

  const losBlocked = (worstLOS.v > -Infinity);
  const diffLoss = losBlocked ? knifeEdgeLossDb(worstLOS.v) : 0;

  const prxDbm = eirpDbm - fspl - diffLoss + rxGainDbi - rxLossDb;
  const marginDb = prxDbm - rxThreshDbm;

  const okClear = worstClearance.clear >= 0;
  const okPower = prxDbm >= rxThreshDbm;

  // Guidance is ALWAYS defined (fixes your error)
  let guidance = "";
  if (marginDb < 0) {
    const needDb = -marginDb;
    guidance =
      `NEEDED IMPROVEMENT: about +${needDb.toFixed(1)} dB to meet your receiver threshold.\n` +
      `Ideas (no height/path change):\n` +
      `- Higher-gain antenna(s): split across both ends → ~+${(needDb/2).toFixed(1)} dBi each\n` +
      `- Reduce feedline losses (shorter coax, better connectors)\n` +
      `- Increase TX power (only if legal + supported)\n` +
      `- Use a more robust mode (narrower BW / higher SF)\n`;
  }

  const verdict =
    (okPower && okClear) ? "LIKELY OK (good conditions)" :
    (!okPower && okClear) ? "POWER-LIMITED (increase EIRP/gain/height or reduce losses)" :
    (okPower && !okClear) ? "TERRAIN/FRESNEL-LIMITED (geometry not clear)" :
    "UNLIKELY (both power and terrain/fresnel issues)";

  const mCls = marginClass(marginDb);
  const gCls = fresnelClass(worstClearance.clear, losBlocked);
  const vCls = verdictClass(okPower, okClear);

  const clearDisp = (units === "ft") ? metersToFeet(worstClearance.clear) : worstClearance.clear;
  const clearUnit = (units === "ft") ? "ft" : "m";

  const lines = [];
  lines.push({ text: `Distance: ${distKm.toFixed(3)} km`, cls: "neutral" });
  lines.push({ text: `Frequency: ${freqMHz.toFixed(3)} MHz (λ = ${lambda.toFixed(3)} m)`, cls: "neutral" });
  lines.push({ text: "", cls: "neutral" });

  lines.push({ text: `EIRP: ${eirpDbm.toFixed(2)} dBm`, cls: "neutral" });
  lines.push({ text: `FSPL: ${fspl.toFixed(2)} dB`, cls: "neutral" });

  // Diffraction line is a warning when LOS is blocked
  lines.push({ text: `Diffraction loss (single knife-edge): ${diffLoss.toFixed(2)} dB`, cls: losBlocked ? "warn" : "neutral" });

  lines.push({ text: `Estimated received power: ${prxDbm.toFixed(2)} dBm`, cls: mCls });
  lines.push({ text: `Receiver threshold: ${rxThreshDbm.toFixed(2)} dBm`, cls: "neutral" });
  lines.push({ text: `Link margin: ${marginDb.toFixed(2)} dB`, cls: mCls });

  lines.push({ text: "", cls: "neutral" });
  lines.push({ text: `Fresnel rule: ${(fresnelFrac*100).toFixed(0)}% of 1st Fresnel zone`, cls: "neutral" });

  lines.push({
    text: `Worst Fresnel clearance: ${clearDisp.toFixed(2)} ${clearUnit} at d=${(worstClearance.d_m/1000).toFixed(3)} km`,
    cls: gCls
  });

  if (losBlocked){
    const hDisp = (units === "ft") ? metersToFeet(worstLOS.h) : worstLOS.h;
    lines.push({
      text: `Worst LOS blockage: ${hDisp.toFixed(2)} ${clearUnit} above LOS at d=${(worstLOS.d1/1000).toFixed(3)} km (v=${worstLOS.v.toFixed(2)})`,
      cls: "bad"
    });
  } else {
    lines.push({ text: `LOS appears unblocked by terrain.`, cls: "good" });
  }

  lines.push({ text: "", cls: "neutral" });
  lines.push({ text: `VERDICT: ${verdict}`, cls: vCls });

  if (guidance.trim()) {
    lines.push({ text: "", cls: "neutral" });
    for (const gl of guidance.trim().split("\n")) {
      lines.push({ text: gl, cls: "warn" });
    }
  }

  renderLines(document.getElementById("output"), lines);

  drawElevationChartFromCsv(profileText, units);
}

/* =========================
   Google Maps + Elevation integration
========================= */
let map, elevService, txMarker, rxMarker, pathLine;

// --- Geo samples for mapping chart clicks to map locations ---
let geoSamples = null;   // [{d_m, elev_m, lat, lng}] elevation in meters
let pinMarkers = [];     // google.maps.Marker[]
let chartPins = [];      // [{id, d_m}] distances in meters
let nextPinId = 1;

function clearPins() {
  for (const m of pinMarkers) m.setMap(null);
  pinMarkers = [];
  chartPins = [];
  nextPinId = 1;
  // Redraw chart without pins if a profile exists
  if (_lastChartCsv) drawElevationChartFromCsv(_lastChartCsv, _lastChartUnits);
}

function ensureLine(){
  if (pathLine) pathLine.setMap(null);
  if (txMarker && rxMarker){
    pathLine = new google.maps.Polyline({
      map,
      path: [txMarker.getPosition(), rxMarker.getPosition()],
      clickable: false
    });
  }
}

function setMarker(which, latLng){
  const opts = { map, position: latLng, draggable: true };
  if (which === "tx"){
    if (txMarker) txMarker.setMap(null);
    txMarker = new google.maps.Marker({ ...opts, label: "T" });
    txMarker.addListener("drag", ensureLine);
    txMarker.addListener("dragend", ensureLine);
  } else {
    if (rxMarker) rxMarker.setMap(null);
    rxMarker = new google.maps.Marker({ ...opts, label: "R" });
    rxMarker.addListener("drag", ensureLine);
    rxMarker.addListener("dragend", ensureLine);
  }
  ensureLine();
}

function restoreFromCache() {
  const cached = loadCache();
  if (!cached || !cached.csv || !cached.tx || !cached.rx) return false;

  setMarker("tx", new google.maps.LatLng(cached.tx.lat, cached.tx.lng));
  setMarker("rx", new google.maps.LatLng(cached.rx.lat, cached.rx.lng));
  ensureLine();

  if (Number.isFinite(cached.samples)) document.getElementById("samples").value = cached.samples;
  if (cached.units) document.getElementById("units").value = cached.units;

  document.getElementById("profileCsv").value = cached.csv;
  drawElevationChartFromCsv(cached.csv, document.getElementById("units").value);

    // Restore geoSamples if present (so chart clicks can place map pins)
  if (Array.isArray(cached.samplesData) && cached.samplesData.length >= 2) {
    geoSamples = cached.samplesData.map(a => ({
      lat: a[0], lng: a[1], d_m: a[2], elev_m: a[3]
    }));
  } else {
    geoSamples = null;
  }
  clearPins(); // reset pins on load

  try { calcFromProfile(); }
  catch (e) {
    document.getElementById("output").textContent = "Cached profile loaded, but calc failed: " + e.message;
  }
  return true;
}

async function fetchProfileGoogle(){
  if (!txMarker || !rxMarker) throw new Error("Set TX and RX first (click map).");

  const samples = Math.max(10, Math.floor(Number(document.getElementById("samples").value || 256)));
  const units = document.getElementById("units").value;

  const path = [txMarker.getPosition(), rxMarker.getPosition()];
  const req = { path, samples };

  const results = await new Promise((resolve, reject) => {
    elevService.getElevationAlongPath(req, (elevations, status) => {
      if (status !== "OK" || !elevations || !elevations.length) {
        reject(new Error("Elevation request failed: " + status));
      } else {
        resolve(elevations);
      }
    });
  });

  let dist = 0;
  let csv = "distance_m,terrain_elev_m\n";
  const toUser = (m) => (units === "ft" ? metersToFeet(m) : m);

  // Build geoSamples in meters for map pin placement
  geoSamples = [];
  clearPins(); // new profile -> reset pins

  // first point
  csv += `0,${toUser(results[0].elevation).toFixed(2)}\n`;
  geoSamples.push({
    d_m: 0,
    elev_m: results[0].elevation, // meters
    lat: results[0].location.lat(),
    lng: results[0].location.lng(),
  });

  for (let i = 1; i < results.length; i++){
    const a = results[i-1].location;
    const b = results[i].location;
    dist += google.maps.geometry.spherical.computeDistanceBetween(a, b);

    csv += `${dist.toFixed(2)},${toUser(results[i].elevation).toFixed(2)}\n`;

    geoSamples.push({
      d_m: dist,
      elev_m: results[i].elevation, // meters
      lat: results[i].location.lat(),
      lng: results[i].location.lng(),
    });
  }

  document.getElementById("profileCsv").value = csv;
  drawElevationChartFromCsv(csv, units);
  ensureLine();
  calcFromProfile();

  // Save cache
  const tx = txMarker.getPosition();
  const rx = rxMarker.getPosition();
  saveCache({
    version: 1,
    savedAt: new Date().toISOString(),
    tx: { lat: tx.lat(), lng: tx.lng() },
    rx: { lat: rx.lat(), lng: rx.lng() },
    samples,
    units,
    signature: pathSignature({lat: tx.lat(), lng: tx.lng()}, {lat: rx.lat(), lng: rx.lng()}, samples, units),
    csv,
    samplesData: geoSamples.map(p => [
      +p.lat.toFixed(6),
      +p.lng.toFixed(6),
      +p.d_m.toFixed(2),
      +p.elev_m.toFixed(2)
    ]),
  });
}

function clearMarkers(){
  if (txMarker) txMarker.setMap(null);
  if (rxMarker) rxMarker.setMap(null);
  txMarker = null; rxMarker = null;
  if (pathLine) pathLine.setMap(null);
  pathLine = null;
  document.getElementById("profileCsv").value = "";
  document.getElementById("output").textContent = "";

  clearPins();
  geoSamples = null;

  clearCache();
}

window.initMap = function initMap(){
  map = new google.maps.Map(document.getElementById("map"), {
    center: { lat: 41.3500, lng: -72.0000 },
    zoom: 10,
    mapTypeId: "terrain"
  });

  elevService = new google.maps.ElevationService();

  map.addListener("click", (e) => {
    if (!txMarker) setMarker("tx", e.latLng);
    else if (!rxMarker) setMarker("rx", e.latLng);
    else {
      const dTx = google.maps.geometry.spherical.computeDistanceBetween(e.latLng, txMarker.getPosition());
      const dRx = google.maps.geometry.spherical.computeDistanceBetween(e.latLng, rxMarker.getPosition());
      setMarker(dTx <= dRx ? "tx" : "rx", e.latLng);
    }
  });

  document.getElementById("btnFetch").addEventListener("click", async () => {
    try { await fetchProfileGoogle(); }
    catch (e) { document.getElementById("output").textContent = "Error: " + e.message; }
  });

  document.getElementById("btnCalc").addEventListener("click", () => {
    try { calcFromProfile(); }
    catch (e) { document.getElementById("output").textContent = "Error: " + e.message; }
  });

  document.getElementById("btnClear").addEventListener("click", clearMarkers);

  restoreFromCache();
};

/* =========================
   Elevation chart (canvas)
========================= */
let _lastChartCsv = "";
let _lastChartUnits = "m";
let _chartModel = null; // stores plotting bounds so clicks map to distance

function drawElevationChartFromCsv(csvText, units) {
  _lastChartCsv = csvText || "";
  _lastChartUnits = units || "m";

  const canvas = document.getElementById("elevChart");
  if (!canvas) return;

  // Match canvas pixels to displayed size for crisp lines
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(300, Math.floor(rect.width));
  const h = Math.max(180, Math.floor(rect.height));
  canvas.width = Math.floor(w * dpr);
  canvas.height = Math.floor(h * dpr);

  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Clear
  ctx.clearRect(0, 0, w, h);

  // Parse profile
  let pts;
  try {
    pts = parseProfile(csvText);
  } catch {
    ctx.font = "12px system-ui, -apple-system, Segoe UI, Roboto, Arial";
    ctx.fillStyle = "#222";
    ctx.fillText("No elevation profile yet. Click “Fetch terrain profile”.", 12, 24);
    return;
  }

  const xs = pts.map(p => p.d_m);      // meters
  const ys = pts.map(p => p.terr_m);   // elevation in current units (m or ft) based on how you stored CSV

  const xMin = xs[0];
  const xMax = xs[xs.length - 1];
  let yMin = Math.min(...ys);
  let yMax = Math.max(...ys);

  // TX/RX antenna tip points (terrain + height above ground)
  const txH_input = Number(document.getElementById("txH_m")?.value ?? 0);
  const rxH_input = Number(document.getElementById("rxH_m")?.value ?? 0);

  // Convert antenna heights into display units if chart is ft
  const txH_disp = (units === "ft") ? metersToFeet(txH_input) : txH_input;
  const rxH_disp = (units === "ft") ? metersToFeet(rxH_input) : rxH_input;

  const txTipY = ys[0] + txH_disp;
  const rxTipY = ys[ys.length - 1] + rxH_disp;

  // Expand y-range to include antenna tip points
  yMin = Math.min(yMin, txTipY, rxTipY);
  yMax = Math.max(yMax, txTipY, rxTipY);

  // Avoid zero-range y
  if (yMax - yMin < 1e-6) { yMax += 1; yMin -= 1; }

  const padL = 44, padR = 14, padT = 14, padB = 36; // extra bottom room for ticks
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  _chartModel = { padL, padR, padT, padB, plotW, plotH, xMin, xMax, w, h };

  function xPix(x) { return padL + ((x - xMin) / (xMax - xMin)) * plotW; }
  function yPix(y) { return padT + (1 - (y - yMin) / (yMax - yMin)) * plotH; }

  // Grid + axes
  ctx.strokeStyle = "#e6e6e6";
  ctx.lineWidth = 1;

  // horizontal grid lines
  const gridN = 4;
  for (let i = 0; i <= gridN; i++) {
    const y = padT + (i / gridN) * plotH;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
  }

  // axes
  ctx.strokeStyle = "#cfcfcf";
  ctx.beginPath();
  ctx.moveTo(padL, padT);
  ctx.lineTo(padL, padT + plotH);
  ctx.lineTo(padL + plotW, padT + plotH);
  ctx.stroke();

  // Elevation line
  ctx.strokeStyle = "#222";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(xPix(xs[0]), yPix(ys[0]));
  for (let i = 1; i < xs.length; i++) {
    ctx.lineTo(xPix(xs[i]), yPix(ys[i]));
  }
  ctx.stroke();

  // TX/RX antenna tip points (and a faint line from terrain to tip)
  const txX = xPix(xs[0]);
  const rxX = xPix(xs[xs.length - 1]);
  const txTerrY = yPix(ys[0]);
  const rxTerrY = yPix(ys[ys.length - 1]);
  const txTipYPix = yPix(txTipY);
  const rxTipYPix = yPix(rxTipY);

  // dashed light-gray LOS line between antenna tips
  ctx.save();
  ctx.strokeStyle = "#bfbfbf";
  ctx.lineWidth = 2;
  ctx.setLineDash([6, 6]);
  ctx.beginPath();
  ctx.moveTo(txX, txTipYPix);
  ctx.lineTo(rxX, rxTipYPix);
  ctx.stroke();
  ctx.restore();

  // vertical sticks
  ctx.strokeStyle = "#666";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(txX, txTerrY);
  ctx.lineTo(txX, txTipYPix);
  ctx.moveTo(rxX, rxTerrY);
  ctx.lineTo(rxX, rxTipYPix);
  ctx.stroke();

  // points
  ctx.fillStyle = "#111";
  const r = 4;
  ctx.beginPath();
  ctx.arc(txX, txTipYPix, r, 0, Math.PI * 2);
  ctx.arc(rxX, rxTipYPix, r, 0, Math.PI * 2);
  ctx.fill();

  // Labels
  ctx.fillStyle = "#222";
  ctx.font = "12px system-ui, -apple-system, Segoe UI, Roboto, Arial";

  const unitLabel = units === "ft" ? "ft" : "m";

  // y-axis labels (min/max)
  ctx.fillText(`${yMax.toFixed(0)} ${unitLabel}`, 6, padT + 10);
  ctx.fillText(`${yMin.toFixed(0)} ${unitLabel}`, 6, padT + plotH);

  // x-axis labels: 0 and end in km
  const distKm = (xMax - xMin) / 1000;
  ctx.fillText("0 km", padL, padT + plotH + 26);
  const endLbl = `${distKm.toFixed(2)} km`;
  const endLblW = ctx.measureText(endLbl).width;
  ctx.fillText(endLbl, padL + plotW - endLblW, padT + plotH + 26);

  // Additional x-axis tick labels every 5 km
  const tickKm = 5;
  const tickM = tickKm * 1000;

  ctx.strokeStyle = "#cfcfcf";
  ctx.fillStyle = "#222";
  ctx.lineWidth = 1;

  const minPxSpacing = 55;
  let lastLabelX = -Infinity;

  for (let d = Math.ceil(xMin / tickM) * tickM; d < xMax; d += tickM) {
    const x = xPix(d);
    if (x - lastLabelX < minPxSpacing) continue;

    ctx.beginPath();
    ctx.moveTo(x, padT + plotH);
    ctx.lineTo(x, padT + plotH + 5);
    ctx.stroke();

    const kmFromStart = (d - xMin) / 1000;
    const lbl = `${kmFromStart.toFixed(0)} km`;
    const lw = ctx.measureText(lbl).width;
    ctx.fillText(lbl, x - lw / 2, padT + plotH + 26);

    lastLabelX = x;
  }

  // TX/RX labels near antenna tip points
  ctx.fillStyle = "#111";
  ctx.fillText("TX", txX + 6, txTipYPix + 4);
  const rxLbl = "RX";
  const rxLblW = ctx.measureText(rxLbl).width;
  ctx.fillText(rxLbl, rxX - rxLblW - 6, rxTipYPix + 4);

  // --- Draw pin vertical lines + id + elevation at that point ---
  if (chartPins.length) {
    function elevAt(d_m) {
      if (d_m <= xs[0]) return ys[0];
      if (d_m >= xs[xs.length - 1]) return ys[ys.length - 1];
      for (let i = 1; i < xs.length; i++) {
        if (xs[i] >= d_m) {
          const x0 = xs[i - 1], x1 = xs[i];
          const y0 = ys[i - 1], y1 = ys[i];
          const t = (d_m - x0) / (x1 - x0);
          return y0 + t * (y1 - y0);
        }
      }
      return ys[ys.length - 1];
    }

    ctx.strokeStyle = "#b00000";
    ctx.lineWidth = 2;

    for (const pin of chartPins) {
      const x = xPix(pin.d_m);

      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + plotH);
      ctx.stroke();

      const yVal = elevAt(pin.d_m);
      const elevLbl = `${yVal.toFixed(0)} ${unitLabel}`;

      ctx.font = "12px system-ui, -apple-system, Segoe UI, Roboto, Arial";

      // pin id (red)
      ctx.fillStyle = "#b00000";
      ctx.fillText(String(pin.id), x + 4, padT + 12);

      // elevation value (black)
      ctx.fillStyle = "#222";
      ctx.fillText(elevLbl, x + 4, padT + 26);
    }
  }
}


function nearestGeoSampleByDistance(targetDm) {
  if (!geoSamples || geoSamples.length < 2) return null;

  // linear scan is fine for 256 points; if you increase, we can binary search
  let best = geoSamples[0];
  let bestErr = Math.abs(best.d_m - targetDm);
  for (const p of geoSamples) {
    const err = Math.abs(p.d_m - targetDm);
    if (err < bestErr) { best = p; bestErr = err; }
  }
  return best;
}

function addPinAtDistance(d_m) {
  if (!map || !geoSamples) return;

  const sample = nearestGeoSampleByDistance(d_m);
  if (!sample) return;

  const id = nextPinId++;
  chartPins.push({ id, d_m: sample.d_m });

  const marker = new google.maps.Marker({
    map,
    position: { lat: sample.lat, lng: sample.lng },
    label: String(id),
  });
  pinMarkers.push(marker);

  // redraw chart with new vertical line
  drawElevationChartFromCsv(_lastChartCsv, _lastChartUnits);
}

function onChartClick(evt) {
  if (!_chartModel) return;
  if (!geoSamples || geoSamples.length < 2) {
    document.getElementById("output").textContent =
      "Fetch terrain profile first so the chart has geo sample points.";
    return;
  }

  const canvas = evt.currentTarget;
  const rect = canvas.getBoundingClientRect();
  const x = evt.clientX - rect.left; // CSS pixels

  const { padL, plotW, xMin, xMax } = _chartModel;

  // Only accept clicks inside plot region (horizontally)
  if (x < padL || x > padL + plotW) return;

  const t = (x - padL) / plotW;
  const d_m = xMin + t * (xMax - xMin);

  addPinAtDistance(d_m);
}


// Re-draw on resize (keeps it responsive)
window.addEventListener("resize", () => {
  if (_lastChartCsv) drawElevationChartFromCsv(_lastChartCsv, _lastChartUnits);
});

window.addEventListener("DOMContentLoaded", () => {
  setLockedUI(true);
  const btn = document.getElementById("btnUnlock");
  if (btn) btn.addEventListener("click", unlockMapFlow);
});
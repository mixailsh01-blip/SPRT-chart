// js/map-tab.js — вкладка «Карта SPRT»: города заведений из реестра Pyrus (форма 1524069, поле с кодом City).
// Данные отдаёт сервер (action cities.list); тут только отрисовка на карте Leaflet (лежит в js/vendor и css/vendor).

const $ = (s, r = document) => r.querySelector(s);
const esc = (v = "") => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const plural = (n, one, few, many) => {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
};

let leafletReady = null;
function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  leafletReady ||= new Promise((resolve, reject) => {
    const css = document.createElement("link");
    css.rel = "stylesheet"; css.href = "css/vendor/leaflet.css?v=1";
    document.head.appendChild(css);
    const js = document.createElement("script");
    js.src = "js/vendor/leaflet.js?v=1";
    js.onload = () => resolve(window.L);
    js.onerror = () => { leafletReady = null; reject(new Error("Не удалось загрузить библиотеку карты")); };
    document.head.appendChild(js);
  });
  return leafletReady;
}

// Плитки OpenStreetMap (CARTO теперь требует API-ключ). Тёмная тема — CSS-фильтром на слое (.map-dark).
const TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const ATTRIBUTION = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

let state = null; // { map, markers, tiles, timer, data, observer }

async function fetchCities({ apiBase, getToken }, refresh = false) {
  const res = await fetch(apiBase, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${getToken() || ""}` },
    body: JSON.stringify({ action: "cities.list", payload: refresh ? { refresh: true } : {} }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.ok) throw Object.assign(new Error(body?.error?.message || `Ошибка ${res.status}`), { status: res.status });
  return body.data;
}

function themeName() { return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark"; }

function draw(container, data) {
  const L = window.L; const s = state;
  s.data = data;
  s.markers.clearLayers();
  const max = Math.max(1, ...data.cities.map((c) => c.count));
  for (const c of data.cities) {
    const r = 6 + 16 * Math.sqrt(c.count / max);
    L.circleMarker([c.lat, c.lng], { radius: r, color: "#1CDBE5", weight: 2, fillColor: "#1CDBE5", fillOpacity: 0.35 })
      .bindTooltip(`${esc(c.name)}${c.region ? ", " + esc(c.region) : ""} · ${c.count}`, { direction: "top" })
      .addTo(s.markers).on("click", () => s.map.flyTo([c.lat, c.lng], Math.max(s.map.getZoom(), 8)));
  }
  if (data.cities.length && !s.fitted) { s.map.fitBounds(L.latLngBounds(data.cities.map((c) => [c.lat, c.lng])).pad(0.2), { maxZoom: 7 }); s.fitted = true; }
  const total = data.cities.reduce((a, c) => a + c.count, 0);
  const when = data.updatedAt ? new Date(data.updatedAt).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : null;
  $("#map-stats").innerHTML = !data.loaded
    ? '<span class="map-pending">Первичная загрузка данных из Pyrus, это займёт около минуты…</span>'
    : `<b>${data.cities.length}</b> ${plural(data.cities.length, "город", "города", "городов")} · <b>${total}</b> ${plural(total, "заведение", "заведения", "заведений")}`
      + (when ? ` · данные от ${when} (обновляются ночью)` : "")
      + (data.refreshing ? ' · <span class="map-pending">идёт обновление…</span>' : "")
      + (data.pending ? ` · <span class="map-pending">определяем координаты: ещё ${data.pending}…</span>` : "")
      + (data.truncated ? ' · <span class="map-warn">показана не вся выборка</span>' : "");
  if (data.lastError) $("#map-error").textContent = data.lastError.message;
  $("#map-list").innerHTML = data.cities.map((c, i) => `<button type="button" class="map-city" data-i="${i}"><span class="map-city-name">${esc(c.name)}${c.region ? `<small>${esc(c.region)}</small>` : ""}</span><b>${c.count}</b></button>`).join("") || '<div class="map-empty">Городов пока нет</div>';
  $("#map-unresolved").innerHTML = data.unresolved?.length ? `Не нашлись на карте: ${data.unresolved.map(esc).join(", ")}` : "";
}

async function load(ctx, container, refresh = false) {
  try {
    const data = await fetchCities(ctx, refresh);
    if (!state) return;
    $("#map-error").textContent = "";
    draw(container, data);
    clearTimeout(state.timer);
    if (data.refreshing || data.pending > 0 || !data.loaded) state.timer = setTimeout(() => load(ctx, container), 4000);
  } catch (e) {
    if (!state) return;
    $("#map-error").textContent = e.status === 403 ? "Нет доступа к карте" : `Не удалось загрузить города: ${e.message}`;
  }
}

export async function openMap(container, ctx) {
  if (state) { state.map.invalidateSize(); load(ctx, container); return; }
  container.innerHTML = `<div class="kp-wrap map-wrap">
    <div class="kp-head"><div><h3>Карта SPRT</h3><p class="muted" id="map-stats">Загрузка…</p></div>
      <button type="button" class="btn toggle" id="map-refresh">↻ Обновить сейчас</button></div>
    <div class="map-error" id="map-error"></div>
    <div class="map-cols"><div id="map-canvas"></div><aside><div class="map-list" id="map-list"></div><p class="muted map-unresolved" id="map-unresolved"></p></aside></div></div>`;
  let L;
  try { L = await loadLeaflet(); } catch (e) { $("#map-error").textContent = e.message; return; }
  const map = L.map("map-canvas", { worldCopyJump: true, minZoom: 2, attributionControl: false }).setView([55.75, 52], 4);
  L.control.attribution({ prefix: false }).addTo(map);
  const tiles = L.tileLayer(TILE_URL, { attribution: ATTRIBUTION, maxZoom: 18 }).addTo(map);
  const applyTheme = () => $("#map-canvas")?.classList.toggle("map-dark", themeName() === "dark");
  applyTheme();
  const markers = L.layerGroup().addTo(map);
  state = { map, tiles, markers, timer: 0, data: null, fitted: false };
  state.observer = new MutationObserver(applyTheme);
  state.observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  $("#map-refresh").onclick = () => { state.fitted = false; load(ctx, container, true); };
  $("#map-list").onclick = (e) => {
    const b = e.target.closest(".map-city"); if (!b) return;
    const c = state.data?.cities[Number(b.dataset.i)]; if (c) map.flyTo([c.lat, c.lng], 9);
  };
  load(ctx, container);
}

export function closeMap() { if (state) clearTimeout(state.timer); }

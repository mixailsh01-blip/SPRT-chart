// js/invoices-tab.js — вкладка «Счета»: дашборд по счетам клиентов (карточки, графики, таблица клиентов, PDF).
// Данные отдаёт сервер (invoices.summary / invoices.client / invoices.pdf); графики рисуем сами на SVG — без внешних библиотек и CDN.

const $ = (s, r = document) => r.querySelector(s);
const esc = (v = "") => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (v) => new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(Math.round(v || 0)) + " ₽";
const num = (v) => new Intl.NumberFormat("ru-RU").format(v || 0);
const plural = (n, one, few, many) => { const a = n % 10, b = n % 100; return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many; };
const dateRu = (d) => (d ? d.split("-").reverse().join(".") : "—");
const MONTHS = ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
const monthLabel = (key) => `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(2, 4)}`;
const STATUS = { paid: ["Оплачен", "#2fcf8a"], unpaid: ["Ожидает оплаты", "#f5a524"], cancelled: ["Отменён", "#ff6b6b"], other: ["Другой статус", "#94a3b8"] };
const PAGE = 100;

let state = null; // { ctx, data, filter, open: Set, details: Map, shown, timer }

async function api(ctx, action, payload = {}) {
  const res = await fetch(ctx.apiBase, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.getToken() || ""}` },
    body: JSON.stringify({ action, payload }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.ok) throw Object.assign(new Error(body?.error?.message || `Ошибка ${res.status}`), { status: res.status });
  return body.data;
}

// ---------- графики ----------
function donut(status) {
  const total = status.reduce((a, s) => a + s.count, 0);
  if (!total) return '<p class="muted inv-nodata">Нет данных за период</p>';
  const R = 70, C = 2 * Math.PI * R;
  let offset = 0;
  const arcs = status.map((s) => {
    const len = (s.count / total) * C;
    const arc = `<circle r="${R}" cx="90" cy="90" fill="none" stroke="${(STATUS[s.kind] || STATUS.other)[1]}" stroke-width="26" stroke-dasharray="${len} ${C - len}" stroke-dashoffset="${-offset}" transform="rotate(-90 90 90)"/>`;
    offset += len; return arc;
  }).join("");
  const legend = status.map((s) => `<li><i style="background:${(STATUS[s.kind] || STATUS.other)[1]}"></i>${STATUS[s.kind]?.[0] || "Другой статус"}<b>${num(s.count)}</b><span>${money(s.sum)}</span></li>`).join("");
  return `<div class="inv-donut"><svg viewBox="0 0 180 180" role="img" aria-label="Статусы оплаты">${arcs}<text x="90" y="88" text-anchor="middle" class="inv-donut-n">${num(total)}</text><text x="90" y="106" text-anchor="middle" class="inv-donut-t">${plural(total, "счёт", "счёта", "счетов")}</text></svg><ul class="inv-legend">${legend}</ul></div>`;
}

function bars(trend) {
  if (!trend.length) return '<p class="muted inv-nodata">Нет данных за период</p>';
  const W = 640, H = 240, L = 62, B = 28, T = 12, plotH = H - B - T;
  const max = Math.max(1, ...trend.map((p) => p.issued));
  const step = (W - L - 8) / trend.length, bw = Math.min(22, step / 2.6);
  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => { const y = T + plotH * (1 - f); return `<line x1="${L}" x2="${W}" y1="${y}" y2="${y}" class="inv-grid"/><text x="${L - 6}" y="${y + 4}" text-anchor="end" class="inv-axis">${new Intl.NumberFormat("ru-RU", { notation: "compact", maximumFractionDigits: 1 }).format(max * f)}</text>`; }).join("");
  const cols = trend.map((p, i) => {
    const x = L + step * i + step / 2, h1 = (p.issued / max) * plotH, h2 = (p.paid / max) * plotH;
    return `<g><title>${monthLabel(p.month)}: начислено ${money(p.issued)}, оплачено ${money(p.paid)}</title>
      <rect x="${x - bw - 1}" y="${T + plotH - h1}" width="${bw}" height="${h1}" rx="3" fill="#5aa2f0"/>
      <rect x="${x + 1}" y="${T + plotH - h2}" width="${bw}" height="${h2}" rx="3" fill="#2fcf8a"/>
      <text x="${x}" y="${H - 8}" text-anchor="middle" class="inv-axis">${monthLabel(p.month)}</text></g>`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" class="inv-bars" role="img" aria-label="Динамика начислений и оплат">${grid}${cols}</svg>
    <div class="inv-legend-row"><span><i style="background:#5aa2f0"></i>Начислено</span><span><i style="background:#2fcf8a"></i>Из них оплачено</span></div>`;
}

// ---------- отрисовка ----------
function badge(s) { const k = s.k in STATUS ? s.k : "other"; return `<span class="inv-badge" style="--c:${STATUS[k][1]}">${esc(s.s || STATUS[k][0])}</span>`; }

function detailHtml(uid) {
  const d = state.details.get(uid);
  if (!d) return '<tr class="inv-detail"><td colspan="7" class="muted">Загрузка счетов…</td></tr>';
  if (d.error) return `<tr class="inv-detail"><td colspan="7" class="inv-err">${esc(d.error)}</td></tr>`;
  const { from, to } = state.filter;
  const rows = d.invoices.filter((i) => (!from || (i.d && i.d >= from)) && (!to || (i.d && i.d <= to)));
  const today = new Date().toISOString().slice(0, 10);
  return `<tr class="inv-detail"><td colspan="7"><table class="inv-sub"><thead><tr><th>№ счёта</th><th>Выставлен</th><th>Оплатить до</th><th>Статус</th><th class="r">Сумма</th><th>Описание</th><th></th></tr></thead><tbody>${
    rows.map((i) => `<tr><td>${esc(i.n)}</td><td>${dateRu(i.d)}</td><td${i.k === "unpaid" && i.due && i.due < today ? ' class="inv-late"' : ""}>${dateRu(i.due)}</td><td>${badge(i)}</td><td class="r">${money(i.a)}</td><td class="muted">${esc(i.desc)}</td><td><button type="button" class="btn toggle inv-pdf" data-pdf="${esc(i.id)}">PDF</button></td></tr>`).join("") || '<tr><td colspan="7" class="muted">Нет счетов за выбранный период</td></tr>'
  }</tbody></table></td></tr>`;
}

function render() {
  const { data } = state, k = data.kpi, m = data.meta;
  const when = m.updatedAt ? new Date(m.updatedAt).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : null;
  const note = !m.loaded
    ? `<span class="inv-pending">Первичная загрузка счетов из кабинета iiko${m.progress ? `: ${m.progress.done} из ${m.progress.total} клиентов` : ""} — это может занять несколько минут, данные появятся по мере обхода…</span>`
    : m.initial
    ? `<span class="inv-pending">Идёт первичная загрузка${m.progress ? `: обработано ${m.progress.done} из ${m.progress.total} заведений` : ""}.</span> Показаны уже загруженные данные (${num(m.clientsTotal)} ${plural(m.clientsTotal, "заведение", "заведения", "заведений")}), остальные добавятся автоматически.`
    : `Клиентов в базе: <b>${num(m.clientsTotal)}</b>${m.notFound ? ` (не найдено в кабинете iiko: ${m.notFound})` : ""} · данные от ${when} (обновляются каждые ${m.refreshHours || 4} ч.)`
      + (m.refreshing ? ` · <span class="inv-pending">идёт обновление${m.progress ? `: ${m.progress.done} из ${m.progress.total}` : "…"}</span>` : "")
      + (m.partial ? ' · <span class="inv-warn">последнее обновление прервано, часть данных прежняя</span>' : "");
  $("#inv-note").innerHTML = note;
  $("#inv-error").textContent = m.lastError ? m.lastError.message : "";
  const sel = (id, list, cur, all) => { const el = $(id); const html = `<option value="">${all}</option>` + list.map((v) => `<option${v === cur ? " selected" : ""}>${esc(v)}</option>`).join(""); if (el.innerHTML !== html) el.innerHTML = html; };
  sel("#inv-manager", data.managers, state.filter.manager, "Все менеджеры");
  sel("#inv-dealer", data.dealers, state.filter.dealer, "Все дилеры");
  const card = (cls, title, value, desc) => `<div class="inv-card ${cls}"><span>${title}</span><b>${value}</b><small>${desc}</small></div>`;
  $("#inv-kpi").innerHTML =
    card("total", "Всего счетов", num(k.total), "за выбранный период") +
    card("clients", "Клиентов со счетами", num(k.clients), "в этом периоде") +
    card("saas", "Доля SaaS решений", `${k.saasShare}%`, `SaaS: ${money(k.saasSum)} · Cloud: ${money(k.cloudSum)}`) +
    card("paid", "Оплачено", money(k.paid.sum), `${num(k.paid.count)} ${plural(k.paid.count, "счёт", "счёта", "счетов")}`) +
    card("unpaid", "Осталось оплатить", money(k.unpaid.sum), `${num(k.unpaid.count)} ждут оплаты` + (k.overdue.count ? ` · <span class="inv-late">просрочено ${money(k.overdue.sum)}</span>` : "")) +
    card("cancelled", "Отменено", money(k.cancelled.sum), `${num(k.cancelled.count)} ${plural(k.cancelled.count, "счёт", "счёта", "счетов")}`);
  $("#inv-status").innerHTML = donut(data.status);
  $("#inv-trend").innerHTML = bars(data.trend);
  const list = data.clients.slice(0, state.shown);
  $("#inv-body").innerHTML = list.map((c) => {
    const open = state.open.has(c.uid);
    return `<tr class="inv-row${open ? " open" : ""}" data-uid="${esc(c.uid)}"><td><span class="inv-caret">${open ? "▾" : "▸"}</span>${esc(c.name)}<small>${esc(c.uid)}</small></td><td>${esc(c.manager || "—")}</td><td class="r">${num(c.count)}</td><td class="r">${money(c.sum)}</td><td class="r">${money(c.paid)}</td><td class="r">${money(c.unpaid)}</td><td class="r${c.overdue ? " inv-late" : ""}">${c.overdue ? money(c.overdue) : "—"}</td></tr>${open ? detailHtml(c.uid) : ""}`;
  }).join("") || `<tr><td colspan="7" class="muted inv-nodata">${m.loaded ? "Нет клиентов по выбранным условиям" : "Данные ещё загружаются"}</td></tr>`;
  $("#inv-more").classList.toggle("hidden", data.clients.length <= state.shown);
  $("#inv-more").textContent = `Показать ещё (${data.clients.length - state.shown})`;
}

async function load() {
  if (!state) return;
  const mine = state;
  try {
    const data = await api(state.ctx, "invoices.summary", { ...state.filter, ...(state.refresh ? { refresh: true } : {}) });
    state.refresh = false;
    if (state !== mine) return;
    state.data = data; render();
    clearTimeout(state.timer);
    if (data.meta.refreshing || !data.meta.loaded || data.meta.initial) state.timer = setTimeout(load, 4000);
  } catch (e) {
    if (state === mine) $("#inv-error").textContent = e.status === 403 ? "Нет доступа к счетам" : `Не удалось загрузить счета: ${e.message}`;
  }
}

async function toggleClient(uid) {
  if (state.open.has(uid)) { state.open.delete(uid); render(); return; }
  state.open.add(uid); render();
  if (!state.details.has(uid)) {
    try { state.details.set(uid, await api(state.ctx, "invoices.client", { uid })); }
    catch (e) { state.details.set(uid, { error: `Не удалось загрузить счета: ${e.message}` }); }
    if (state) render();
  }
}

async function downloadPdf(btn) {
  const label = btn.textContent; btn.disabled = true; btn.textContent = "…";
  try {
    const pdf = await api(state.ctx, "invoices.pdf", { invoiceId: btn.dataset.pdf });
    const bytes = Uint8Array.from(atob(pdf.base64), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: pdf.contentType }));
    const a = document.createElement("a"); a.href = url; a.download = pdf.filename; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    btn.textContent = label;
  } catch (e) { btn.textContent = "Ошибка"; btn.title = e.message; setTimeout(() => { btn.textContent = label; btn.title = ""; }, 4000); }
  btn.disabled = false;
}

export function openInvoices(container, ctx) {
  if (state) { state.ctx = ctx; load(); return; }
  container.innerHTML = `<div class="kp-wrap inv-wrap">
    <div class="kp-head"><div><h3>Счета</h3><p class="muted" id="inv-note">Загрузка…</p></div>
      <button type="button" class="btn toggle" id="inv-refresh">↻ Обновить сейчас</button></div>
    <div class="inv-error" id="inv-error"></div>
    <div class="inv-filters">
      <label>С <input type="date" class="kp-in" id="inv-from"></label><label>По <input type="date" class="kp-in" id="inv-to"></label>
      <select class="kp-in" id="inv-manager"></select><select class="kp-in" id="inv-dealer"></select>
      <input type="search" class="kp-in" id="inv-search" placeholder="Клиент или UID">
    </div>
    <div class="inv-kpi" id="inv-kpi"></div>
    <div class="inv-charts"><section class="inv-panel"><h4>Статусы оплаты</h4><div id="inv-status"></div></section><section class="inv-panel"><h4>Динамика начислений и оплат</h4><div id="inv-trend"></div></section></div>
    <section class="inv-panel"><h4>Клиенты</h4><div class="inv-tablewrap"><table class="inv-table"><thead><tr><th>Клиент</th><th>Менеджер</th><th class="r">Счетов</th><th class="r">Начислено</th><th class="r">Оплачено</th><th class="r">К оплате</th><th class="r">Просрочено</th></tr></thead><tbody id="inv-body"></tbody></table></div>
      <button type="button" class="btn toggle hidden" id="inv-more"></button></section></div>`;
  state = { ctx, data: null, filter: {}, open: new Set(), details: new Map(), shown: PAGE, timer: 0, refresh: false };
  let debounce = 0;
  const apply = () => { state.filter = { from: $("#inv-from").value || undefined, to: $("#inv-to").value || undefined, manager: $("#inv-manager").value || undefined, dealer: $("#inv-dealer").value || undefined, search: $("#inv-search").value.trim() || undefined }; state.shown = PAGE; load(); };
  container.addEventListener("input", (e) => { if (e.target.id === "inv-search") { clearTimeout(debounce); debounce = setTimeout(apply, 300); } });
  container.addEventListener("change", (e) => { if (["inv-from", "inv-to", "inv-manager", "inv-dealer"].includes(e.target.id)) apply(); });
  container.addEventListener("click", (e) => {
    if (e.target.closest("#inv-refresh")) { state.refresh = true; load(); return; }
    if (e.target.closest("#inv-more")) { state.shown += PAGE; render(); return; }
    const pdf = e.target.closest("[data-pdf]"); if (pdf) { downloadPdf(pdf); return; }
    const row = e.target.closest(".inv-row"); if (row) toggleClient(row.dataset.uid);
  });
  load();
}

export function closeInvoices() { if (state) clearTimeout(state.timer); }

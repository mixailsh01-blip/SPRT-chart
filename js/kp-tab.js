// js/kp-tab.js — вкладка «КП» (коммерческие предложения со ссылкой с доступом).
// Пока визуальный прототип: данные в localStorage, цены и тексты — демо по образцу PDF «КП_SPRT_Дружба…».
// Подключение к бэкенду/прайсу — позже (см. TODO в конце файла).

const LS_KEY = "sprt_kp_demo_v6";
const STATUS = {
  draft: { label: "Черновик", cls: "draft" },
  sent: { label: "Отправлено", cls: "sent" },
  viewed: { label: "Просмотрено", cls: "viewed" },
  expired: { label: "Истекло", cls: "expired" },
  revoked: { label: "Отозвано", cls: "revoked" },
};

const $ = (s, r = document) => r.querySelector(s);
const esc = (v = "") =>
  String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const rub = (n) => new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(Math.round(n || 0)) + " ₽";
const uid = () => Math.random().toString(36).slice(2, 10);
const token = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 28);
const fmtDate = (ts) => (ts ? new Date(ts).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" }) : "—");

// ---------- модель ----------
// КП = три фиксированных раздела-заголовка: Оборудование, Услуги (галочка «Внедрение» меняет заголовок), Лицензии.
// Лист услуг с галочкой «Внедрение» (impl) называется «Внедрение». Позиция: название, кол-во, цена, скидка %.
// Оборудование и услуги — разовые платежи, лицензии — ежемесячные. Итоги считаются автоматически.
const COMPANY = {
  name: "ООО «СПРТ»",
  address: "Ижевск, Пушкинская, 136А, пом. 112",
  contacts: "+7 800 444-33-12 · order@sprt-service.ru · sprt-service.ru",
};
const SHEET_TYPES = {
  equipment: { label: "Оборудование", icon: "🖥️", monthly: false },
  services: { label: "Услуги", icon: "🛠️", monthly: false },
  licenses: { label: "Лицензии", icon: "🔑", monthly: true },
};
const item = (name = "", qty = 1, price = 0, discount = 0) => ({ id: uid(), name, qty, price, discount });
const sheet = (type, items = [], over = {}) => ({ id: uid(), type, impl: false, note: "", items, ...over });
const fixedSections = () => [sheet("equipment"), sheet("services"), sheet("licenses")];
const sheetTitle = (s) => (s.type === "services" && s.impl ? "Внедрение" : SHEET_TYPES[s.type].label);
const itemSum = (it) => (Number(it.qty) || 0) * (Number(it.price) || 0) * (1 - (Number(it.discount) || 0) / 100);
const sheetSum = (s) => s.items.reduce((a, it) => a + itemSum(it), 0);
function totals(kp) {
  let once = 0, monthly = 0;
  for (const s of kp.sheets) { if (SHEET_TYPES[s.type].monthly) monthly += sheetSum(s); else once += sheetSum(s); }
  return { once, monthly, start: once + monthly };
}
function effectiveStatus(kp) {
  if (kp.revoked) return "revoked";
  if (kp.expiresAt && kp.expiresAt < Date.now()) return "expired";
  return kp.status;
}
const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const fmtLong = (iso) => { const d = iso ? new Date(iso) : new Date(); return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} года`; };
const fmtShort = (iso) => (iso ? new Date(iso) : new Date()).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
const todayIso = () => new Date().toISOString().slice(0, 10);
const money = (n) => new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(Math.round((n || 0) * 100) / 100) + " ₽";

function demoKp(over = {}) {
  return {
    id: uid(), number: 0, client: "", contact: "", manager: "Михаил Дементьев", managerPhone: "+7 985 674-57-27",
    date: todayIso(), createdAt: Date.now(), expiresAt: Date.now() + 14 * 864e5, status: "draft", token: token(),
    revoked: false, views: 0, sheets: fixedSections(), ...over,
  };
}
function seed() {
  const d = (n) => Date.now() + n * 864e5;
  const full = () => [
    sheet("equipment", [item("Сенсорный моноблок (демо)", 2, 54000, 5), item("Принтер чеков (демо)", 2, 14500)]),
    sheet("services", [item("Установка и настройка iikoOffice", 1, 4725), item("Установка и настройка iikoFront", 2, 4725), item("Настройка ЕГАИС", 1, 5250), item("Настройка «Честного знака»", 1, 4200), item("Консультации сотрудников, часов", 3, 3150)], { impl: true, note: "Стоимость услуг включает НДС 5%. Консультации сотрудников: 3 часа на заведение." }),
    sheet("licenses", [item("iiko Cloud «Профессиональный», касса", 2, 6665)], { note: "Цена с учётом количества касс. Лицензии iiko Cloud «Профессиональный» — без НДС." }),
  ];
  return [
    demoKp({ number: 1042, client: "Наливошная «Дружба крепкая»", contact: "Анна, управляющая", status: "viewed", views: 5, createdAt: d(-3), expiresAt: d(11), date: "2026-10-01", sheets: full() }),
    demoKp({ number: 1041, client: "Кофейня «Зерно»", contact: "Игорь", status: "sent", createdAt: d(-1), expiresAt: d(13),
      sheets: [sheet("equipment"), sheet("services", [item("Установка и настройка iiko (демо)", 1, 30000)], { impl: true }), sheet("licenses", [item("iiko Cloud (демо)", 1, 6665)])] }),
    demoKp({ number: 1040, client: "Сеть «Вкусно рядом»", contact: "Отдел закупок", status: "sent", views: 2, createdAt: d(-20), expiresAt: d(-2), sheets: full() }),
    demoKp({ number: 1039, client: "Бар «Ночь»", contact: "Дмитрий", status: "sent", views: 1, revoked: true, createdAt: d(-8), expiresAt: d(6), sheets: [sheet("equipment", [item("Моноблок (демо)", 1, 54000)]), sheet("services"), sheet("licenses")] }),
    demoKp({ number: 1043, client: "", contact: "", status: "draft", createdAt: d(0) }),
  ];
}
let store = load();
function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_KEY) || "null");
    if (Array.isArray(raw) && raw.length) return raw;
  } catch (e) { /* ignore */ }
  const fresh = seed();
  try { localStorage.setItem(LS_KEY, JSON.stringify(fresh)); } catch (e) { /* ignore */ }
  return fresh;
}
function persist() { try { localStorage.setItem(LS_KEY, JSON.stringify(store)); } catch (e) { /* ignore */ } }

// ---------- публичная страница КП (то, что открывает клиент по ссылке) ----------
const rich = (t = "") => esc(t).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
const paras = (t = "") => t.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean).map((p) => `<p>${rich(p).replace(/\n/g, "<br>")}</p>`).join("");
const LOGO_SVG = `<svg viewBox="0 0 156 92" width="132" aria-label="SPRT" role="img">
<g fill="#fff"><rect x="0" y="0" width="40" height="40" rx="9"/><rect x="46" y="0" width="40" height="40" rx="9"/><rect x="92" y="0" width="64" height="40" rx="9"/><rect x="23" y="46" width="40" height="40" rx="9"/><rect x="69" y="46" width="40" height="40" rx="9"/><rect x="115" y="46" width="41" height="40" rx="9"/></g>
<g fill="#6a1ff0" font-family="Open Sans,Arial,sans-serif" font-weight="500" font-size="26" text-anchor="middle"><text x="20" y="29">S</text><text x="66" y="29">P</text><text x="43" y="75">R</text><text x="89" y="75">T</text></g>
<g fill="#6a1ff0" font-family="Open Sans,Arial,sans-serif" font-weight="700" font-size="6.6" text-anchor="end"><text x="150" y="12">Надёжная</text><text x="150" y="20.5">поддержка</text><text x="150" y="29">Вашего</text><text x="150" y="37.5">бизнеса</text></g>
<path d="M148 58v8h-18m0 0 6-6m-6 6 6 6" stroke="#6a1ff0" stroke-width="3.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

export function buildClientHtml(kp) {
  const st = effectiveStatus(kp);
  const blocked = st === "expired" || st === "revoked";
  const t = totals(kp);
  const filled = kp.sheets.filter((x) => x.items.length);
  const sectionHtml = (x) => {
    const m = SHEET_TYPES[x.type].monthly;
    return `<section class="sec"><h2>${esc(sheetTitle(x))}${m ? ' <small>ежемесячно</small>' : ""}</h2>
<table><thead><tr><th>Наименование</th><th class="n">Кол-во</th><th class="n">Цена</th><th class="n">Скидка</th><th class="n">Сумма</th></tr></thead><tbody>${
      x.items.map((it) => `<tr><td>${esc(it.name || "—")}</td><td class="n">${esc(it.qty)}</td><td class="n">${money(it.price)}</td><td class="n">${it.discount ? esc(it.discount) + "%" : "—"}</td><td class="n">${money(itemSum(it))}${m ? "/мес." : ""}</td></tr>`).join("")
    }<tr class="hl"><td colspan="4">Итого: ${esc(sheetTitle(x).toLowerCase())}</td><td class="n">${money(sheetSum(x))}${m ? "/мес." : ""}</td></tr></tbody></table>${x.note ? `<div class="notes">${paras(x.note)}</div>` : ""}</section>`;
  };
  const body = filled.map(sectionHtml).join("") || '<div class="empty-all">Состав предложения пока не заполнен</div>';
  const totalRows = [
    t.once ? `<div class="row"><span>Итого разово</span><b>${money(t.once)}</b></div>` : "",
    t.monthly ? `<div class="row"><span>Ежемесячно</span><b>${money(t.monthly)}/мес.</b></div>` : "",
    t.once && t.monthly ? `<div class="row big"><span>Итого на старте</span><b>${money(t.start)}</b></div>` : "",
  ].join("");
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>КП №${kp.number} · СПРТ</title><style>
:root{--p:#6a1ff0;--lav:#dccffc;--zebra:#f8f6ff;--line:#e7e1f7;--text:#14122b;--muted:#6b6785}
*{box-sizing:border-box}body{margin:0;background:#eceaf3;color:var(--text);font-family:"Open Sans","Noto Sans","Segoe UI",Arial,sans-serif;-webkit-font-smoothing:antialiased;line-height:1.5}
.doc{max-width:860px;margin:22px auto;background:#fff;border-radius:6px;box-shadow:0 10px 30px rgba(40,20,90,.12);overflow:hidden}
.banner{background:var(--p);color:#fff;padding:22px 44px;display:flex;gap:22px;align-items:center;position:relative;overflow:hidden}
.banner:after,.banner:before{content:"";position:absolute;top:-30px;bottom:-30px;width:90px;background:rgba(255,255,255,.1);transform:skewX(-30deg);right:70px}
.banner:before{width:60px;right:150px;background:rgba(255,255,255,.07)}
.banner b{display:block;font-size:14px}.banner span{display:block;font-size:12px;opacity:.75}
.inner{padding:0 44px 28px}
.eyebrow{margin-top:26px;color:var(--p);font-weight:700;font-size:11px;letter-spacing:.03em}
h1{margin:6px 0 4px;font-size:30px;font-weight:800;letter-spacing:-.01em}
.sub{font-size:13px;margin-bottom:6px}.sub span{color:var(--muted)}
.sec{margin-top:26px}
h2{margin:0;font-size:20px;font-weight:800}h2 small{font-size:12px;font-weight:600;color:var(--p);margin-left:6px}
table{width:100%;border-collapse:collapse;margin:10px 0 8px;font-size:12.5px}
th{background:var(--p);color:#fff;text-align:left;padding:11px 12px;font-weight:700}
td{padding:11px 12px;border-bottom:1px solid var(--line)}tbody tr:nth-child(odd) td{background:var(--zebra)}
tr.hl td{background:var(--lav)!important;font-weight:700}.n{text-align:right;white-space:nowrap}th.n{text-align:right}
.notes p{margin:0 0 6px;font-size:11.5px;color:var(--muted)}
.total{margin-top:28px;background:var(--lav);border-radius:10px;padding:16px 20px;display:grid;gap:6px}
.total .row{display:flex;justify-content:space-between;gap:20px;font-size:14px}.total .big{font-size:19px;border-top:1px solid rgba(106,31,240,.25);padding-top:8px;margin-top:4px}
.total.empty{display:none}
.empty-all{margin:40px 0;text-align:center;color:var(--muted)}
.foot{margin-top:24px;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--muted)}
.timer{max-width:860px;margin:22px auto 0;background:var(--p);color:#fff;border-radius:10px;padding:14px 22px;display:flex;align-items:center;gap:18px;flex-wrap:wrap;justify-content:space-between;box-shadow:0 10px 30px rgba(40,20,90,.18)}
.timer .t-label{font-size:13px;opacity:.85}.timer .t-val{font-size:26px;font-weight:800;font-variant-numeric:tabular-nums;letter-spacing:.01em}.timer .t-sub{font-size:12px;opacity:.75}
.timer.warn{background:#d9480f}.timer.off{background:#6b6785}
.block{display:none;max-width:860px;margin:14px auto 0;padding:14px;border-radius:8px;background:#fff1f0;border:1px solid #ff6b6b;color:#b42318;font-weight:700;text-align:center}
.blocked .block{display:block}.blocked .doc{filter:grayscale(1);opacity:.45}
@media(max-width:640px){.banner,.inner{padding-left:18px;padding-right:18px}h1{font-size:23px}table{font-size:11.5px}th,td{padding:8px 6px}.banner:after,.banner:before{display:none}}
</style></head><body class="${blocked ? "blocked" : ""}">
<div class="timer" id="kp-timer"><div class="t-label">${blocked ? "Срок действия предложения" : "Предложение актуально ещё"}</div><div class="t-val" id="kp-timer-val">—</div><div class="t-sub">до ${fmtShort(new Date(kp.expiresAt).toISOString())}</div></div>
<div class="block">${st === "revoked" ? "Доступ к этому предложению отозван. Свяжитесь с менеджером." : "Срок действия предложения истёк. Свяжитесь с менеджером для актуализации."}</div>
<div class="doc"><div class="banner">${LOGO_SVG}<div><b>${esc(COMPANY.name)}</b><span>${esc(COMPANY.address)}</span><span>${esc(COMPANY.contacts)}</span></div></div>
<div class="inner">
<div class="eyebrow">КОММЕРЧЕСКОЕ ПРЕДЛОЖЕНИЕ №${kp.number}</div>
<h1>${esc(kp.client || "Коммерческое предложение")}</h1>
<div class="sub">${fmtLong(kp.date)}${kp.contact ? ` · <span>${esc(kp.contact)}</span>` : ""}</div>
<div class="sub"><span>Ваш менеджер:</span> <b>${esc(kp.manager)}</b> · ${esc(kp.managerPhone)}</div>
${body}
<div class="total ${filled.length ? "" : "empty"}">${totalRows}</div>
<div class="foot"><span>SPRT · ${esc(kp.client || "КП")} · ${fmtShort(kp.date)}</span><span>Действительно до ${fmtShort(new Date(kp.expiresAt).toISOString())}</span></div>
</div></div>
<script>(function(){var exp=${Number(kp.expiresAt) || 0},revoked=${kp.revoked ? "true" : "false"};
var box=document.getElementById("kp-timer"),val=document.getElementById("kp-timer-val");
function pad(n){return n<10?"0"+n:""+n}
function tick(){var d=exp-Date.now();
if(revoked||d<=0){document.body.classList.add("blocked");box.className="timer off";box.querySelector(".t-label").textContent=revoked?"Доступ отозван":"Срок действия предложения";val.textContent=revoked?"—":"истёк";return}
var days=Math.floor(d/864e5),h=Math.floor(d%864e5/36e5),m=Math.floor(d%36e5/6e4),s=Math.floor(d%6e4/1e3);
val.textContent=(days?days+" д ":"")+pad(h)+":"+pad(m)+":"+pad(s);
if(d<864e5)box.className="timer warn";setTimeout(tick,1000)}
tick()})();<\/script></body></html>`;
}

// ---------- UI ----------
let current = null; // редактируемое КП
let filter = "all";
const root = () => $("#kp-view");

function renderList() {
  const el = root(); if (!el) return;
  const stats = { all: store.length };
  for (const k of store) { const s = effectiveStatus(k); stats[s] = (stats[s] || 0) + 1; }
  const list = store.filter((k) => filter === "all" || effectiveStatus(k) === filter).sort((a, b) => b.number - a.number);
  const chip = (id, label) => `<button type="button" class="kp-chip ${filter === id ? "active" : ""}" data-filter="${id}">${label} <span>${stats[id] || 0}</span></button>`;
  el.innerHTML = `
  <div class="kp-wrap">
    <div class="kp-head">
      <div><h3>Коммерческие предложения</h3><p class="muted">КП открывается клиенту по ссылке: уникальный адрес, срок действия, отзыв. Цены пока демо.</p></div>
      <button type="button" class="btn primary" data-act="new">＋ Создать КП</button>
    </div>
    <div class="kp-chips">${chip("all", "Все")}${chip("draft", "Черновики")}${chip("sent", "Отправлены")}${chip("viewed", "Просмотрены")}${chip("expired", "Истекли")}${chip("revoked", "Отозваны")}</div>
    <div class="kp-grid">${list.map(cardHtml).join("") || '<div class="kp-empty">Нет КП в этом разделе</div>'}</div>
  </div>`;
}
function cardHtml(kp) {
  const st = effectiveStatus(kp); const s = STATUS[st]; const t = totals(kp);
  const left = kp.expiresAt ? Math.ceil((kp.expiresAt - Date.now()) / 864e5) : null;
  const exp = st === "expired" ? "срок истёк" : left !== null ? `ещё ${left} дн.` : "";
  const kinds = kp.sheets.filter((x) => x.items.length).map((x) => SHEET_TYPES[x.type].icon + " " + sheetTitle(x)).join(" · ") || "состав не заполнен";
  return `<div class="kp-card" data-id="${kp.id}">
    <div class="kp-card-top"><span class="kp-num">№${kp.number}</span><span class="kp-badge ${s.cls}">${s.label}</span></div>
    <div class="kp-client">${esc(kp.client || "Без названия")}</div>
    <div class="kp-sub">${esc(kp.contact || "контакт не указан")}</div>
    <div class="kp-sub">${esc(kinds)}</div>
    <div class="kp-sums"><div><small>Разово</small><b>${rub(t.once)}</b></div><div><small>В месяц</small><b>${rub(t.monthly)}</b></div></div>
    <div class="kp-meta"><span>👁 ${kp.views}</span><span>до ${fmtDate(kp.expiresAt)}</span><span>${exp}</span></div>
    <div class="kp-card-actions">
      <button type="button" class="btn toggle" data-act="edit" data-id="${kp.id}">Открыть</button>
      <button type="button" class="btn toggle" data-act="copy" data-id="${kp.id}" ${st === "revoked" ? "disabled" : ""}>🔗 Ссылка</button>
    </div></div>`;
}
const linkOf = (kp) => `${location.origin}${location.pathname.replace(/[^/]*$/, "")}?kp=${kp.token}`;

function sheetEditor(s) {
  const T = SHEET_TYPES[s.type];
  return `<div class="kp-sheet" data-sheet="${s.id}">
    <div class="kp-sheet-head"><b>${T.icon} ${esc(sheetTitle(s))}${T.monthly ? ' <span class="muted kp-tag">ежемесячно</span>' : ""}</b>
      <span class="kp-sheet-sum">${money(sheetSum(s))}${T.monthly ? "/мес." : ""}</span></div>
    ${s.type === "services" ? `<label class="kp-check"><input type="checkbox" data-impl ${s.impl ? "checked" : ""}/> Внедрение <span class="muted">— заголовок станет «Внедрение» вместо «Услуги»</span></label>` : ""}
    <div class="kp-rows">
      ${s.items.length ? '<div class="kp-trow kp-trow-head"><span>Наименование</span><span>Кол-во</span><span>Цена, ₽</span><span>Скидка %</span><span></span></div>' : ""}
      ${s.items.map((it) => `<div class="kp-trow" data-item="${it.id}">
        <input class="kp-in" data-f="name" value="${esc(it.name)}" placeholder="Наименование" />
        <input class="kp-in num" data-f="qty" type="number" min="0" step="any" value="${it.qty}" />
        <input class="kp-in num" data-f="price" type="number" min="0" step="any" value="${it.price}" />
        <input class="kp-in num" data-f="discount" type="number" min="0" max="100" step="any" value="${it.discount}" />
        <button type="button" class="kp-del" data-act="row-del" title="Удалить позицию">✕</button></div>`).join("") || '<div class="kp-hint">Пока пусто. Раздел не попадёт в КП, пока в нём нет позиций. Позже здесь будет выбор из прайса.</div>'}
      <button type="button" class="btn toggle kp-addrow" data-act="row-add">＋ Добавить позицию</button>
    </div>
    ${s.items.length ? `<label class="field"><span>Примечание под таблицей (необязательно)</span><textarea class="kp-in" rows="2" data-s="note">${esc(s.note)}</textarea></label>` : ""}
  </div>`;
}

function renderEditor() {
  const el = root(); const kp = current; if (!el || !kp) return;
  const st = effectiveStatus(kp);
  const expDays = kp.expiresAt ? Math.max(0, Math.round((kp.expiresAt - Date.now()) / 864e5)) : 14;
  el.innerHTML = `
  <div class="kp-wrap kp-editor">
    <div class="kp-head">
      <div><button type="button" class="btn toggle" data-act="back">‹ К списку</button></div>
      <div class="kp-head-actions">
        <span class="kp-badge ${STATUS[st].cls}">${STATUS[st].label}</span>
        <button type="button" class="btn toggle" data-act="preview-full">⤢ Открыть как клиент</button>
      </div>
    </div>
    <div class="kp-cols">
      <div class="kp-form">
        <div class="kp-block">
          <h4>КП №${kp.number}</h4>
          <label class="field"><span>Клиент / заведение</span><input class="kp-in" data-m="client" value="${esc(kp.client)}" placeholder="Название заведения / компании" /></label>
          <div class="kp-two">
            <label class="field"><span>Контактное лицо</span><input class="kp-in" data-m="contact" value="${esc(kp.contact)}" placeholder="Имя, должность" /></label>
            <label class="field"><span>Дата КП</span><input class="kp-in" type="date" data-m="date" value="${esc(kp.date)}" /></label>
          </div>
          <div class="kp-two">
            <label class="field"><span>Менеджер</span><input class="kp-in" data-m="manager" value="${esc(kp.manager)}" /></label>
            <label class="field"><span>Телефон менеджера</span><input class="kp-in" data-m="managerPhone" value="${esc(kp.managerPhone)}" /></label>
          </div>
        </div>
        <div class="kp-block">
          <h4>Состав КП</h4>
          ${kp.sheets.map((x) => sheetEditor(x)).join("")}
          <div class="kp-totalbar" id="kp-totalbar"></div>
        </div>
        <div class="kp-block kp-access">
          <h4>🔐 Доступ по ссылке</h4>
          <div class="kp-link"><input class="kp-in" readonly id="kp-link-input" value="${esc(linkOf(kp))}" /><button type="button" class="btn primary" data-act="copy" data-id="${kp.id}">Копировать</button></div>
          <label class="field"><span>Срок актуальности КП, дней от сегодня (клиент видит таймер до окончания)</span><input class="kp-in" type="number" min="1" max="365" id="kp-exp-days" value="${expDays}" /></label>
          <div class="kp-access-actions">
            <button type="button" class="btn primary" data-act="send">Отметить отправленным</button>
            <button type="button" class="btn toggle" data-act="regen">Выпустить новую ссылку</button>
            ${kp.revoked
              ? '<button type="button" class="btn toggle" data-act="restore">Вернуть доступ</button>'
              : '<button type="button" class="btn toggle danger" data-act="revoke">Отозвать доступ</button>'}
          </div>
          <p class="muted kp-fine">Прототип: ссылка открывается только в этом же браузере (данные в localStorage). Проверка токена и срока на сервере — следующий этап.</p>
        </div>
      </div>
      <div class="kp-preview">
        <div class="kp-preview-bar"><b>Так увидит клиент</b><span class="muted">обновляется сразу</span></div>
        <iframe id="kp-preview-frame" title="Предпросмотр КП"></iframe>
      </div>
    </div>
  </div>`;
  refreshPreview();
}
function refreshTotals() {
  const t = totals(current); const bar = $("#kp-totalbar");
  if (bar) bar.innerHTML = `<span>Разово <b>${money(t.once)}</b></span><span>В месяц <b>${money(t.monthly)}</b></span><span>На старте <b>${money(t.start)}</b></span>`;
  document.querySelectorAll(".kp-sheet").forEach((el) => {
    const s = current.sheets.find((x) => x.id === el.dataset.sheet); if (!s) return;
    const sum = el.querySelector(".kp-sheet-sum"); if (sum) sum.textContent = money(sheetSum(s)) + (SHEET_TYPES[s.type].monthly ? "/мес." : "");
  });
}
function refreshPreview() {
  const f = $("#kp-preview-frame"); if (f && current) f.srcdoc = buildClientHtml(current);
  if (current) refreshTotals();
}

// ---------- события ----------
let previewTimer = 0;
const schedulePreview = () => { clearTimeout(previewTimer); previewTimer = setTimeout(refreshPreview, 150); };
function toast(msg) {
  let t = $("#kp-toast");
  if (!t) { t = document.createElement("div"); t.id = "kp-toast"; document.body.appendChild(t); }
  t.textContent = msg; t.classList.add("show"); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 2200);
}
async function copyLink(kp) {
  const link = linkOf(kp);
  try { await navigator.clipboard.writeText(link); toast("Ссылка скопирована"); }
  catch (e) { const i = $("#kp-link-input"); if (i) { i.select(); document.execCommand("copy"); toast("Ссылка скопирована"); } else toast(link); }
}
const sheetOf = (el) => current?.sheets.find((s) => s.id === el.closest(".kp-sheet")?.dataset.sheet);
function onClick(e) {
  const b = e.target.closest("[data-act],[data-filter],.kp-card"); if (!b) return;
  if (b.dataset.filter) { filter = b.dataset.filter; return renderList(); }
  const act = b.dataset.act; const id = b.dataset.id || b.closest(".kp-card")?.dataset.id;
  if (!act && b.classList.contains("kp-card")) { current = store.find((k) => k.id === b.dataset.id); return renderEditor(); }
  const kp = id ? store.find((k) => k.id === id) : current;
  const redraw = (fn) => { const y = window.scrollY; fn(); persist(); renderEditor(); window.scrollTo(0, y); };
  switch (act) {
    case "new": { const n = Math.max(1000, ...store.map((k) => k.number)) + 1; current = demoKp({ number: n }); store.push(current); persist(); return renderEditor(); }
    case "edit": current = kp; return renderEditor();
    case "back": persist(); current = null; return renderList();
    case "copy": return kp && copyLink(kp);
    case "row-add": { const s = sheetOf(b); return redraw(() => s.items.push(item("", 1, 0))); }
    case "row-del": { const s = sheetOf(b); const rid = b.closest(".kp-trow").dataset.item; return redraw(() => { s.items = s.items.filter((x) => x.id !== rid); }); }
    case "send": current.status = "sent"; persist(); toast("Отмечено как отправленное"); return renderEditor();
    case "regen": current.token = token(); current.revoked = false; persist(); toast("Новая ссылка выпущена, старая не работает"); return renderEditor();
    case "revoke": current.revoked = true; persist(); toast("Доступ отозван"); return renderEditor();
    case "restore": current.revoked = false; persist(); toast("Доступ возвращён"); return renderEditor();
    case "preview-full": { const w = window.open("", "_blank"); if (w) { w.document.write(buildClientHtml(current)); w.document.close(); } return; }
    default:
  }
}
function onInput(e) {
  if (!current) return;
  const t = e.target;
  if (t.dataset.m) current[t.dataset.m] = t.value;
  else if (t.dataset.s) { const s = sheetOf(t); if (!s) return; s[t.dataset.s] = t.value; }
  else if (t.dataset.f) {
    const s = sheetOf(t); const it = s.items.find((x) => x.id === t.closest(".kp-trow").dataset.item);
    it[t.dataset.f] = t.dataset.f === "name" ? t.value : Math.max(0, Number(t.value) || 0);
  } else if (t.id === "kp-exp-days") current.expiresAt = Date.now() + Math.max(1, Number(t.value) || 1) * 864e5;
  else return;
  persist(); schedulePreview();
}
function onChange(e) {
  const t = e.target;
  if (t.dataset?.impl !== undefined && current) {
    const s = sheetOf(t); if (!s) return;
    s.impl = t.checked; persist();
    const y = window.scrollY; renderEditor(); window.scrollTo(0, y);
  }
}


// ---------- страница клиента по ссылке ?kp=TOKEN (прототип: данные из localStorage) ----------
const shell = (title, body) => `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${title}</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#03202F;color:#eaf6fa;font-family:Manrope,"Segoe UI",Arial,sans-serif}
.box{max-width:380px;width:calc(100% - 32px);background:#0a2f43;border:1px solid #16475f;border-radius:18px;padding:28px;text-align:center}
h1{font-size:19px;margin:0 0 8px}p{color:#8fb0bf;font-size:14px;margin:0 0 16px}
input{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #16475f;background:#03202F;color:#eaf6fa;font-size:18px;text-align:center;letter-spacing:.2em;margin-bottom:12px}
button{width:100%;padding:12px;border:0;border-radius:12px;font:700 14px inherit;font-family:inherit;background:linear-gradient(90deg,#1CDBE5,#2d7ddc);color:#03202F;cursor:pointer}
.err{color:#ff8b8b;min-height:18px;font-size:13px;margin-bottom:8px}</style></head><body>${body}</body></html>`;
export function renderClientPage(tk) {
  const kp = store.find((k) => k.token === tk);
  const write = (html) => { document.open(); document.write(html); document.close(); };
  if (!kp) return write(shell("КП недоступно", '<div class="box"><h1>Ссылка недействительна</h1><p>Предложение не найдено или ссылка была заменена. Запросите новую у менеджера.</p></div>'));
  const show = () => {
    if (!kp.counted) { kp.counted = {}; }
    if (!kp.counted[sessionStorage.getItem("kp_sid") || (sessionStorage.setItem("kp_sid", uid()), sessionStorage.getItem("kp_sid"))]) {
      kp.counted[sessionStorage.getItem("kp_sid")] = 1; kp.views = (kp.views || 0) + 1; if (kp.status === "sent") kp.status = "viewed"; persist();
    }
    write(buildClientHtml(kp));
  };
  show();
}

// ---------- переключатель вкладок «График / КП» ----------
const VIEWS = {
  schedule: { title: "График работы" },
  kp: { title: "Коммерческие предложения" },
  invoices: { title: "Счета", ico: "🧾" },
  card: { title: "Карта SPRT" },
};
// Доступ к новым вкладкам (КП, Счета, Карта SPRT): только по роли из config.json → kp.roles.
// «График работы» доступен всем. Это ограничение интерфейса; серверную проверку добавим вместе с бэкендом КП.
let kpRoles = [];
let apiBase = "/api/sprt-chart";
let hasAccess = false;
function computeAccess() {
  const roles = window.__sprtAuth?.roles;
  const ids = Array.isArray(roles) ? roles.map((r) => String(r?.id ?? r).trim()) : [];
  return kpRoles.some((r) => ids.includes(String(r)));
}
function applyAccess() {
  const ok = computeAccess();
  if (ok === hasAccess && document.body.dataset.kpAccess !== undefined) return;
  hasAccess = ok;
  document.body.dataset.kpAccess = ok ? "1" : "0";
  document.querySelectorAll('[data-view-tab]:not([data-view-tab="schedule"])').forEach((b) => b.classList.toggle("hidden", !ok));
  $(".view-tabs-wrap")?.classList.toggle("hidden", !ok);
  if (!ok && document.body.classList.contains("view-kp")) setView("schedule", false);
}

function setView(view, persistView = true) {
  const main = $("#main-screen"); if (!main) return;
  if (!VIEWS[view] || (view !== "schedule" && !hasAccess)) view = "schedule";
  document.body.classList.toggle("view-kp", view !== "schedule");
  $("#kp-view")?.classList.toggle("hidden", view !== "kp");
  $("#stub-view")?.classList.add("hidden");
  let iv = $("#invoices-view");
  if (!iv) { iv = document.createElement("div"); iv.id = "invoices-view"; iv.className = "hidden"; $("#kp-view")?.after(iv); }
  iv.classList.toggle("hidden", view !== "invoices");
  if (view === "invoices") import("./invoices-tab.js?v=1").then((m) => m.openInvoices(iv, { apiBase, getToken: () => window.__sprtAuth?.sessionToken }));
  else import("./invoices-tab.js?v=1").then((m) => m.closeInvoices());
  let mv = $("#map-view");
  if (!mv) { mv = document.createElement("div"); mv.id = "map-view"; mv.className = "hidden"; $("#kp-view")?.after(mv); }
  mv.classList.toggle("hidden", view !== "card");
  if (view === "card") import("./map-tab.js?v=4").then((m) => m.openMap(mv, { apiBase, getToken: () => window.__sprtAuth?.sessionToken }));
  else import("./map-tab.js?v=4").then((m) => m.closeMap());
  document.querySelectorAll("[data-view-tab]").forEach((b) => b.classList.toggle("active", b.dataset.viewTab === view));
  const title = $("#main-title"); if (title) title.textContent = VIEWS[view].title;
  if (VIEWS[view].ico) { $("#stub-ico").textContent = VIEWS[view].ico; $("#stub-title").textContent = VIEWS[view].title; }
  if (persistView) { try { sessionStorage.setItem("sprt_view", view); } catch (e) { /* ignore */ } }
  if (view === "kp") { current ? renderEditor() : renderList(); }
}

function init() {
  const kv = root(); if (!kv) return;
  if (new URLSearchParams(location.search).has("kp")) return;
  kv.addEventListener("click", onClick);
  kv.addEventListener("input", onInput);
  kv.addEventListener("change", onChange);
  document.querySelectorAll("[data-view-tab]").forEach((b) => b.addEventListener("click", () => setView(b.dataset.viewTab)));
  document.querySelectorAll("[data-tabs-scroll]").forEach((b) => b.addEventListener("click", () => $(".view-tabs")?.scrollBy({ left: 160 * Number(b.dataset.tabsScroll), behavior: "smooth" })));
  const nameSrc = $("#profile-user-name"), nameDst = $("#top-user-name");
  if (nameSrc && nameDst) {
    const sync = () => { nameDst.textContent = nameSrc.textContent.trim() === "—" ? "" : nameSrc.textContent.trim(); };
    new MutationObserver(sync).observe(nameSrc, { childList: true, characterData: true, subtree: true }); sync();
  }
  $(".view-tabs-wrap")?.classList.add("hidden"); // пока роли не известны — скрыто
  fetch("config.json", { cache: "no-store" }).then((r) => r.json()).then((cfg) => { kpRoles = (cfg && cfg.kp && cfg.kp.roles) || []; apiBase = (cfg && cfg.api && cfg.api.baseUrl) || apiBase; }).catch(() => {}).finally(() => {
    applyAccess();
    setInterval(() => { applyAccess(); if (hasAccess && !restored) restore(); }, 700);
  });
  let restored = false;
  const restore = () => { restored = true; let v = "schedule"; try { v = sessionStorage.getItem("sprt_view") || "schedule"; } catch (e) { /* ignore */ } setView(v); };
  setView("schedule", false);
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();

// TODO (бэкенд): kp.list / kp.save / kp.publish / kp.revoke в n8n-API; публичная страница /kp/#token
// отдаётся сервером с проверкой токена, срока и PIN, ведёт счётчик просмотров; цены — из каталогов Pyrus/прайса.

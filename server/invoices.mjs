// Вкладка «Счета»: клиенты берём из реестра Pyrus (форма «Ресторан»: UID, название, дилер, менеджер), счета по UID — из партнёрского кабинета iiko
// через server/pp-iiko.mjs. Обход делается в фоне (первичная загрузка + ночью), результат хранится снимком в SQLite и отдаётся мгновенно.
// Только чтение: в Pyrus и в кабинет iiko ничего не пишется. PDF скачивается по запросу и нигде не сохраняется.
import portalConfig from '../config.json' with { type: 'json' };
import { findSession } from './sessions.mjs';

const META_KEY = 'invoices_meta';
const CLIENTS_KEY = 'invoices_clients_kv';
const SNAPSHOT_VERSION = 2;
const NIGHT_HOUR = 3;
const LOCAL_OFFSET_MS = 4 * 3600_000;
const MANUAL_COOLDOWN_MS = 60_000;
const RETRY_MS = 10 * 60_000;
const REGISTER_LIMIT = 10_000;
const STOP_CODES = new Set(['PP_PAUSED', 'PP_HTTP', 'PP_AUTH_FAILED', 'PP_NOT_CONFIGURED', 'PP_NETWORK', 'PP_LOGIN_PAGE', 'PP_REDIRECTS', 'PP_FOREIGN_HOST']);

const DEFAULTS = { form: 1436667, fields: { uid: 59, name: 60, dealer: 62, manager: 78 }, dealers: [], monthsBack: 12, refreshHours: 4 };
const ACTIVE_DAYS = 62; // «живыми» считаем заведения со счетами за последние ~2 месяца
const settings = () => ({ ...DEFAULTS, ...(portalConfig.kp?.invoices || {}), fields: { ...DEFAULTS.fields, ...(portalConfig.kp?.invoices?.fields || {}) } });

const respond = (status, body) => ({ status, body });
const error = (status, code, message) => respond(status, { ok: false, error: { code, message } });
const norm = value => String(value ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();

// Значение поля Pyrus → строка (текст, выбор, справочник).
export function textValue(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(textValue).filter(Boolean).join(', ');
  if (Array.isArray(value.choice_names)) return value.choice_names.map(textValue).filter(Boolean).join(', ');
  if (Array.isArray(value.values)) return textValue(value.values[0]);
  for (const key of ['text', 'name', 'value']) if (value[key] != null) return textValue(value[key]);
  return '';
}

// Статус из кабинета → paid | unpaid | cancelled | other.
export function statusKind(raw) {
  const text = norm(raw);
  if (/отмен|аннулир|удален/.test(text)) return 'cancelled';
  if (/не\s*оплач|неоплач|ожида|к оплате|выстав|просроч|частичн/.test(text)) return 'unpaid';
  if (/оплач/.test(text)) return 'paid';
  return 'other';
}

// Тип решения по суффиксу номера счёта: «-лс» / «-лсп» — SaaS, «-лк» — Cloud.
export function solutionKind(number) {
  const text = norm(number);
  if (/-лс(?:п)?(?![а-я0-9])/.test(text)) return 'saas';
  if (/-лк(?![а-я0-9])/.test(text)) return 'cloud';
  return 'other';
}

const compactInvoice = invoice => ({
  id: invoice.invoiceId, n: invoice.number, d: invoice.issuedAt, due: invoice.dueAt,
  s: invoice.status, k: statusKind(invoice.status), t: solutionKind(invoice.number), a: invoice.amount ?? 0,
  desc: String(invoice.description || '').slice(0, 200),
});

const monthKey = date => (date ? date.slice(0, 7) : null);
const round2 = value => Math.round(value * 100) / 100;

// Агрегаты дашборда по снимку и фильтрам { from, to, manager, dealer, search } (даты YYYY-MM-DD по дате выставления).
export function summarize(snapshot, filter = {}, today = new Date().toISOString().slice(0, 10)) {
  const clients = snapshot?.clients || [];
  const search = norm(filter.search);
  const inRange = invoice => (!filter.from || (invoice.d && invoice.d >= filter.from)) && (!filter.to || (invoice.d && invoice.d <= filter.to));
  const kpi = { total: 0, clients: 0, saasSum: 0, cloudSum: 0, saasShare: 0, paid: { sum: 0, count: 0 }, unpaid: { sum: 0, count: 0 }, cancelled: { sum: 0, count: 0 }, overdue: { sum: 0, count: 0 } };
  const status = new Map();
  const trend = new Map();
  const rows = [];
  for (const client of clients) {
    if (filter.manager && client.manager !== filter.manager) continue;
    if (filter.dealer && client.dealer !== filter.dealer) continue;
    if (search && !norm(client.name).includes(search) && !norm(client.uid).includes(search)) continue;
    const invoices = (client.invoices || []).filter(inRange);
    if (!invoices.length) continue;
    const row = { uid: client.uid, name: client.name, manager: client.manager, dealer: client.dealer, count: 0, sum: 0, paid: 0, unpaid: 0, overdue: 0, last: null };
    for (const invoice of invoices) {
      kpi.total += 1; row.count += 1;
      const entry = status.get(invoice.k) || { kind: invoice.k, count: 0, sum: 0 };
      entry.count += 1; entry.sum += invoice.a; status.set(invoice.k, entry);
      if (invoice.k === 'cancelled') { kpi.cancelled.count += 1; kpi.cancelled.sum += invoice.a; continue; }
      row.sum += invoice.a;
      if (invoice.t === 'saas') kpi.saasSum += invoice.a; else if (invoice.t === 'cloud') kpi.cloudSum += invoice.a;
      if (invoice.k === 'paid') { kpi.paid.count += 1; kpi.paid.sum += invoice.a; row.paid += invoice.a; }
      if (invoice.k === 'unpaid') {
        kpi.unpaid.count += 1; kpi.unpaid.sum += invoice.a; row.unpaid += invoice.a;
        if (invoice.due && invoice.due < today) { kpi.overdue.count += 1; kpi.overdue.sum += invoice.a; row.overdue += invoice.a; }
      }
      const month = monthKey(invoice.d);
      if (month) {
        const point = trend.get(month) || { month, issued: 0, paid: 0 };
        point.issued += invoice.a; if (invoice.k === 'paid') point.paid += invoice.a; trend.set(month, point);
      }
      if (invoice.d && (!row.last || invoice.d > row.last)) row.last = invoice.d;
    }
    rows.push(row);
  }
  kpi.clients = rows.length;
  const solutionTotal = kpi.saasSum + kpi.cloudSum;
  kpi.saasShare = solutionTotal ? Math.round((kpi.saasSum / solutionTotal) * 1000) / 10 : 0;
  for (const part of [kpi.paid, kpi.unpaid, kpi.cancelled, kpi.overdue]) part.sum = round2(part.sum);
  kpi.saasSum = round2(kpi.saasSum); kpi.cloudSum = round2(kpi.cloudSum);
  rows.forEach(row => { row.sum = round2(row.sum); row.paid = round2(row.paid); row.unpaid = round2(row.unpaid); row.overdue = round2(row.overdue); });
  rows.sort((a, b) => b.unpaid - a.unpaid || b.sum - a.sum || a.name.localeCompare(b.name, 'ru'));
  const distinct = field => [...new Set(clients.map(client => client[field]).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ru'));
  return {
    kpi,
    status: [...status.values()].map(entry => ({ ...entry, sum: round2(entry.sum) })),
    trend: [...trend.values()].sort((a, b) => a.month.localeCompare(b.month)).map(point => ({ month: point.month, issued: round2(point.issued), paid: round2(point.paid) })),
    clients: rows,
    managers: distinct('manager'),
    dealers: distinct('dealer'),
  };
}

// Лёгкое обновление трогает только заведения, где счета ещё могут меняться; полностью оплаченные старые ждут ночного обхода.
export function isActiveClient(client, today) {
  if (!client || !client.ok || !Array.isArray(client.invoices)) return true; // данных ещё нет или прошлая попытка не удалась
  const border = new Date(Date.parse(today) - ACTIVE_DAYS * 86_400_000).toISOString().slice(0, 10);
  return client.invoices.some(invoice => (invoice.k !== 'paid' && invoice.k !== 'cancelled') || !invoice.d || invoice.d >= border);
}

// Хранилище на ключах state (JSON): для тестов и как запасной вариант; боевое — createInvoiceStore (таблицы SQLite) в database.mjs.
export function kvStore(db) {
  return {
    load: () => ({ meta: db.read(META_KEY), clients: Object.values(db.read(CLIENTS_KEY) || {}) }),
    saveClient(client) { const all = db.read(CLIENTS_KEY) || {}; all[client.uid] = client; db.write(CLIENTS_KEY, all); },
    removeClients(keep) { const all = db.read(CLIENTS_KEY) || {}; for (const uid of Object.keys(all)) if (!keep.has(uid)) delete all[uid]; db.write(CLIENTS_KEY, all); },
    saveMeta: meta => db.write(META_KEY, meta),
  };
}

export function createInvoices({ db, store = db?.invoiceStore || kvStore(db), pyrus, pp, sync, now = Date.now, delayMs = 400, today = () => new Date(now()).toISOString().slice(0, 10) }) {
  // Память держит копию того, что лежит в БД: вкладка читает мгновенно, а каждое заведение записывается в БД сразу после получения.
  const loaded = store.load();
  let meta = loaded.meta?.version === SNAPSHOT_VERSION ? loaded.meta : { version: SNAPSHOT_VERSION };
  if (loaded.meta && loaded.meta.version !== SNAPSHOT_VERSION) store.removeClients(new Set());
  const clients = new Map((loaded.meta && loaded.meta.version !== SNAPSHOT_VERSION ? [] : loaded.clients).map(client => [client.uid, client]));
  let refreshing = null;
  let progress = null;
  let lastError = null;
  let lastManual = 0;
  let lastAttempt = 0;

  const localDay = ms => new Date(ms + LOCAL_OFFSET_MS).toISOString().slice(0, 10);
  const localHour = ms => new Date(ms + LOCAL_OFFSET_MS).getUTCHours();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const saveMeta = () => store.saveMeta(meta);
  const cutoffDate = () => { const date = new Date(now() + LOCAL_OFFSET_MS); date.setUTCMonth(date.getUTCMonth() - (Number(settings().monthsBack) || 12)); return date.toISOString().slice(0, 10); };
  const snapshot = () => ({ clients: [...clients.values()] });

  async function readClients() {
    const cfg = settings();
    const ids = Object.values(cfg.fields).join(',');
    const register = await pyrus('GET', `/v4/forms/${cfg.form}/register?field_ids=${ids}&include_archived=n&item_count=${REGISTER_LIMIT}`);
    const dealers = new Set((cfg.dealers || []).map(norm));
    const seen = new Set();
    const list = [];
    for (const task of Array.isArray(register?.tasks) ? register.tasks : []) {
      const byId = new Map((task.fields || []).map(field => [Number(field.id), field.value]));
      const uid = textValue(byId.get(Number(cfg.fields.uid)));
      if (!uid || seen.has(uid)) continue;
      const dealer = textValue(byId.get(Number(cfg.fields.dealer)));
      if (dealers.size && !dealers.has(norm(dealer))) continue;
      seen.add(uid);
      list.push({ uid, name: textValue(byId.get(Number(cfg.fields.name))) || uid, manager: textValue(byId.get(Number(cfg.fields.manager))), dealer });
    }
    return list;
  }

  // Обход заведений. Каждое сохраняется в БД сразу; при сбое кабинета обход останавливается, а уже сохранённое остаётся.
  // Прерванный первичный/полный обход продолжается с того места, где остановился (по метке pending.startedAt и updatedAt заведения).
  async function collect(light) {
    const list = await readClients();
    const cutoff = cutoffDate();
    const resumeFrom = !light && meta.pending && !meta.pending.light ? meta.pending.startedAt : null;
    meta.pending = { startedAt: resumeFrom ?? now(), light };
    saveMeta();
    progress = { done: 0, total: list.length };
    let stopped = null;
    for (const client of list) {
      const previous = clients.get(client.uid);
      const skip = (resumeFrom && previous?.updatedAt >= resumeFrom) || (light && previous && !isActiveClient(previous, today()));
      if (skip) {
        if (previous.name !== client.name || previous.manager !== client.manager || previous.dealer !== client.dealer) { // имя и менеджер из Pyrus обновляем без обращения в кабинет
          const updated = { ...previous, name: client.name, manager: client.manager, dealer: client.dealer };
          clients.set(client.uid, updated); store.saveClient(updated);
        }
        progress.done += 1; continue;
      }
      let entry;
      try {
        const clientId = await pp.clientIdByUid(client.uid);
        const invoices = (await pp.fetchInvoices(clientId)).filter(invoice => !invoice.issuedAt || invoice.issuedAt >= cutoff).map(compactInvoice);
        entry = { ...client, clientId, ok: true, invoices, updatedAt: now() };
      } catch (e) {
        if (STOP_CODES.has(e.code)) { stopped = e; break; }
        entry = { ...client, ok: false, reason: e.code || 'ERROR', invoices: [], updatedAt: now() };
      }
      clients.set(client.uid, entry); store.saveClient(entry);
      progress.done += 1;
      await sleep(delayMs);
    }
    return { list, stopped };
  }

  // refresh(): полный обход; refresh(true): лёгкий (только заведения, где счета могут меняться). Пока не было ни одного полного обхода — всегда полный.
  function refresh(light = false) {
    if (refreshing) return refreshing;
    lastAttempt = now();
    const isLight = light && Boolean(meta.at);
    refreshing = collect(isLight).then(({ list, stopped }) => {
      if (stopped) {
        meta.partial = true; // pending остаётся: следующий запуск продолжит
        lastError = { code: stopped.code, message: stopped.message };
        console.error('Обновление счетов прервано:', stopped.code);
      } else {
        if (!isLight) { // полный обход: заведения, которых больше нет в Pyrus, убираем
          const keep = new Set(list.map(client => client.uid));
          store.removeClients(keep);
          for (const uid of [...clients.keys()]) if (!keep.has(uid)) clients.delete(uid);
          meta.fullAt = now();
        }
        meta.at = now(); meta.partial = false; meta.pending = null;
        lastError = clients.size ? null : { code: 'NO_DATA', message: 'В реестре Pyrus нет заведений с UID' };
      }
      saveMeta();
    }).catch(e => {
      lastError = { code: e.code || 'INVOICES_FAILED', message: 'Не удалось получить клиентов из Pyrus' + (e.status ? ' (HTTP ' + e.status + ')' : '') };
      console.error('Обновление счетов не удалось:', e.message);
    }).finally(() => { refreshing = null; progress = null; });
    return refreshing;
  }

  // После записи в Pyrus обновляем кэш одного заведения (по UID), не трогая остальных; заведения нет в БД — ничего не делаем.
  async function refreshClient(uid) {
    const client = clients.get(String(uid ?? '').trim());
    if (!client) return false;
    const clientId = await pp.clientIdByUid(client.uid);
    const invoices = (await pp.fetchInvoices(clientId)).filter(invoice => !invoice.issuedAt || invoice.issuedAt >= cutoffDate()).map(compactInvoice);
    const updated = { ...client, clientId, ok: true, invoices, updatedAt: now() };
    delete updated.reason;
    clients.set(updated.uid, updated); store.saveClient(updated);
    return true;
  }

  const meta_ = () => {
    const all = [...clients.values()];
    const lastUpdate = all.reduce((max, client) => Math.max(max, client.updatedAt || 0), 0);
    return {
      loaded: all.length > 0, initial: !meta.at, partial: Boolean(meta.partial), refreshHours: Number(settings().refreshHours) || 4,
      updatedAt: meta.at || lastUpdate ? new Date(meta.at || lastUpdate).toISOString() : null,
      refreshing: Boolean(refreshing), progress, lastError,
      clientsTotal: all.length, notFound: all.filter(client => client.reason === 'PP_CLIENT_NOT_FOUND').length,
      defaultFrom: (() => { const date = new Date(now() + LOCAL_OFFSET_MS); date.setUTCMonth(date.getUTCMonth() - 12); return date.toISOString().slice(0, 10); })(),
    };
  };

  const authorize = (request, sessions) => {
    const session = findSession(sessions, request.headers);
    if (!session) return error(401, 'UNAUTHORIZED', 'Нет сессии или она истекла');
    const allowed = (portalConfig.kp?.roles || []).map(Number);
    const roles = (session.roles || []).map(role => Number(role?.id ?? role));
    return allowed.some(role => roles.includes(role)) ? null : error(403, 'FORBIDDEN', 'Нет доступа');
  };

  const summary = filter => ({ ...summarize(snapshot(), filter, today()), meta: meta_() });

  const findInvoice = id => {
    for (const client of clients.values()) {
      const invoice = (client.invoices || []).find(item => item.id === String(id));
      if (invoice) return { client, invoice };
    }
    return null;
  };

  return {
    refresh, refreshClient, meta: meta_,
    summary,
    // Расписание: первичный обход (и продолжение прерванного); полный обход раз в сутки после 03:00 (UTC+4); лёгкое обновление каждые refreshHours часов (по умолчанию 4).
    tick() {
      const t = now();
      if (refreshing || t - lastAttempt < RETRY_MS) return;
      if (!meta.at) return void refresh();
      const fullAt = meta.fullAt ?? meta.at;
      if (localHour(t) >= NIGHT_HOUR && localDay(fullAt) !== localDay(t)) return void refresh();
      if (t - meta.at >= (Number(settings().refreshHours) || 4) * 3600_000) refresh(true);
    },
    // invoices.summary { from, to, manager, dealer, search, refresh } | invoices.client { uid } | invoices.pdf { invoiceId } | invoices.sync { cardId, dryRun }
    async handle(request, sessions) {
      const denied = authorize(request, sessions);
      if (denied) return denied;
      const { action, payload = {} } = request.body || {};
      if (action === 'invoices.summary') {
        if (payload.refresh && now() - lastManual >= MANUAL_COOLDOWN_MS) { lastManual = now(); refresh(true); } // вручную — лёгкое обновление
        else if (!meta.at && !refreshing && now() - lastAttempt >= RETRY_MS) refresh();
        return respond(200, { ok: true, data: summary(payload) });
      }
      if (action === 'invoices.client') {
        const client = clients.get(String(payload.uid ?? ''));
        if (!client) return error(404, 'NOT_FOUND', 'Клиент не найден в загруженных данных');
        const invoices = [...(client.invoices || [])].sort((a, b) => String(b.d).localeCompare(String(a.d)));
        return respond(200, { ok: true, data: { uid: client.uid, name: client.name, invoices } });
      }
      if (action === 'invoices.pdf') {
        const found = findInvoice(payload.invoiceId);
        if (!found) return error(404, 'NOT_FOUND', 'Счёт не найден в загруженных данных'); // PDF только для счетов из БД
        try {
          const pdf = await pp.fetchInvoicePdf(found.invoice.id);
          return respond(200, { ok: true, data: { filename: pdf.filename, contentType: pdf.contentType, base64: pdf.buffer.toString('base64') } });
        } catch (e) {
          return error(e.status >= 400 && e.status < 600 ? e.status : 502, e.code || 'PDF_FAILED', e.message);
        }
      }
      if (action === 'invoices.sync') { // план по умолчанию; запись — только если включена в настройках и запрошена явно (dryRun:false)
        if (!sync) return error(501, 'SYNC_OFF', 'Синхронизация счетов не подключена');
        try { return respond(200, { ok: true, data: await sync.sync(payload.cardId, { dryRun: payload.dryRun !== false }) }); }
        catch (e) { return error(e.status >= 400 && e.status < 600 ? e.status : e.code === 'SYNC_BUSY' ? 409 : 422, e.code || 'SYNC_FAILED', e.message); }
      }
      return error(400, 'UNKNOWN_ACTION', 'Неизвестное действие');
    },
  };
}

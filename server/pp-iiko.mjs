// Чтение счетов из партнёрского кабинета iiko (pp.iiko.ru). Только чтение: в Pyrus и в кабинет ничего не пишется.
// Три функции: clientIdByUid(uid), fetchInvoices(clientId), fetchInvoicePdf(invoiceId).
// Логин/пароль — из PP_LOGIN / PP_PASSWORD. Сессия (cookie phpsessioniiko) хранится только в памяти и в логи не попадает.

const BASE_URL = 'https://pp.iiko.ru';
const SESSION_COOKIE = 'phpsessioniiko';
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 20_000;
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const PAUSE_DEFAULT_MS = { 403: 5 * 60_000, 429: 5 * 60_000, 5: 60_000 }; // 5 — любые 5xx
const PAUSE_MAX_MS = 60 * 60_000;

function fail(status, code, message, extra = {}) {
  return Object.assign(new Error(message), { status, code, ...extra });
}

// ---------- разбор HTML (без зависимостей) ----------

const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", laquo: '«', raquo: '»', ndash: '–', mdash: '—', rub: '₽' };
export function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}
export const textOf = html => decodeEntities(String(html ?? '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, ' '))
  .replace(/[\s ]+/g, ' ').trim();

const attr = (tag, name) => new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')', 'i').exec(tag)?.slice(1).find(v => v !== undefined);

export function parseCsrfToken(html) {
  for (const [tag] of String(html).matchAll(/<input\b[^>]*>/gi)) {
    if (attr(tag, 'name') === '_csrf_token') { const value = attr(tag, 'value'); if (value) return decodeEntities(value); }
  }
  return null;
}

export function parseSessionCookie(setCookies) {
  for (const line of setCookies || []) {
    const match = new RegExp('^\\s*' + SESSION_COOKIE + '=([^;]*)', 'i').exec(line);
    if (match && match[1] && match[1].toLowerCase() !== 'deleted') return match[1];
  }
  return null;
}

export const parseClientId = text => /[?&;]clientId=(\d+)/i.exec(String(text))?.[1] ?? null;

// «31.07.2026» → «2026-07-31»; уже ISO оставляем; иначе null.
export function parseDate(raw) {
  const text = textOf(raw);
  const ru = /(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(text);
  if (ru) return `${ru[3]}-${ru[2].padStart(2, '0')}-${ru[1].padStart(2, '0')}`;
  const iso = /(\d{4})-(\d{2})-(\d{2})/.exec(text);
  return iso ? iso[0] : null;
}

// «8 600,50 руб.» → 8600.5
export function parseAmount(raw) {
  let text = textOf(raw).replace(/[^\d,.\-]/g, '');
  if (!/\d/.test(text)) return null;
  if (text.includes(',')) text = text.replace(/\./g, '').replace(',', '.');
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

const invoiceIdFromHref = href => {
  const text = decodeEntities(href);
  return /[?&]invoice_?id=(\d+)/i.exec(text)?.[1] || /download-invoice-pdf\/(\d+)/i.exec(text)?.[1] || /\/invoices?\/(\d+)(?:[/.?#]|$)/i.exec(text)?.[1] || null;
};

// Заголовок колонки → поле. Порядок важен: «Дата оплаты/Срок оплаты» проверяем раньше общего «Дата».
const HEADER_RULES = [
  ['dueAt', /срок|оплатить до|оплат.*до/i],
  ['issuedAt', /выстав|создан|^дата$/i],
  ['partner', /партн[её]р/i],
  ['organization', /организац|юр\.?\s*лиц|плательщик/i],
  ['inn', /инн/i],
  ['description', /описан|назначен|услуг|наименован/i],
  ['status', /статус/i],
  ['amount', /сумм/i],
  ['number', /номер|№|счет|счёт/i],
];
const POSITIONAL = ['number', 'issuedAt', 'dueAt', 'partner', 'organization', 'inn', 'description', 'status', 'amount'];

const cellsOf = rowHtml => [...rowHtml.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(m => m[1]);

function headerMap(html) {
  for (const [, inner] of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    if (!/<th\b/i.test(inner)) continue;
    const map = {};
    cellsOf(inner).forEach((cell, index) => {
      const title = textOf(cell);
      const rule = HEADER_RULES.find(([field, re]) => map[field] === undefined && re.test(title));
      if (rule) map[rule[0]] = index;
    });
    if (Object.keys(map).length >= 3) return map;
  }
  return null;
}

// Фрагмент таблицы счетов → массив счетов. Строки без ссылки с invoice_id (например «Ничего не найдено») пропускаются.
export function parseInvoicesHtml(html) {
  const source = String(html ?? '');
  const map = headerMap(source);
  const invoices = [];
  for (const [, inner] of source.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    if (/<th\b/i.test(inner) && !/<td\b/i.test(inner)) continue;
    const cells = cellsOf(inner);
    if (!cells.length) continue;
    let invoiceId = null, linkText = '', linkCell = -1;
    for (const [index, cell] of cells.entries()) {
      for (const [, tag, label] of cell.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
        const id = invoiceIdFromHref(attr(tag, 'href') || '');
        if (id) { invoiceId = id; linkText = textOf(label); linkCell = index; break; }
      }
      if (invoiceId) break;
    }
    if (!invoiceId) continue;
    const at = field => {
      let index = map?.[field];
      if (index === undefined) index = field === 'number' ? linkCell : linkCell + POSITIONAL.indexOf(field);
      return cells[index];
    };
    invoices.push({
      invoiceId,
      number: linkText || textOf(at('number')),
      issuedAt: parseDate(at('issuedAt')),
      dueAt: parseDate(at('dueAt')),
      partner: textOf(at('partner')),
      organization: textOf(at('organization')),
      inn: textOf(at('inn')).replace(/\D/g, ''),
      description: textOf(at('description')),
      status: textOf(at('status')),
      amount: parseAmount(at('amount')),
    });
  }
  return invoices;
}

const looksLikeLoginPage = html => /name=["']_csrf_token["']/i.test(html) && /name=["']password["']/i.test(html);

// ---------- клиент кабинета ----------

export function createPpIiko(env = process.env, { fetchImpl = globalThis.fetch, now = Date.now, log = console } = {}) {
  const baseUrl = new URL(env.PP_BASE_URL || BASE_URL); // PP_BASE_URL — только для тестов/стенда
  let sessionCookie = null;
  let loginInFlight = null;
  let pausedUntil = 0;
  let pauseReason = '';
  const clientIds = new Map();

  const warn = message => log.warn?.('[pp.iiko] ' + message); // пишем только путь и код, без cookie, паролей и query

  function pause(status, retryAfterHeader) {
    const retryAfter = Number(retryAfterHeader);
    const base = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : PAUSE_DEFAULT_MS[status] ?? PAUSE_DEFAULT_MS[5];
    const ms = Math.min(base, PAUSE_MAX_MS);
    pausedUntil = now() + ms;
    pauseReason = 'HTTP ' + status;
    warn('HTTP ' + status + ' — запросы приостановлены на ' + Math.round(ms / 1000) + ' с');
    return ms;
  }

  function assertNotPaused() {
    if (now() >= pausedUntil) return;
    const seconds = Math.ceil((pausedUntil - now()) / 1000);
    throw fail(503, 'PP_PAUSED', 'Запросы к партнёрскому кабинету iiko приостановлены (' + pauseReason + '). Повторите через ' + seconds + ' с.', { retryAfterSec: seconds });
  }

  // Один HTTP-запрос без автоматических редиректов; cookie отправляем только на хост кабинета.
  async function rawRequest(path, { method = 'GET', headers = {}, body, cookie } = {}) {
    assertNotPaused();
    const url = new URL(path, baseUrl);
    if (url.origin !== baseUrl.origin) throw fail(502, 'PP_FOREIGN_HOST', 'Кабинет iiko отправил на другой адрес — запрос остановлен.');
    let response;
    try {
      response = await fetchImpl(url, {
        method, body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'User-Agent': 'SPRT-portal/1.0', ...(cookie ? { Cookie: SESSION_COOKIE + '=' + cookie } : {}), ...headers },
      });
    } catch (error) {
      throw fail(502, 'PP_NETWORK', error?.name === 'TimeoutError' ? 'Кабинет iiko не ответил вовремя.' : 'Нет связи с кабинетом iiko.');
    }
    const { status } = response;
    if (status === 403 || status === 429 || status >= 500) {
      const seconds = Math.round(pause(status, response.headers.get('retry-after')) / 1000);
      throw fail(502, 'PP_HTTP', 'Кабинет iiko ответил HTTP ' + status + '. Запросы приостановлены на ' + seconds + ' с.', { upstreamStatus: status, retryAfterSec: seconds });
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      status, buffer, headers: response.headers, url,
      get text() { return buffer.toString('utf8'); },
      setCookies: typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [],
    };
  }

  const isLoginRedirect = res => res.status >= 300 && res.status < 400 && /\/login(?:[/?#]|$)/i.test(res.headers.get('location') || '');
  const isLoginPage = res => res.status === 200 && /text\/html/i.test(res.headers.get('content-type') || '') && looksLikeLoginPage(res.text);

  async function login() {
    const login = env.PP_LOGIN, password = env.PP_PASSWORD;
    if (!login || !password) throw fail(500, 'PP_NOT_CONFIGURED', 'Не заданы PP_LOGIN / PP_PASSWORD для кабинета iiko.');
    const page = await rawRequest('/ru/login');
    const token = parseCsrfToken(page.text);
    const cookie = parseSessionCookie(page.setCookies);
    if (!token || !cookie) throw fail(502, 'PP_LOGIN_PAGE', 'Страница входа кабинета iiko изменилась: нет _csrf_token или cookie сессии.');
    const result = await rawRequest('/ru/login', {
      method: 'POST', cookie,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: login, password, _csrf_token: token }).toString(),
    });
    if (isLoginRedirect(result) || isLoginPage(result) || result.status === 401) {
      throw fail(401, 'PP_AUTH_FAILED', 'Кабинет iiko не принял логин и пароль (проверьте PP_LOGIN / PP_PASSWORD).');
    }
    if (result.status >= 400) throw fail(502, 'PP_HTTP', 'Кабинет iiko ответил HTTP ' + result.status + ' при входе.', { upstreamStatus: result.status });
    sessionCookie = parseSessionCookie(result.setCookies) || cookie; // после входа PHP может выдать новый идентификатор сессии
  }

  const ensureSession = () => {
    if (sessionCookie) return Promise.resolve();
    loginInFlight ||= login().finally(() => { loginInFlight = null; });
    return loginInFlight;
  };

  // Запрос с сессией: при редиректе на вход — повторная авторизация и один повтор; обычные редиректы (до 3) идём вручную.
  async function request(path, options = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await ensureSession();
      let target = path;
      let res;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        res = await rawRequest(target, { ...options, cookie: sessionCookie });
        const next = res.status >= 300 && res.status < 400 && res.headers.get('location');
        if (!next || isLoginRedirect(res)) break;
        if (hop === MAX_REDIRECTS) throw fail(502, 'PP_REDIRECTS', 'Кабинет iiko зациклил перенаправления.');
        target = new URL(next, res.url).toString();
        options = { ...options, method: 'GET', body: undefined };
      }
      if (isLoginRedirect(res) || isLoginPage(res)) {
        sessionCookie = null;
        if (attempt === 0) { warn('сессия истекла — повторный вход'); continue; }
        throw fail(401, 'PP_AUTH_FAILED', 'Кабинет iiko не удерживает сессию после повторного входа.');
      }
      if (res.status === 404) throw fail(404, 'PP_NOT_FOUND', 'Кабинет iiko: страница не найдена.');
      if (res.status >= 400) throw fail(502, 'PP_HTTP', 'Кабинет iiko ответил HTTP ' + res.status + '.', { upstreamStatus: res.status });
      return res;
    }
  }

  // UID клиента (из карточки Pyrus) → числовой clientId кабинета.
  async function clientIdByUid(uid) {
    const value = String(uid ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw fail(400, 'PP_BAD_UID', 'UID клиента пустой или содержит недопустимые символы.');
    if (clientIds.has(value)) return clientIds.get(value);
    let res;
    try { res = await request('/ru/cabinet/client-iiko/' + encodeURIComponent(value)); }
    catch (error) { if (error.code === 'PP_NOT_FOUND') throw fail(404, 'PP_CLIENT_NOT_FOUND', 'Клиент с таким UID не найден в кабинете iiko.'); throw error; }
    const clientId = parseClientId(res.text) || parseClientId(res.url.search);
    if (!clientId) throw fail(404, 'PP_CLIENT_NOT_FOUND', 'В карточке клиента iiko нет clientId — клиент не найден или нет доступа.');
    clientIds.set(value, clientId);
    return clientId;
  }

  // Все счета клиента: страницы по 100, пока не придёт неполная страница, не больше 20 страниц.
  async function fetchInvoices(clientId) {
    const id = String(clientId ?? '').trim();
    if (!/^\d{1,12}$/.test(id)) throw fail(400, 'PP_BAD_CLIENT_ID', 'clientId должен быть числом.');
    const all = new Map();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const params = new URLSearchParams([
        ['clientId', id], ['invoiceStatus[]', 'All'], ['search_by', 'client'], ['query', ''],
        ['invoice_created_month', ''], ['invoice_created_month_value', ''], ['invoice_payment_month', ''], ['invoice_payment_month_value', ''],
        ['perPage', String(PAGE_SIZE)], ['page', String(page)],
      ]);
      const res = await request('/ru/cabinet/ajax/clients-invoices.html?' + params, { headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'text/html, */*' } });
      const rows = parseInvoicesHtml(res.text);
      for (const invoice of rows) all.set(invoice.invoiceId, invoice);
      if (rows.length < PAGE_SIZE) return [...all.values()];
    }
    warn('достигнут лимит ' + MAX_PAGES + ' страниц счетов — список может быть неполным');
    return [...all.values()];
  }

  // PDF счёта по invoice_id (не по номеру счёта).
  async function fetchInvoicePdf(invoiceId) {
    const id = String(invoiceId ?? '').trim();
    if (!/^\d{1,12}$/.test(id)) throw fail(400, 'PP_BAD_INVOICE_ID', 'invoiceId должен быть числом.');
    const res = await request('/ru/download-invoice-pdf/' + id + '.html', { headers: { Accept: 'application/pdf, */*' } });
    if (res.buffer.length > MAX_PDF_BYTES) throw fail(502, 'PP_PDF_TOO_LARGE', 'PDF счёта больше 25 МБ — отклонён.');
    if (res.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw fail(502, 'PP_NOT_PDF', 'Кабинет iiko вернул не PDF (счёт не найден или нет доступа).');
    const disposition = res.headers.get('content-disposition') || '';
    const encoded = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(disposition)?.[1];
    const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition)?.[1];
    let filename = '';
    try { filename = encoded ? decodeURIComponent(encoded) : plain || ''; } catch { filename = plain || ''; }
    filename = filename.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'invoice-' + id + '.pdf';
    return { invoiceId: id, filename, contentType: 'application/pdf', buffer: res.buffer };
  }

  return { clientIdByUid, fetchInvoices, fetchInvoicePdf };
}

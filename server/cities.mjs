// server/cities.mjs — вкладка «Карта SPRT»: города заведений из Pyrus.
// Источник SOURCE_ID (форма или справочник) → поля region / city / street → уникальные «город + регион» → координаты (Nominatim, кэш в SQLite).
// Если Pyrus не отдаёт ID как форму (404), он читается как справочник: колонки ищутся по заголовкам.
// Доступ — только по ролям config.json → kp.roles. Геокодирование идёт в фоне и не блокирует очередь портала.
import portalConfig from '../config.json' with { type: 'json' };
import { findSession } from './sessions.mjs';

export const SOURCE_ID = 330658052;
const SOURCE_VERSION = 4; // меняется вместе с форматом снимка: старый снимок из другого источника отбрасывается
const FIELD_NAMES = {
  city: { codes: ['city'], names: ['city', 'город', 'населенный пункт', 'населённый пункт'] },
  region: { codes: ['region'], names: ['region', 'регион', 'область', 'край'] },
  street: { codes: ['street'], names: ['street', 'улица', 'адрес'] },
};
const SNAPSHOT_KEY = 'cities_snapshot';
const NIGHT_HOUR = 3; // ночное обновление в 03:00 по времени портала (UTC+4)
const LOCAL_OFFSET_MS = 4 * 3600_000;
const MANUAL_COOLDOWN_MS = 60_000;
const RETRY_MS = 10 * 60_000;
const MISS_TTL_MS = 7 * 24 * 3600_000;
const GEO_KEY = 'cities_geo';
const REGISTER_LIMIT = 10_000;

const respond = (status, body) => ({ status, body });
const error = (status, code, message) => respond(status, { ok: false, error: { code, message } });

export const cityKey = name => String(name).toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();

// Приводим значение города к аккуратному виду: «г. Ижевск » → «Ижевск»; «Елабуга, Приволжский федеральный округ, …» → «Елабуга»;
// «Завьяловский район, д. Старый» → «Старый»; «пгт Лучегорск» → «Лучегорск».
const ADMIN_PART = /(?:район|р-н|округ|област|обл\.?$|республик|край|муниципальн|федеральн|\bао$|автоном)/i;
const SETTLEMENT_LONG = /^(?:рабочий\s+пос[её]лок|пос[её]лок|пгт|рп|село|деревня|станица|ст-ца|аул|хутор|город)(?:\.\s*|\s+)/i;
const SETTLEMENT_SHORT = /^(?:г|с|д|п|пос|ст|х|рп)\.\s*/i;
export function cleanCity(raw) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const parts = text.split(',').map(part => part.trim()).filter(Boolean);
  const stripped = parts.map(part => {
    let value = part;
    for (let i = 0; i < 2; i++) value = value.replace(SETTLEMENT_LONG, '').replace(SETTLEMENT_SHORT, '').trim();
    return value;
  });
  // первое значение, не похожее на район/округ/область; если все такие — берём первое как есть
  const index = parts.findIndex((part, i) => !ADMIN_PART.test(part) && stripped[i]);
  const hit = index >= 0 ? stripped[index] : stripped[0];
  return (hit || '').replace(/^[\s.\-–—]+|[\s.\-–—]+$/g, '').trim();
}

// Значение поля Pyrus может быть строкой, справочником ({values:[…]}), выбором ({choice_names:[…]}) и т. п.
export function extractCities(value) {
  if (value == null) return [];
  if (typeof value === 'string') return value.split(/[;\n]/).map(cleanCity).filter(Boolean);
  if (typeof value === 'number') return [];
  if (Array.isArray(value)) return value.flatMap(extractCities);
  if (typeof value === 'object') {
    if (Array.isArray(value.choice_names)) return value.choice_names.flatMap(extractCities);
    if (Array.isArray(value.values)) return extractCities(value.values[0]);
    for (const key of ['text', 'name', 'value']) if (value[key] != null) return extractCities(value[key]);
  }
  return [];
}

// Ищем поле формы: сначала по коду (City), затем по названию (City / Город). На любой глубине: группы, таблицы.
export function findFieldByCode(form, code, names = ['city', 'город']) {
  const all = [];
  (function walk(node) {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    if (node.id != null && (typeof node.name === 'string' || typeof node.code === 'string')) all.push(node);
    Object.values(node).forEach(walk);
  })(form);
  const norm = value => String(value ?? '').trim().toLowerCase().replace(/ё/g, 'е');
  const field = all.find(f => norm(f.code) === norm(code)) || all.find(f => names.includes(norm(f.name))) || null;
  const list = all.map(f => f.id + ':' + (f.name || '?') + (f.code ? ' [' + f.code + ']' : '')).join('; ');
  return { field, codes: all.filter(f => f.code).map(f => f.code), list };
}

// Находим поля region / city / street в форме. Можно переопределить ID в config.json → kp.mapFields: { city, region, street }.
export function findSourceFields(form) {
  const override = portalConfig.kp?.mapFields || {};
  const result = {};
  let list = '';
  for (const [key, spec] of Object.entries(FIELD_NAMES)) {
    let found = null;
    for (const code of spec.codes) { found = findFieldByCode(form, code, spec.names); if (found.field) break; }
    list ||= found?.list || '';
    result[key] = override[key] ? { id: Number(override[key]) } : found?.field || null;
  }
  return { fields: result, list };
}

// Колонки справочника: заголовки приводим к нижнему регистру и ищем по тем же названиям.
export function findCatalogColumns(catalog) {
  const headers = (catalog?.catalog_headers || []).map(h => String(h?.name ?? h ?? '').trim());
  const norm = value => String(value).toLowerCase().replace(/ё/g, 'е');
  const columns = {};
  for (const [key, spec] of Object.entries(FIELD_NAMES)) {
    const index = headers.findIndex(h => [...spec.codes, ...spec.names].includes(norm(h)));
    columns[key] = index >= 0 ? index : null;
  }
  return { columns, list: headers.join(', ') };
}

const cleanRegion = raw => String(raw ?? '').replace(/\s+/g, ' ').trim();
const REGION_NOISE = new Set(['республика', 'респ', 'край', 'область', 'обл', 'автономный', 'автономная', 'округ', 'ао', 'г', 'город']);
// Основа региона для сравнения: «Удмуртия» и «Удмуртская Республика» → «удмурт»; «.», пусто, «-» → '' (региона нет).
export function regionStem(region) {
  const words = cityKey(region).replace(/[^а-яa-z0-9]+/g, ' ').trim().split(' ').filter(w => w && !REGION_NOISE.has(w));
  const first = words[0] || '';
  return first.length < 3 ? '' : first.slice(0, 6);
}
export const placeKey = city => cityKey(city);
export const geoQuery = (city, region) => [city, region].filter(Boolean).join(', ');

async function nominatim(name) {
  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.search = new URLSearchParams({ q: name, format: 'json', limit: '1', 'accept-language': 'ru' }).toString();
  const response = await fetch(url, {
    headers: { 'User-Agent': 'SPRT-portal/1.0 (order@sprt-service.ru)', Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error('Геокодер ответил HTTP ' + response.status);
  const [hit] = await response.json();
  return hit ? { lat: Number(hit.lat), lng: Number(hit.lon) } : null;
}

export function createCities({ db, pyrus, geocode = nominatim, delayMs = 1100, now = Date.now }) {
  const geo = db.read(GEO_KEY) || {};
  let snapshot = db.read(SNAPSHOT_KEY);
  if (snapshot && snapshot.version !== SOURCE_VERSION) snapshot = null; // снимок от другого источника не показываем // { entries, tasks, truncated, at } — хранится в SQLite, отдаётся мгновенно
  let refreshing = null;
  let lastError = null;
  let lastManual = 0;
  let lastAttempt = 0;
  let formFromTask = null;
  let geocoding = false;

  const localDay = ms => new Date(ms + LOCAL_OFFSET_MS).toISOString().slice(0, 10);
  const localHour = ms => new Date(ms + LOCAL_OFFSET_MS).getUTCHours();

  // Группировка только по городу (поле City). Регион нужен лишь как подсказка геокодеру: берём самое частое написание.
  function addPlaces(rows) {
    const groups = new Map(); // ключ города → { name, count, regions: Map(написание → сколько) }
    for (const row of rows) {
      for (const name of extractCities(row.city)) {
        const key = cityKey(name);
        const group = groups.get(key) || { name, count: 0, regions: new Map() };
        group.count += 1;
        const region = regionStem(cleanRegion(extractCities(row.region)[0] ?? '')) ? cleanRegion(extractCities(row.region)[0]) : '';
        if (region) group.regions.set(region, (group.regions.get(region) || 0) + 1);
        groups.set(key, group);
      }
    }
    return [...groups.entries()].map(([key, group]) => ({
      key, name: group.name, count: group.count,
      region: [...group.regions.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] || '',
    }));
  }

  async function readForm(source) {
    const form = await pyrus('GET', '/v4/forms/' + source);
    const { fields, list } = findSourceFields(form);
    if (!fields.city) {
      throw Object.assign(new Error('В форме ' + source + ' не нашлось поля city/Город. Поля формы: ' + (list || 'сервер не получил список полей') + '. Укажите ID полей в config.json → kp.mapFields.'), { code: 'FIELD_NOT_FOUND' });
    }
    const ids = [fields.city, fields.region].filter(Boolean).map(f => f.id).join(',');
    const register = await pyrus('GET', `/v4/forms/${source}/register?field_ids=${ids}&include_archived=n&item_count=${REGISTER_LIMIT}`);
    const tasks = Array.isArray(register?.tasks) ? register.tasks : [];
    const rows = tasks.map(task => {
      const byId = new Map((task.fields || []).map(item => [Number(item.id), item.value]));
      return { city: byId.get(Number(fields.city.id)), region: fields.region ? byId.get(Number(fields.region.id)) : null };
    });
    return { entries: addPlaces(rows), tasks: tasks.length, truncated: tasks.length >= REGISTER_LIMIT };
  }

  async function readCatalog(source) {
    const catalog = await pyrus('GET', '/v4/catalogs/' + source);
    const { columns, list } = findCatalogColumns(catalog);
    if (columns.city == null) {
      throw Object.assign(new Error('В справочнике ' + source + ' нет колонки city/Город. Колонки: ' + (list || 'нет') + '.'), { code: 'FIELD_NOT_FOUND' });
    }
    const items = Array.isArray(catalog?.items) ? catalog.items : [];
    const rows = items.map(item => ({ city: item.values?.[columns.city], region: columns.region == null ? null : item.values?.[columns.region] }));
    return { entries: addPlaces(rows), tasks: items.length, truncated: false };
  }

  // ID может быть формой или справочником: сначала форма, при 403/404 — справочник. Если не открылось ни то ни другое, объясняем почему.
  // ID может быть номером задачи (тогда берём её форму), формой или справочником.
  async function resolveSource(id) {
    try {
      const task = (await pyrus('GET', '/v4/tasks/' + id))?.task;
      if (task?.form_id) { formFromTask = Number(task.form_id); return formFromTask; }
    } catch (e) { if (![403, 404].includes(e.status)) throw e; }
    return id;
  }

  async function loadFromPyrus() {
    const source = await resolveSource(Number(portalConfig.kp?.mapSource) || SOURCE_ID);
    let formError;
    try { return await readForm(source); }
    catch (e) { if (![403, 404].includes(e.status)) throw e; formError = e; }
    try { return await readCatalog(source); }
    catch (e) {
      if (![403, 404].includes(e.status)) throw e;
      const denied = formError.status === 403 || e.status === 403;
      throw Object.assign(new Error(denied
        ? 'Pyrus не дал доступ к ' + source + (source === formFromTask ? ' (форма задачи ' + SOURCE_ID + ')' : '') + ' (HTTP 403): у бота портала нет прав на эту форму/справочник. Откройте доступ бота в Pyrus или укажите другой ID в config.json → kp.mapSource.'
        : 'В Pyrus нет формы или справочника с ID ' + source + ' (HTTP 404). Проверьте ID в config.json → kp.mapSource.'), { code: denied ? 'SOURCE_FORBIDDEN' : 'SOURCE_NOT_FOUND' });
    }
  }

  // неудачи, записанные до поиска «без региона» (нет v: 2), считаем устаревшими и ищем заново
  const known = key => geo[key] && (geo[key].lat != null || (geo[key].v === 2 && now() - (geo[key].missAt || 0) < MISS_TTL_MS));

  async function geocodeInBackground(entries) {
    if (geocoding) return;
    geocoding = true;
    try {
      for (const entry of entries) {
        if (known(entry.key)) continue;
        try {
          let point = await geocode(geoQuery(entry.name, entry.region));
          if (!point && entry.region) { // регион в данных может быть неверным — повторяем по одному названию города
            await new Promise(resolve => setTimeout(resolve, delayMs));
            point = await geocode(entry.name);
          }
          geo[entry.key] = point ? { lat: point.lat, lng: point.lng } : { missAt: now(), v: 2 };
          db.write(GEO_KEY, geo);
        } catch (e) {
          console.error('Геокодер недоступен:', e.message);
          break; // доберём при следующем обновлении
        }
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    } finally { geocoding = false; }
  }

  // Полное обновление: реестр Pyrus → снимок в SQLite → координаты новых городов. Работает в фоне, один запуск за раз.
  function refresh() {
    if (refreshing) return refreshing;
    lastAttempt = now();
    refreshing = loadFromPyrus().then(data => {
      snapshot = { ...data, at: now(), version: SOURCE_VERSION };
      lastError = null;
      db.write(SNAPSHOT_KEY, snapshot);
      return geocodeInBackground(data.entries.filter(entry => !known(entry.key)));
    }).catch(e => {
      lastError = { code: e.code || 'CITIES_FAILED', message: ['FIELD_NOT_FOUND', 'SOURCE_FORBIDDEN', 'SOURCE_NOT_FOUND'].includes(e.code) ? e.message : 'Не удалось получить города из Pyrus' + (e.status ? ' (HTTP ' + e.status + ')' : '') };
      console.error('Обновление городов не удалось:', e.message);
    }).finally(() => { refreshing = null; });
    return refreshing;
  }

  function view() {
    const entries = snapshot?.entries || [];
    const cities = entries.filter(entry => geo[entry.key]?.lat != null)
      .map(entry => ({ name: entry.name, region: entry.region || '', count: entry.count, lat: geo[entry.key].lat, lng: geo[entry.key].lng }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ru'));
    return {
      cities,
      unresolved: entries.filter(entry => geo[entry.key]?.missAt).map(entry => geoQuery(entry.name, entry.region)).sort(),
      pending: entries.filter(entry => !known(entry.key)).length,
      tasks: snapshot?.tasks || 0,
      truncated: Boolean(snapshot?.truncated),
      updatedAt: snapshot ? new Date(snapshot.at).toISOString() : null,
      refreshing: Boolean(refreshing || geocoding),
      loaded: Boolean(snapshot),
      sourceForm: formFromTask,
      lastError,
    };
  }

  return {
    refresh,
    view,
    // Ночное обновление: после 03:00 (UTC+4), если сегодня ещё не обновляли; а также разовая первичная загрузка.
    tick() {
      const t = now();
      if (refreshing || t - lastAttempt < RETRY_MS) return; // после сбоя повторяем не чаще раза в 10 минут
      if (!snapshot || (localHour(t) >= NIGHT_HOUR && localDay(snapshot.at) !== localDay(t))) refresh();
    },
    // Действие cities.list: отдаём сохранённый снимок сразу; payload.refresh=true — запуск обновления в фоне (не чаще раза в минуту).
    async handle(request, store) {
      const session = findSession(store, request.headers);
      if (!session) return error(401, 'UNAUTHORIZED', 'Нет сессии или она истекла');
      const allowed = (portalConfig.kp?.roles || []).map(Number);
      const roles = (session.roles || []).map(role => Number(role?.id ?? role));
      if (!allowed.some(role => roles.includes(role))) return error(403, 'FORBIDDEN', 'Нет доступа');
      if (request.body?.payload?.refresh && now() - lastManual >= MANUAL_COOLDOWN_MS) {
        lastManual = now();
        refresh();
      } else if (!snapshot && !refreshing && now() - lastAttempt >= RETRY_MS) refresh();
      return respond(200, { ok: true, data: view() });
    },
  };
}

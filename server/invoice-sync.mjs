// Синхронизация счетов из кабинета iiko в форму Pyrus «Счета iiko» (одна задача = заведение × месяц, счета — строки таблицы).
// Логика повторяет действующего агента (services/pyrus.py): строки пишутся комментарием с field_updates, файл грузится в Pyrus и крепится по guid.
// По умолчанию — dry-run: показывает план без записи. Реальная запись включается только настройкой kp.invoiceSync.enabled = true И запросом с dryRun:false.
import portalConfig from '../config.json' with { type: 'json' };

export const DEFAULT_SYNC = {
  enabled: false,
  form: 2487939, // «Счета iiko»
  cardForm: 1524069, // карточка заведения (форма «ресторан»)
  fields: { year: 2, month: 3, client: 4, manager: 5, table: 6 },
  columns: { file: 7, number: 8, sum: 9, date: 10, paid: 11, status: 12, confirm: 13 },
  card: { uid: null, manager: null }, // ID полей карточки; пусто — ищем по коду/названию (UID, Manager)
  monthNames: ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'],
  deleteCancelled: true,
  choiceIds: {}, // необязательное ручное соответствие { paid, unpaid, partial, cancelled } → choice_id
};

export const syncSettings = (override) => {
  const own = override ?? portalConfig.kp?.invoiceSync ?? {};
  return { ...DEFAULT_SYNC, ...own, fields: { ...DEFAULT_SYNC.fields, ...own.fields }, columns: { ...DEFAULT_SYNC.columns, ...own.columns }, card: { ...DEFAULT_SYNC.card, ...own.card }, choiceIds: { ...own.choiceIds } };
};

const norm = value => String(value ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
// Ключ сравнения номера счёта: без пробелов по краям, в нижнем регистре.
export const numberKey = value => String(value ?? '').trim().toLowerCase();

function fail(code, message, extra = {}) { return Object.assign(new Error(message), { code, ...extra }); }

// Статус счёта в кабинете iiko → paid | partial | unpaid | cancelled | unknown.
export function iikoState(status) {
  const text = norm(status);
  if (!text) return 'unknown';
  if (/отмен|аннулир/.test(text)) return 'cancelled';
  if (/частичн/.test(text)) return 'partial';
  if (/^не\s*оплач|неоплач|выставлен|отправлен|ожида|к оплате|просроч/.test(text)) return 'unpaid'; // «Выставлен» и «Отправлен» = «Не оплачен»
  if (/оплач/.test(text)) return 'paid';
  return 'unknown';
}

// Вариант статуса в Pyrus (по названию) → тот же набор видов.
export function choiceKind(name) {
  const text = norm(name);
  if (/^не\s*оплач|неоплач/.test(text)) return 'unpaid';
  if (/частичн/.test(text)) return 'partial';
  if (/отмен|аннулир/.test(text)) return 'cancelled';
  if (/проверк/.test(text)) return 'review'; // «На проверке оплаты» — ручной промежуточный статус, его не перезаписываем
  if (/оплач/.test(text)) return 'paid';
  return null;
}

// Месяц/год счёта: по началу периода в описании «[26.11.2026—30.11.2026]», иначе по дате выставления (YYYY-MM-DD).
export function periodMonthYear(invoice) {
  const text = `${invoice.description ?? ''} ${invoice.number ?? ''}`;
  const period = /\[\s*(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(text);
  if (period) return { month: Number(period[2]), year: Number(period[3]), start: `${period[3]}-${period[2].padStart(2, '0')}-${period[1].padStart(2, '0')}` };
  const issued = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(invoice.issuedAt ?? ''));
  return issued ? { month: Number(issued[2]), year: Number(issued[1]), start: invoice.issuedAt } : null;
}

// Поля задачи Pyrus могут быть вложены в группы (title/section): разворачиваем в плоский список.
function flatten(fields = []) {
  const out = [];
  for (const field of fields) {
    out.push(field);
    if (Array.isArray(field.value?.fields)) out.push(...flatten(field.value.fields));
  }
  return out;
}
const fieldById = (fields, id) => flatten(fields).find(field => Number(field.id) === Number(id));
const rowsOf = (fields, tableId) => (Array.isArray(fieldById(fields, tableId)?.value) ? fieldById(fields, tableId).value : []);
const cell = (row, columnId) => (row.cells || []).find(item => Number(item.id) === Number(columnId))?.value;
const money = value => { if (value === null || value === undefined || value === '') return null; const number = Number(String(value).replace(/\s/g, '').replace(',', '.')); return Number.isFinite(number) ? number : null; };
const textOfCell = value => (typeof value === 'string' ? value : value?.text ?? value?.name ?? '');

export function createInvoiceSync({ pyrus, pp, settings = syncSettings(), onSynced, log = console, now = Date.now }) {
  const S = settings;
  const busy = new Set();
  const monthName = month => S.monthNames[month - 1];
  const monthFromValue = value => {
    const candidates = [value?.item_name, ...(Array.isArray(value?.values) ? value.values : []), typeof value === 'string' ? value : null].filter(Boolean).map(norm);
    return S.monthNames.findIndex(name => candidates.includes(norm(name))) + 1 || null;
  };

  // Варианты статуса берём из описания формы: choice_id отличаются от формы к форме, поэтому по номерам не угадываем.
  let choicesCache = null;
  async function loadChoices() {
    if (choicesCache && now() - choicesCache.at < 60_000) return choicesCache.value; // при обходе многих карточек описание формы читаем раз в минуту
    const value = await loadChoicesFresh();
    choicesCache = { at: now(), value };
    return value;
  }
  async function loadChoicesFresh() {
    const form = await pyrus('GET', '/v4/forms/' + S.form);
    const table = flatten(form?.fields).find(field => Number(field.id) === S.fields.table);
    const column = (table?.info?.columns || []).find(item => Number(item.id) === S.columns.status);
    const options = column?.info?.options || column?.info?.choices || [];
    const byKind = {}; const byId = new Map();
    for (const option of options) {
      const id = option.choice_id ?? option.id; const name = option.choice_value ?? option.value ?? option.name;
      const kind = choiceKind(name);
      if (id == null || !kind) continue;
      byId.set(Number(id), kind);
      if (!option.deleted && byKind[kind] === undefined) byKind[kind] = Number(id);
    }
    for (const [kind, id] of Object.entries(S.choiceIds || {})) { byKind[kind] = Number(id); byId.set(Number(id), kind); }
    return { byKind, byId };
  }

  function readCard(task) {
    const fields = flatten(task.fields);
    const pick = (override, test) => (override ? fieldById(task.fields, override) : fields.find(test));
    const uidField = pick(S.card.uid, f => norm(f.code ?? f.info?.code) === 'uid' || norm(f.name) === 'uid');
    const managerField = pick(S.card.manager, f => norm(f.code ?? f.info?.code) === 'manager' || (f.type === 'person' && /менеджер/.test(norm(f.name))));
    const uid = String(uidField?.value ?? '').trim();
    const managerId = managerField?.value?.id ?? null;
    return { uid, managerId };
  }

  async function loadMonthTasks(cardId) {
    const register = await pyrus('GET', `/v4/forms/${S.form}/register?fld${S.fields.client}=${cardId}&include_archived=y`);
    const tasks = [];
    for (const item of Array.isArray(register?.tasks) ? register.tasks : []) {
      const full = (await pyrus('GET', '/v4/tasks/' + item.id))?.task || item; // строки таблицы читаем свежими, как в агенте
      const fields = full.fields || [];
      tasks.push({
        id: Number(item.id), month: monthFromValue(fieldById(fields, S.fields.month)?.value),
        year: String(fieldById(fields, S.fields.year)?.value ?? '').trim(), rows: rowsOf(fields, S.fields.table),
      });
    }
    return tasks;
  }

  const describeRow = (row, choices) => {
    const status = cell(row, S.columns.status);
    const ids = Array.isArray(status?.choice_ids) ? status.choice_ids : [];
    const kind = ids.map(id => choices.byId.get(Number(id))).find(Boolean) ?? (status?.choice_names ?? []).map(choiceKind).find(Boolean) ?? null;
    return { rowId: row.row_id, number: textOfCell(cell(row, S.columns.number)).trim(), kind, sum: money(cell(row, S.columns.sum)), paid: money(cell(row, S.columns.paid)), hasFile: Array.isArray(cell(row, S.columns.file)) && cell(row, S.columns.file).length > 0 };
  };

  // План: что добавить / обновить / удалить и в каких задачах. Ничего не пишет и не скачивает файлы.
  async function buildPlan(cardId, { uid: uidOverride } = {}) {
    const id = Number(cardId);
    if (!Number.isInteger(id) || id <= 0) throw fail('BAD_CARD_ID', 'ID карточки заведения должен быть числом.');
    const card = (await pyrus('GET', '/v4/tasks/' + id))?.task;
    if (!card) throw fail('CARD_NOT_FOUND', 'Карточка заведения не найдена.');
    if (Number(card.form_id) !== Number(S.cardForm)) throw fail('CARD_FORM_MISMATCH', `Задача ${id} не из формы ${S.cardForm} (карточка заведения), запись остановлена.`);
    const { uid: cardUid, managerId } = readCard(card);
    const uid = String(uidOverride || cardUid || '').trim();
    if (!uid) throw fail('NO_UID', 'В карточке заведения нет UID для кабинета iiko.');

    const choices = await loadChoices();
    const clientId = await pp.clientIdByUid(uid);
    const iiko = await pp.fetchInvoices(clientId);
    const tasks = await loadMonthTasks(id);

    const index = new Map(); // номер счёта → существующая строка
    for (const task of tasks) for (const row of task.rows) { const key = numberKey(textOfCell(cell(row, S.columns.number))); if (key && !index.has(key)) index.set(key, { task, row }); }

    const groups = new Map(); // ключ задачи → { taskId | null, month, year, add:[], update:[], remove:[] }
    const skipped = []; const unchanged = []; const seen = new Set();
    const group = (month, year, existingTask) => {
      const key = existingTask ? 't' + existingTask.id : `n${year}-${month}`;
      if (!groups.has(key)) groups.set(key, { taskId: existingTask?.id ?? null, month, year, add: [], update: [], remove: [] });
      return groups.get(key);
    };

    for (const invoice of iiko) {
      const key = numberKey(invoice.number);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const state = iikoState(invoice.status);
      const found = index.get(key);

      if (found) {
        const row = describeRow(found.row, choices);
        const target = group(found.task.month, found.task.year, found.task);
        const amount = invoice.amount ?? row.sum ?? 0;
        let change = null;
        if (state === 'cancelled') {
          if (S.deleteCancelled && !(row.paid > 0)) target.remove.push({ rowId: row.rowId, number: row.number, reason: 'отменён в iiko, оплата не вносилась' });
          else unchanged.push({ number: row.number, reason: row.paid > 0 ? 'отменён в iiko, но оплата внесена — строка сохранена' : 'отменён в iiko, удаление выключено' });
        } else if (state === 'paid') {
          if (row.kind === 'cancelled') unchanged.push({ number: row.number, reason: 'в Pyrus отменён, в iiko оплачен — нужна ручная проверка' });
          else if (row.kind !== 'paid' || !(row.paid > 0)) change = { status: 'paid', paid: row.paid > 0 ? undefined : amount }; // из «На проверке оплаты» тоже переводим: iiko подтвердил оплату
        } else if (state === 'partial') {
          if (row.kind === 'review') unchanged.push({ number: row.number, reason: 'в Pyrus «На проверке оплаты» — не перезаписываем' });
          else if (row.kind === null || row.kind === 'unpaid') change = { status: 'partial', paid: row.paid > 0 || !(invoice.paidAmount > 0) ? undefined : invoice.paidAmount };
        } else if (state === 'unpaid') {
          if (row.kind === null) change = { status: 'unpaid' };
          else if (row.kind === 'review') unchanged.push({ number: row.number, reason: 'в Pyrus «На проверке оплаты» — не перезаписываем' });
        } else unchanged.push({ number: row.number, reason: 'статус iiko «' + invoice.status + '» не распознан' });
        if (change) target.update.push({ rowId: row.rowId, number: row.number, from: row.kind, to: change.status, paid: change.paid });
        else if (state !== 'cancelled' && state !== 'unknown' && row.kind !== 'review' && !(state === 'paid' && row.kind === 'cancelled')) unchanged.push({ number: row.number, reason: 'уже актуально' });
        continue;
      }

      // нового счёта в Pyrus нет
      if (state === 'cancelled') { unchanged.push({ number: invoice.number, reason: 'отменён в iiko, в Pyrus не добавляется' }); continue; }
      if (state === 'unknown') { skipped.push({ number: invoice.number, reason: 'статус iiko «' + invoice.status + '» не распознан' }); continue; }
      const period = periodMonthYear(invoice);
      if (!period) { skipped.push({ number: invoice.number, reason: 'нет ни периода в описании, ни даты выставления' }); continue; }
      const existing = tasks.find(task => task.month === period.month && task.year === String(period.year));
      group(period.month, String(period.year), existing).add.push({
        invoiceId: invoice.invoiceId, number: invoice.number.trim(), amount: invoice.amount ?? 0, date: invoice.issuedAt || period.start, state,
        paid: state === 'paid' ? invoice.amount ?? 0 : state === 'partial' && invoice.paidAmount > 0 ? invoice.paidAmount : undefined,
      });
    }

    const list = [...groups.values()].filter(item => item.add.length || item.update.length || item.remove.length);
    return {
      cardId: id, uid, clientId, managerId, groups: list, skipped, unchanged,
      summary: {
        createTasks: list.filter(item => item.taskId === null).length,
        add: list.reduce((n, item) => n + item.add.length, 0), update: list.reduce((n, item) => n + item.update.length, 0),
        remove: list.reduce((n, item) => n + item.remove.length, 0), skipped: skipped.length, unchanged: unchanged.length,
      },
      _choices: choices, _tasks: tasks,
    };
  }

  const strip = plan => { const { _choices, _tasks, ...rest } = plan; return rest; };

  // Запись плана в Pyrus: по одной задаче — один комментарий со всеми добавлениями, обновлениями и удалениями.
  async function execute(plan) {
    const { _choices: choices, _tasks: tasks } = plan;
    for (const kind of ['paid', 'unpaid', 'partial']) if (plan.groups.some(g => [...g.add, ...g.update].some(r => (r.state ?? r.to) === kind)) && choices.byKind[kind] === undefined) {
      throw fail('CHOICE_NOT_FOUND', `В поле «Статус счёта» формы ${S.form} не найден вариант для «${kind}». Запись остановлена, ничего не изменено.`);
    }
    const written = { tasksCreated: 0, rowsAdded: 0, rowsUpdated: 0, rowsRemoved: 0 };
    const failed = [];
    for (const item of plan.groups) {
      // 1. файлы: скачать PDF из iiko и загрузить в Pyrus; при неудаче строку пропускаем до следующей сверки
      const rows = [];
      for (const add of item.add) {
        try {
          const pdf = await pp.fetchInvoicePdf(add.invoiceId);
          const upload = await pyrus.upload(`${add.number}.pdf`, pdf.buffer, 'application/pdf');
          if (!upload?.guid) throw new Error('Pyrus не вернул guid файла');
          rows.push({ ...add, guid: upload.guid });
        } catch (error) {
          failed.push({ number: add.number, reason: 'PDF не получен/не загружен (' + (error.code || error.message) + ') — строка пропущена до следующей сверки' });
        }
      }
      if (!rows.length && !item.update.length && !item.remove.length) continue;

      // 2. задача месяца: существующая или новая со ссылкой на карточку заведения
      let taskId = item.taskId;
      if (taskId === null) {
        const fields = [
          { id: S.fields.client, value: { task_id: plan.cardId } },
          { id: S.fields.month, value: { item_name: monthName(item.month) } },
          { id: S.fields.year, value: String(item.year) },
        ];
        if (plan.managerId) fields.push({ id: S.fields.manager, value: { id: plan.managerId } });
        taskId = Number((await pyrus('POST', '/v4/tasks', { form_id: S.form, fields }))?.task?.id);
        if (!taskId) throw fail('TASK_NOT_CREATED', 'Pyrus не вернул ID созданной задачи.');
        written.tasksCreated += 1;
      }

      // 3. строки таблицы: новые row_id — следующие после максимального; существующие правим и удаляем по их row_id
      const known = tasks.find(task => task.id === taskId)?.rows || [];
      let nextRow = Math.max(0, ...known.map(row => Number(row.row_id) || 0)) + 1;
      const value = [];
      const lines = [];
      for (const row of rows) {
        const cells = [
          { id: S.columns.number, value: row.number }, { id: S.columns.sum, value: row.amount },
          { id: S.columns.status, value: { choice_ids: [choices.byKind[row.state]] } }, { id: S.columns.file, value: [{ guid: row.guid }] },
        ];
        if (row.date) cells.push({ id: S.columns.date, value: row.date });
        if (row.paid !== undefined) cells.push({ id: S.columns.paid, value: row.paid });
        value.push({ row_id: nextRow++, cells });
        lines.push(`Новый счёт №${row.number} (${row.state})`);
      }
      for (const row of item.update) {
        const cells = [{ id: S.columns.status, value: { choice_ids: [choices.byKind[row.to]] } }];
        if (row.paid !== undefined) cells.push({ id: S.columns.paid, value: row.paid });
        value.push({ row_id: row.rowId, cells });
        lines.push(`Счёт №${row.number}: статус → ${row.to}`);
      }
      for (const row of item.remove) { value.push({ row_id: row.rowId, delete: true }); lines.push(`Счёт №${row.number}: строка удалена (${row.reason})`); }
      await pyrus('POST', `/v4/tasks/${taskId}/comments`, { text: 'Синхронизация счетов iiko:\n• ' + lines.join('\n• '), field_updates: [{ id: S.fields.table, value }] });
      written.rowsAdded += rows.length; written.rowsUpdated += item.update.length; written.rowsRemoved += item.remove.length;
    }
    return { written, failed };
  }

  // План по ВСЕМ карточкам заведений (первичное наполнение пустой формы): ничего не пишет, показывает итоги и проблемные карточки.
  async function planAll({ delayMs = 300, limit = Infinity, onProgress } = {}) {
    if (!S.card.uid) throw fail('NO_UID_FIELD', 'Укажите ID поля UID карточки в kp.invoiceSync.card.uid.');
    const register = await pyrus('GET', `/v4/forms/${S.cardForm}/register?field_ids=${S.card.uid}&include_archived=n&item_count=10000`);
    const cards = (Array.isArray(register?.tasks) ? register.tasks : []).filter(task => String(fieldById(task.fields || [], S.card.uid)?.value ?? '').trim()).slice(0, limit);
    const result = { cards: [], totals: { cards: cards.length, planned: 0, createTasks: 0, add: 0, update: 0, remove: 0, skipped: 0, errors: 0 }, stopped: null };
    for (const [index, card] of cards.entries()) {
      try {
        const plan = strip(await buildPlan(card.id));
        result.cards.push({ cardId: card.id, uid: plan.uid, summary: plan.summary, skipped: plan.skipped });
        result.totals.planned += 1;
        for (const key of ['createTasks', 'add', 'update', 'remove', 'skipped']) result.totals[key] += plan.summary[key];
      } catch (error) {
        result.cards.push({ cardId: card.id, error: error.code || 'ERROR', message: error.message });
        result.totals.errors += 1;
        if (['PP_PAUSED', 'PP_HTTP', 'PP_AUTH_FAILED', 'PP_NOT_CONFIGURED', 'PP_NETWORK'].includes(error.code)) { result.stopped = { code: error.code, message: error.message, at: index + 1 }; break; }
      }
      onProgress?.(index + 1, cards.length);
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    return result;
  }

  return {
    planAll,
    buildPlan: async (cardId, options) => strip(await buildPlan(cardId, options)),
    // Запись разрешена только при enabled=true в настройках и dryRun:false в запросе; иначе возвращается план.
    async sync(cardId, { dryRun = true, uid } = {}) {
      const id = Number(cardId);
      if (busy.has(id)) throw fail('SYNC_BUSY', 'Синхронизация этой карточки уже выполняется.');
      busy.add(id);
      try {
        const plan = await buildPlan(id, { uid });
        const real = dryRun === false && S.enabled === true;
        const result = { dryRun: !real, writeDisabled: dryRun === false && S.enabled !== true, ...strip(plan) };
        if (!real) return result;
        Object.assign(result, await execute(plan));
        try { await onSynced?.({ cardId: id, uid: plan.uid }); } catch (error) { log.warn?.('[invoice-sync] кэш счетов не обновился:', error.code || error.message); }
        return result;
      } finally { busy.delete(id); }
    },
  };
}

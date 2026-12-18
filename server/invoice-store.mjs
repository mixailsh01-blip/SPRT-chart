// Хранилище счетов в SQLite: таблицы invoice_clients и invoices (по заведению), запись после каждого заведения.
// Благодаря этому первичный обход переживает перезапуск контейнера, а вкладка читает уже сохранённые данные.
// Интерфейс (его же реализует kvStore в invoices.mjs для тестов): load(), saveClient(client), removeClients(keepUids), saveMeta(meta).
const META_KEY = 'invoices_meta';

export function createInvoiceStore(raw, { read, write }) {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS invoice_clients (
      uid TEXT PRIMARY KEY, name TEXT, manager TEXT, dealer TEXT, client_id TEXT,
      ok INTEGER NOT NULL DEFAULT 0, reason TEXT, updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS invoices (
      uid TEXT NOT NULL, invoice_id TEXT NOT NULL, number TEXT, issued_at TEXT, due_at TEXT,
      status TEXT, kind TEXT, solution TEXT, amount REAL, description TEXT,
      PRIMARY KEY (uid, invoice_id)
    );
    CREATE INDEX IF NOT EXISTS invoices_issued ON invoices (issued_at);
  `);
  const selectClients = raw.prepare('SELECT * FROM invoice_clients');
  const selectInvoices = raw.prepare('SELECT * FROM invoices ORDER BY issued_at DESC');
  const upsertClient = raw.prepare(`INSERT INTO invoice_clients (uid, name, manager, dealer, client_id, ok, reason, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(uid) DO UPDATE SET name = excluded.name, manager = excluded.manager, dealer = excluded.dealer, client_id = excluded.client_id, ok = excluded.ok, reason = excluded.reason, updated_at = excluded.updated_at`);
  const deleteInvoices = raw.prepare('DELETE FROM invoices WHERE uid = ?');
  const insertInvoice = raw.prepare('INSERT OR REPLACE INTO invoices (uid, invoice_id, number, issued_at, due_at, status, kind, solution, amount, description) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const deleteClient = raw.prepare('DELETE FROM invoice_clients WHERE uid = ?');
  const allUids = raw.prepare('SELECT uid FROM invoice_clients');

  function inTransaction(work) {
    raw.exec('BEGIN IMMEDIATE');
    try { work(); raw.exec('COMMIT'); } catch (error) { raw.exec('ROLLBACK'); throw error; }
  }

  return {
    load() {
      const byUid = new Map();
      for (const row of selectClients.all()) {
        byUid.set(row.uid, { uid: row.uid, name: row.name, manager: row.manager, dealer: row.dealer, clientId: row.client_id ?? undefined, ok: Boolean(row.ok), ...(row.reason ? { reason: row.reason } : {}), updatedAt: row.updated_at, invoices: [] });
      }
      for (const row of selectInvoices.all()) {
        byUid.get(row.uid)?.invoices.push({ id: row.invoice_id, n: row.number, d: row.issued_at, due: row.due_at, s: row.status, k: row.kind, t: row.solution, a: row.amount ?? 0, desc: row.description ?? '' });
      }
      return { meta: read(META_KEY), clients: [...byUid.values()] };
    },
    // Заведение и все его счета заменяются одной транзакцией: либо старые данные, либо новые.
    saveClient(client) {
      inTransaction(() => {
        upsertClient.run(client.uid, client.name ?? '', client.manager ?? '', client.dealer ?? '', client.clientId ?? null, client.ok ? 1 : 0, client.reason ?? null, client.updatedAt ?? 0);
        deleteInvoices.run(client.uid);
        for (const invoice of client.invoices || []) {
          insertInvoice.run(client.uid, String(invoice.id), invoice.n ?? '', invoice.d ?? null, invoice.due ?? null, invoice.s ?? '', invoice.k ?? 'other', invoice.t ?? 'other', Number(invoice.a) || 0, invoice.desc ?? '');
        }
      });
    },
    removeClients(keep) {
      inTransaction(() => {
        for (const { uid } of allUids.all()) if (!keep.has(uid)) { deleteInvoices.run(uid); deleteClient.run(uid); }
      });
    },
    saveMeta: meta => write(META_KEY, meta),
  };
}

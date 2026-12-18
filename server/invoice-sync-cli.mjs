// Запуск синхронизации счетов вручную: план без записи или запись.
//   node server/invoice-sync-cli.mjs <ID карточки заведения>            — только план (dry-run)
//   node server/invoice-sync-cli.mjs <ID карточки заведения> --apply    — запись (нужен kp.invoiceSync.enabled = true в config.json)
// Секреты берутся из окружения (PYRUS_*, PP_*) и не печатаются.
import { createPyrus } from './integrations.mjs';
import { createPpIiko } from './pp-iiko.mjs';
import { createInvoiceSync } from './invoice-sync.mjs';

//   node server/invoice-sync-cli.mjs --all                              — ПЛАН по всем карточкам заведений (первичное наполнение), без записи
const [cardId, flag] = process.argv.slice(2);
if (!cardId || (flag && flag !== '--apply') || (cardId === '--all' && flag)) { console.log('Использование: node server/invoice-sync-cli.mjs <ID карточки заведения> [--apply]  |  --all'); process.exit(2); }
const sync = createInvoiceSync({ pyrus: createPyrus(process.env), pp: createPpIiko(process.env) });
if (cardId === '--all') {
  try {
    const result = await sync.planAll({ onProgress: (done, total) => { if (done % 25 === 0 || done === total) console.error(`  обработано ${done} из ${total}`); } });
    console.log('ПЛАН ПО ВСЕМ ЗАВЕДЕНИЯМ (запись не выполнялась):');
    console.log('итого:', JSON.stringify(result.totals));
    for (const card of result.cards.filter(item => item.error)) console.log(`  ошибка карточки ${card.cardId}: ${card.error} — ${card.message}`);
    for (const card of result.cards.filter(item => item.summary && (item.summary.add || item.summary.update || item.summary.remove)).slice(0, 15)) console.log(`  карточка ${card.cardId} (UID ${card.uid}): ${JSON.stringify(card.summary)}`);
    if (result.stopped) console.log(`ОБХОД ОСТАНОВЛЕН на карточке ${result.stopped.at}: ${result.stopped.code} — ${result.stopped.message}`);
  } catch (error) { console.error('ОШИБКА', error.code || '', error.message); process.exit(1); }
  process.exit(0);
}
try {
  const result = await sync.sync(cardId, { dryRun: flag !== '--apply' });
  console.log(result.dryRun ? (result.writeDisabled ? 'ЗАПИСЬ ВЫКЛЮЧЕНА (kp.invoiceSync.enabled = false) — показан только план' : 'РЕЖИМ ПЛАНА (запись не выполнялась)') : 'ЗАПИСЬ ВЫПОЛНЕНА');
  console.log(`карточка ${result.cardId}, UID ${result.uid}, clientId ${result.clientId}`);
  console.log('итого:', JSON.stringify(result.summary));
  for (const g of result.groups) {
    console.log(`\nзадача ${g.taskId ?? 'НОВАЯ'} — ${g.month}/${g.year}`);
    for (const r of g.add) console.log(`  + ${r.number} | ${r.amount} | ${r.date} | ${r.state}${r.paid !== undefined ? ' | оплачено ' + r.paid : ''} | PDF будет загружен`);
    for (const r of g.update) console.log(`  ~ ${r.number} | ${r.from ?? 'пусто'} → ${r.to}${r.paid !== undefined ? ' | оплачено ' + r.paid : ''}`);
    for (const r of g.remove) console.log(`  - ${r.number} | ${r.reason}`);
  }
  for (const r of result.skipped) console.log(`\nпропущен ${r.number}: ${r.reason}`);
  for (const r of result.failed || []) console.log(`НЕ ЗАПИСАН ${r.number}: ${r.reason}`);
  if (result.written) console.log('\nзаписано:', JSON.stringify(result.written));
} catch (error) { console.error('ОШИБКА', error.code || '', error.message); process.exit(1); }

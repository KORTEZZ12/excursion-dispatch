// Отчёт пилота: метрики видения по данным сервиса и списки групп для разбора (docs/pilot/README.md).
// Запуск: DATABASE_URL=… npm run report -- 2026-12-01 2026-12-14
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { mskDate, mskTime } from './time.mjs';

const at = (d) => (d ? `${mskDate(d)} ${mskTime(d)}` : '—');
// Статусы группы — как на доске (docs/design/group-states.md)
const STATUS = { SEARCHING: 'Ищем гида', ASSIGNED: 'Гид назначен', CONFIRMED: 'Гид подтвердил', COMPLETED: 'Проведена', NOT_HELD: 'Не состоялась' };
const cell = (s) => String(s ?? '—').replaceAll('|', '\\|');

function table(head, rows) {
  return [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)];
}

export async function pilotReport(q, from, to, now = new Date()) {
  const args = [from, to, now];
  const { rows: metrics } = await q.query('SELECT * FROM report.pilot_metrics($1, $2, $3)', args);
  const { rows: forgotten } = await q.query('SELECT * FROM report.forgotten_candidates($1, $2, $3)', args);
  const { rows: unnoticed } = await q.query('SELECT * FROM report.checkpoints($1, $2, $3) WHERE NOT noticed ORDER BY starts_at', args);
  const { rows: late } = await q.query('SELECT * FROM report.search_rounds($1, $2, $3) WHERE NOT on_time ORDER BY due_at', args);

  const lines = [
    `# Отчёт пилота: группы с ${from} по ${to}`,
    '',
    `Собран ${at(now)} по Москве. Показатели, срок которых ещё не наступил, не считаются. Минуты администратора и опрос гидов — вне системы: [план пилота](https://github.com/KORTEZZ12/excursion-dispatch/blob/main/docs/pilot/README.md#метрики).`,
    '',
    ...table(['Код', 'Показатель', 'Значение', 'Цель', 'Выполнена'],
      metrics.map((m) => [m.code, m.metric, m.value, m.target, m.met == null ? '—' : m.met ? 'да' : '**нет**'])),
    '',
    '## Кандидаты в забытые группы (PM-1)',
    '',
    forgotten.length ? 'Выясните у гида, забыл ли он группу, и запишите итог в опрос пилота.' : 'Нет.',
  ];
  if (forgotten.length) {
    lines.push('', ...table(['Начало', 'Маршрут', 'Гид', 'Эскалация', 'Чем закончилось'],
      forgotten.map((r) => [at(r.starts_at), r.route, r.guide, at(r.escalated_at), r.outcome])));
  }
  lines.push('', '## Группы без гида и без эскалации (PM-3)', '', unnoticed.length ? 'Разберите, почему дежурный не узнал о группе.' : 'Нет.');
  if (unnoticed.length) {
    lines.push('', ...table(['Начало', 'Маршрут', 'Проверено', 'Статус тогда'],
      unnoticed.map((r) => [at(r.starts_at), r.route, at(r.checked_at), STATUS[r.status_then] ?? r.status_then])));
  }
  lines.push('', '## Гид назначен после срока поиска (PM-4)', '');
  if (late.length) lines.push(...table(['Начало', 'Маршрут', 'Раунд', 'Срок поиска', 'Гид назначен'], late.map((r) => [at(r.starts_at), r.route, r.search_round, at(r.due_at), at(r.assigned_at)])));
  else lines.push('Нет.');
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [from, to] = process.argv.slice(2);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(to ?? '')) {
    console.error('Использование: npm run report -- <дата с> <дата по>, например 2026-12-01 2026-12-14');
    process.exit(2);
  }
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    process.stdout.write(await pilotReport(client, from, to));
  } finally {
    await client.end();
  }
}

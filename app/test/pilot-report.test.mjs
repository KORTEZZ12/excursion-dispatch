// Отчёт пилота: метрики видения по данным сервиса (docs/pilot/README.md, app/sql/003-pilot.sql)
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { pilotReport } from '../src/report.mjs';
import { createEnv } from './env.mjs';

const press = async (env, guide, text) => {
  const m = [...env.tg.to(guide.tg)].reverse().find((x) => env.tg.buttons(x).some((b) => b.text === text));
  assert.ok(m, `у гида есть сообщение с кнопкой «${text}»`);
  await env.bot.press(guide.tg, env.tg.buttons(m).find((b) => b.text === text).callback_data);
};

describe('Пилот. Отчёт по метрикам видения', () => {
  let env;
  const g = {};
  const now = new Date('2026-12-06T18:00:00+03:00');
  before(async () => {
    env = await createEnv({ start: '2026-12-03T10:00:00+03:00' });
    const anna = await env.addGuide('Анна Смирнова');
    const boris = await env.addGuide('Борис Ким');
    const vera = await env.addGuide('Вера Лис');
    Object.assign(g, { anna, boris, vera });
    const act = async (s, fn) => { env.clock.set(s); await fn(); await env.app.deliver(); };

    // 3 декабря: четыре заявки заранее. A и B назначены сразу, C — до срока поиска, D — нет
    for (const [k, startsAt] of [['A', '2026-12-05T11:00:00+03:00'], ['B', '2026-12-05T15:00:00+03:00'],
      ['C', '2026-12-06T11:00:00+03:00'], ['D', '2026-12-06T14:00:00+03:00']]) {
      g[k] = (await env.crmBooking({ adults: 5, startsAt })).groups[0];
    }
    await act('2026-12-03T10:00:00+03:00', async () => { await env.assign(g.A.id, anna.id); await env.assign(g.B.id, boris.id); });
    await act('2026-12-03T12:00:00+03:00', () => env.assign(g.C.id, vera.id));
    await env.at('2026-12-03T13:00:00+03:00');                                      // срок поиска D — «Гид не найден»
    const [esc] = await env.escalations("group_id = $1 AND reason = 'NO_GUIDE'", [g.D.id]);
    // Администратор закрыл эскалацию, а гида не назначил: группа осталась без гида и без сигнала
    await act('2026-12-03T13:30:00+03:00', () => env.api('POST', `/v1/escalations/${esc.id}/resolve`, { body: { comment: 'Найдём позже' } }));

    await env.at('2026-12-04T19:00:00+03:00');                                      // сводки на 5 декабря — вовремя
    await env.at('2026-12-05T09:00:00+03:00');                                      // запрос подтверждения Анне
    await env.at('2026-12-05T10:00:00+03:00');                                      // Анна молчит — «Нет подтверждения»
    await act('2026-12-05T10:05:00+03:00', () => env.assign(g.A.id, vera.id));      // замена — позднее назначение
    await env.at('2026-12-05T13:00:00+03:00');                                      // запрос Борису
    await env.at('2026-12-05T14:00:00+03:00');                                      // Борис молчит
    await act('2026-12-05T14:10:00+03:00', () => press(env, boris, 'Подтвердить выход'));   // подтвердил после срока
    await act('2026-12-05T16:00:00+03:00', () => env.assign(g.D.id, boris.id));     // D — после срока поиска
    await env.at('2026-12-05T19:10:00+03:00');                                      // сбой: планировщик проспал 19:00
    env.clock.set('2026-12-06T08:00:00+03:00');
    g.E = (await env.crmBooking({ adults: 4, startsAt: '2026-12-06T12:00:00+03:00' })).groups[0];   // поздняя заявка
    await env.at('2026-12-06T08:30:00+03:00');                                      // срок поиска E — эскалация вовремя
  });
  after(() => env.close());

  const metrics = async () => Object.fromEntries((await env.db.query(
    "SELECT * FROM report.pilot_metrics('2026-12-05', '2026-12-06', $1)", [now])).rows.map((m) => [m.code, m]));

  it('M-16: история группы — по часам сервиса, на одной шкале со сроками и эскалациями', async () => {
    const { body } = await env.api('GET', `/v1/groups/${g.D.id}/history`);
    assert.deepEqual(body.map((e) => [e.at, e.toStatus]), [
      ['2026-12-03T10:00:00+03:00', 'SEARCHING'],
      ['2026-12-05T16:00:00+03:00', 'ASSIGNED'],
    ]);
  });

  it('PM-1, PM-2: гид, который так и не подтвердил выход, — кандидат в забытые; подтвердивший после срока — нет', async () => {
    const m = await metrics();
    assert.deepEqual([m['PM-1'].value, m['PM-1'].met], ['1', false]);
    assert.equal(m['PM-2'].value, '1');
    const { rows: [c] } = await env.db.query("SELECT * FROM report.forgotten_candidates('2026-12-05', '2026-12-06', $1)", [now]);
    assert.deepEqual([c.group_id, c.guide, c.outcome], [g.A.id, 'Анна Смирнова', 'гида сменили или группу закрыли']);
  });

  it('PM-3: группа, у которой к контрольному сроку нет ни гида, ни открытой эскалации, — незамеченная', async () => {
    const m = await metrics();
    assert.deepEqual([m['PM-3'].value, m['PM-3'].met], ['4 из 5 (80%)', false]);
    const { rows } = await env.db.query("SELECT * FROM report.checkpoints('2026-12-05', '2026-12-06', $1) WHERE NOT noticed", [now]);
    assert.deepEqual(rows.map((r) => [r.group_id, r.checked_at.toISOString()]), [[g.D.id, '2026-12-05T11:01:00.000Z']], 'за 24 ч до 14:00 плюс минута');
  });

  it('PM-4: раунд поиска засчитан, если гида назначили до срока BR-08; раунд без гида после срока — нет', async () => {
    const m = await metrics();
    assert.deepEqual([m['PM-4'].value, m['PM-4'].met], ['3 из 5 (60%)', false]);
  });

  it('PM-5, PM-7: сводка, которая ушла в 19:10, не вовремя, и об этом была тревога', async () => {
    const m = await metrics();
    assert.deepEqual([m['PM-5'].value, m['PM-5'].met], ['2 из 4 (50%)', false]);
    assert.equal(m['PM-7'].value, '1');
  });

  it('PM-6, PM-8: эскалации, которые не взяли в работу за P-16, и «Требует внимания»', async () => {
    const m = await metrics();
    assert.equal(m['PM-6'].value, '2 из 3 (67%)', 'эскалацию по поздней заявке никто не взял');
    assert.deepEqual([m['PM-8'].value, m['PM-8'].met], ['нет данных', null]);
  });

  it('Показатель со сроком в будущем не считается', async () => {
    const { rows } = await env.db.query("SELECT * FROM report.pilot_metrics('2026-12-05', '2026-12-06', '2026-12-04T16:00:00+03:00')");
    const m = Object.fromEntries(rows.map((r) => [r.code, r]));
    assert.equal(m['PM-1'].value, '0');
    assert.equal(m['PM-3'].value, '2 из 2 (100%)', 'проверены только A и B: их срок — 4 декабря в 11:01 и 15:01');
    assert.equal(m['PM-5'].value, 'нет данных');
  });

  it('Отчёт для пилота: таблица показателей и группы для разбора', async () => {
    const md = await pilotReport(env.db, '2026-12-05', '2026-12-06', now);
    assert.match(md, /^# Отчёт пилота: группы с 2026-12-05 по 2026-12-06/);
    assert.match(md, /\| PM-1 \| .+ \| 1 \| 0 \| \*\*нет\*\* \|/);
    assert.match(md, /\| 2026-12-05 11:00 \| Обзорная по Иннополису \| Анна Смирнова \| 2026-12-05 10:00 \| гида сменили или группу закрыли \|/);
    assert.match(md, /## Группы без гида и без эскалации \(PM-3\)\n\nРазберите.+\n\n\| Начало .+\n.+\n\| 2026-12-06 14:00 \| .+ \| 2026-12-05 14:01 \| Ищем гида \|/);
    assert.match(md, /\| 2026-12-06 12:00 \| Обзорная по Иннополису \| 1 \| 2026-12-06 08:30 \| — \|/, 'поздняя заявка без гида после срока поиска');
  });
});

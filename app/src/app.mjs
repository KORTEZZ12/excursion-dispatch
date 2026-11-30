// Сборка диспетчера: API, бот, обработчик событий amoCRM, планировщик и очередь отправки в одном процессе
// (архитектура: одна виртуальная машина и PostgreSQL, docs/design/architecture.md).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createApi } from './api.mjs';
import { createBot } from './bot.mjs';
import { amocrmClient, telegramClient } from './clients.mjs';
import { crmDue, processInbound, reconcile } from './crm.mjs';
import * as D from './domain.mjs';
import { createDeliverer } from './outbox.mjs';
import { SWEEPS, WATCHDOGS } from './scheduler.mjs';

export const systemClock = { now: () => new Date() };

export function createApp({ cfg, db, clock = systemClock, log = console }) {
  const telegram = telegramClient(cfg.telegram);
  const crm = amocrmClient(cfg.amocrm);
  const bot = createBot({ db, clock, cfg, telegram });
  const api = createApi({ db, clock, cfg, bot });
  const deliver = createDeliverer({
    db, telegram, clock, perChatIntervalMs: cfg.telegram.perChatIntervalMs,
    onBlocked: (chatId) => db.tx((c) => D.markBotBlocked(c, clock.now(), chatId)),
    // NFR-08: после предела попыток — тревога, Telegram для неё не годится
    onFailed: (n) => db.tx((c) => D.alarmAll(c, clock.now(), 'TELEGRAM_FAILED', `Сообщение в Telegram не доставлено после 5 попыток: ${n.dedup_key}`)),
  });
  const board = fileURLToPath(new URL('../public/board.html', import.meta.url));

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const raw = Buffer.concat(chunks).toString('utf8');
    try {
      if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/panel'))) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end((await readFile(board, 'utf8')).replaceAll('%MANUAL_MODE_URL%', cfg.manualModeUrl));
      }
      if (req.method === 'GET' && req.url === '/health') {
        await db.query('SELECT 1');
        const h = health();
        res.writeHead(h.ok ? 200 : 503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(h));
      }
      const r = await api(req, raw);
      res.writeHead(r.status, r.body == null ? r.headers : { 'Content-Type': 'application/json; charset=utf-8', ...r.headers });
      res.end(r.body == null ? '' : JSON.stringify(r.body));
    } catch (e) {
      log.error(e);
      res.writeHead(500, { 'Content-Type': 'application/problem+json' });
      res.end(JSON.stringify({ type: 'about:blank', title: 'Внутренняя ошибка', status: 500, code: 'INTERNAL', traceId: '0' }));
    }
  });

  // Проверка живости для внешнего мониторинга (NFR-07, NFR-16): база отвечает, а планировщик делает шаги.
  // Процесс может отвечать на HTTP и при зависшем планировщике — тогда не уйдёт ни сводка, ни тревога о ней
  let startedAt = null;
  let lastTickAt = null;
  const stallMs = Math.max(4 * cfg.tickMs, 120e3);
  function health(nowMs = Date.now()) {
    const since = lastTickAt ?? startedAt;
    if (since != null && nowMs - since > stallMs) {
      return { ok: false, problem: `Планировщик не делал шаг ${Math.round((nowMs - since) / 1000)} с`, lastTickAt: lastTickAt && new Date(lastTickAt).toISOString() };
    }
    return { ok: true, lastTickAt: lastTickAt && new Date(lastTickAt).toISOString() };
  }

  // Один шаг планировщика: события CRM, сверка, проходы по расписанию, очередь отправки
  // Каждый этап — отдельно: сбой одного не останавливает остальные (M-23)
  async function stage(name, fn) {
    try {
      await fn();
    } catch (e) {
      log.error(`планировщик: ${name}`, e);
    }
  }
  async function tick() {
    await stage('события amoCRM', () => processInbound(db, crm, cfg.amocrm, clock));
    await stage('сверка с amoCRM', async () => {
      if (cfg.amocrm.apiBase && (await crmDue(db, clock.now()))) await reconcile(db, crm, cfg.amocrm, clock);
    });
    for (const [name, sweep] of [...SWEEPS, ...WATCHDOGS]) {
      await stage(name, () => db.tx((c) => sweep(c, clock.now()), { actor: 'SYSTEM' }));
    }
    await stage('очередь отправки', deliver);
    lastTickAt = Date.now();
  }

  let timer = null;
  let running = Promise.resolve();
  return {
    server, tick, deliver, telegram, health,
    reconcile: () => reconcile(db, crm, cfg.amocrm, clock),
    listen(port = cfg.port) {
      return new Promise((resolve) => server.listen(port, () => resolve(server.address().port)));
    },
    start() {
      startedAt = Date.now();
      timer = setInterval(() => { running = running.then(tick).catch((e) => log.error(e)); }, cfg.tickMs);
    },
    async close() {
      if (timer) clearInterval(timer);
      await running;
      await new Promise((r) => server.close(r));
    },
  };
}

# MVP релиза 1

Диспетчер экскурсий по [спецификации](../docs): API панели, обработчик бота, приём событий amoCRM, планировщик и очередь отправки в одном процессе на Node 22 и PostgreSQL 16. Отчёт итерации и находки — [docs/mvp](../docs/mvp/README.md), протокол приёмки — [docs/mvp/acceptance.md](../docs/mvp/acceptance.md). Пилот: [план и метрики](../docs/pilot/README.md), [runbook](../docs/operations/runbook.md), [ручной режим](../docs/operations/manual-mode.md).

## Что входит

Релиз 1 по [D-12](../docs/decisions/decision-log.md): «расписание без переписки».

| История | Что работает |
|---|---|
| US-01 | Вебхук amoCRM как сигнал, сделка из API, переходное правило полей, группы по BR-02, повторы, перестановки, сверка раз в 15 мин, «Требует внимания» |
| US-06 | Ручное назначение и снятие гида с `Idempotency-Key` и `If-Match`, пересечения запрещает база, замена, позднее назначение |
| US-07 | «Мои группы» и карточка в боте, звонок клиенту через подменный номер |
| US-08 | Сводка в 19:00, сообщение о группе, назначенной после сборки сводки, тревога, если сводка не ушла к 19:05 |
| US-09 | Один запрос подтверждения на день, тихие часы, ранние группы, эскалации «Нет подтверждения» и «Гид просит замену» |
| US-11 | Отмена из amoCRM и аварийная отмена в панели, «Повторить в amoCRM» |
| US-12 | Перенос из amoCRM: «Подтвердить новое время», срок P-13 вне тихих часов, пересечение — в поиск |
| US-17 | Доска на день с фильтром «Проблемные группы», назначение, замена и снятие прямо с доски, тревоги за сутки со ссылкой на ручной режим. На той же странице — эскалации («Взять в работу», «Закрыть»), «Требует внимания» и гиды: приглашение, подтверждение, деактивация |
| US-21 | Приглашение, телефон и согласие в боте, подтверждение администратором, деактивация, отзыв согласия |

Предложений и окна откликов, отписок, передачи партнёру, графика дежурств в панели и заявок из панели в релизе 1 нет: это релиз 2. Эскалации без графика дежурств уходят сразу всем администраторам (BR-25).

## Как устроено

| Модуль | Контейнер архитектуры | Что делает |
|---|---|---|
| [`src/api.mjs`](src/api.mjs) | API диспетчера | Операции панели по [OpenAPI](../docs/api/openapi.yaml), ключи действий, версии, каталог ошибок, вебхуки |
| [`src/bot.mjs`](src/bot.mjs) | Обработчик бота | Обновления Telegram, дубли по `update_id`, кнопки из [интеграции](../docs/integrations/telegram.md) |
| [`src/crm.mjs`](src/crm.mjs) | Обработчик событий amoCRM | Вебхук → сделка из API → заявка и группы ([ADR-001](../docs/decisions/adr/ADR-001-webhook-as-signal.md)), сверка |
| [`src/scheduler.mjs`](src/scheduler.mjs) | Планировщик заданий | Проходы с именами задач из BPMN: `collect-digests`, `request-confirmation`, `create-escalation`, `notify-all-admins` ([ADR-003](../docs/decisions/adr/ADR-003-scheduler-not-camunda.md)) |
| [`src/outbox.mjs`](src/outbox.mjs) | Очередь отправки | Тихие часы, срок годности, 429, 5xx, 403 (NFR-08, BR-14) |
| [`src/domain.mjs`](src/domain.mjs) | — | Назначение, снятие, отмена, перенос, число участников, эскалации поверх модели данных |
| [`public/board.html`](public/board.html) | Панель администратора | Доска групп, эскалации, «Требует внимания», гиды |
| [`src/report.mjs`](src/report.mjs), [`sql/003-pilot.sql`](sql/003-pilot.sql) | — | Отчёт пилота: метрики видения по данным сервиса и группы для разбора |

Схема базы — [`docs/design/ddl.sql`](../docs/design/ddl.sql) и файлы [`sql`](sql): состояние работы, которого нет в модели данных, исправления ревью и отчёт пилота. Каждый файл применяется при запуске один раз, в том числе к уже работающей базе. Состояние планировщика лежит в базе, поэтому перезапуск ничего не теряет (NFR-03).

![Панель диспетчера](../docs/pilot/panel.png)

## Запуск

На пилоте — Docker Compose: сервис, PostgreSQL 16, ежедневная копия базы и HTTPS через Caddy ([runbook](../docs/operations/runbook.md#развёртывание)).

```bash
cd app && cp .env.example .env     # заполнить
docker compose --profile https up -d
```

Без Docker:

```bash
cd app && npm ci
DATABASE_URL=postgres://… TELEGRAM_BOT_TOKEN=… TELEGRAM_WEBHOOK_SECRET=… \
AMOCRM_API_BASE=https://<поддомен>.amocrm.ru AMOCRM_TOKEN=… AMOCRM_WEBHOOK_SECRET=… AMOCRM_SUBDOMAIN=… \
ADMIN_TOKENS='{"<токен>":"<id администратора>"}' npm start
```

| Переменная | Что это |
|---|---|
| `DATABASE_URL` | PostgreSQL 16. Схема создаётся при первом запуске |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_BOT_USERNAME` | Бот и секрет `setWebhook` (NFR-09) |
| `AMOCRM_API_BASE`, `AMOCRM_TOKEN`, `AMOCRM_WEBHOOK_SECRET`, `AMOCRM_SUBDOMAIN` | API amoCRM, секрет в адресе вебхука, проверка `account[subdomain]` |
| `AMOCRM_FIELDS`, `AMOCRM_STATUSES` | Идентификаторы полей сделки и этапов «Отменена», «Проведена» — у каждого аккаунта свои |
| `ADMIN_TOKENS` | Токены администраторов панели. Вход по учётной записи — вопрос Q-07, предложение — [ADR-004](../docs/decisions/adr/ADR-004-panel-login.md) |
| `PROXY_PHONE` | Подменный номер для звонка клиенту, пока не выбран провайдер (Q-06) |
| `MANUAL_MODE_URL` | Инструкция ручного режима для тревог и доски, по умолчанию — [документ в репозитории](../docs/operations/manual-mode.md) |
| `TICK_MS` | Шаг планировщика, по умолчанию 15 с |

Тревоги NFR-16 — звонок администраторам (D-14). Пока провайдер не выбран (Q-06), вызов только пишется в журнал, а тревогу видно на доске (`GET /v1/alarms`) и в Telegram администраторов. Если отказал сам Telegram, тревога останется только на доске: в пилот без Q-06 — с этим риском.

`GET /health` — для внешней проверки (NFR-07): 200, если база отвечает и планировщик делал шаг в последние 2 минуты, иначе 503.

Вебхуки: `POST /integrations/amocrm/webhook/<секрет>` в настройках amoCRM, `POST /integrations/telegram/webhook` в `setWebhook`. Панель — `/panel`.

## Тесты и демо

```bash
TEST_PG=postgres://postgres:postgres@localhost:5432 npm test      # 86 тестов, у каждого файла тестов своя база
node test/acceptance.mjs                                           # протокол приёмки: каждый сценарий бэклога → тест
TEST_PG=… npm run demo                                             # панель с данными дня и подменами Telegram и amoCRM
DATABASE_URL=… npm run report -- 2026-12-01 2026-12-14             # отчёт пилота за период
docker compose --profile demo up -d demo                           # то же демо в Docker: http://127.0.0.1:8081/panel
```

Тесты идут против настоящего PostgreSQL и подмен Telegram Bot API и API amoCRM — HTTP-серверов, к которым диспетчер ходит теми же клиентами, что и в проде ([`test/fakes.mjs`](test/fakes.mjs)). Часы управляемые: сценарий «гид не ответил до 13:00» проходит без ожидания. Каждый ответ API сверяется с OpenAPI, незадокументированные поля запрещены ([`test/contract.mjs`](test/contract.mjs)).

# Runbook пилота

Для того, кто сопровождает диспетчер: как развернуть, что проверять каждый день, что делать при тревоге, как восстановить базу. Пока владелец системы не назначен (Q-01), это аналитик проекта. Администраторам при сбое нужна [инструкция ручного режима](manual-mode.md), не этот документ. Версия 0.1, пилот релиза 1.

## Что где работает

Одна виртуальная машина ([архитектура](../design/architecture.md)), всё в [`app/compose.yaml`](../../app/compose.yaml):

| Сервис | Что делает | Данные |
|---|---|---|
| `app` | Диспетчер: API и панель, бот, приём событий amoCRM, планировщик, очередь отправки — в одном процессе | Состояние — только в базе: перезапуск ничего не теряет (NFR-03) |
| `db` | PostgreSQL 16 | Том `pgdata` |
| `backup` | Резервная копия базы раз в сутки, копии старше 14 дней удаляются | `app/backups` на машине |
| `https` | Caddy: HTTPS с сертификатом Let's Encrypt. Telegram отправляет вебхук только на HTTPS | Том `caddy` |

Машине нужно 1 vCPU, 1 ГБ памяти и 10 ГБ диска, Docker с Compose, открытые порты 80 и 443 и домен, который на неё смотрит.

## Развёртывание

```bash
git clone https://github.com/KORTEZZ12/excursion-dispatch.git && cd excursion-dispatch/app
cp .env.example .env        # заполнить: что значит каждая переменная — в app/README.md
docker compose --profile https up -d
docker compose ps           # app — healthy
```

Схема базы создаётся при первом запуске, новые файлы `app/sql` применяются при каждом следующем.

**1. Справочники и администраторы.** В панели их ещё нет (M-22), поэтому — SQL:

```bash
docker compose exec -T db psql -U dispatch -d dispatch <<'SQL'
INSERT INTO dispatch.admin (full_name, telegram_user_id) VALUES ('Имя Фамилия', 123456789) RETURNING id;
INSERT INTO dispatch.route (name, duration, meeting_point, meeting_point_map_url)
VALUES ('Обзорная по Иннополису', '2 hours', 'Площадь у вокзала', 'https://yandex.ru/maps/?pt=48.75,55.75') RETURNING id;
INSERT INTO dispatch.tariff (route_id, category, price, valid)
VALUES ('<id маршрута>', 'ADULT', 1000, '[2026-12-01,2027-12-31]'),
       ('<id маршрута>', 'CHILD', 500, '[2026-12-01,2027-12-31]'),
       ('<id маршрута>', 'DISCOUNTED', 700, '[2026-12-01,2027-12-31]');
SQL
```

`telegram_user_id` администратора нужен, чтобы ему приходили эскалации и тревоги. Название маршрута должно совпадать со значением поля «Маршрут» в amoCRM, иначе заявка уйдёт в «Требует внимания».

**2. Токены панели.** Для каждого администратора — длинный случайный токен, `openssl rand -base64 32`, в `ADMIN_TOKENS` в `.env`, затем `docker compose up -d app`. Токен передайте администратору лично, не в общем чате. Вход по учётной записи — [ADR-004](../decisions/adr/ADR-004-panel-login.md).

**3. Бот.** Бота создают у @BotFather, токен кладут в `TELEGRAM_BOT_TOKEN`. Затем вебхук:

```bash
curl -s "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
  --data-urlencode "url=https://$DOMAIN/integrations/telegram/webhook" \
  --data-urlencode "secret_token=$TELEGRAM_WEBHOOK_SECRET" \
  --data-urlencode 'allowed_updates=["message","callback_query"]'
curl -s "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getWebhookInfo"    # pending_update_count не растёт, last_error_message нет
```

**4. amoCRM.** В настройках интеграции — вебхук `https://<домен>/integrations/amocrm/webhook/<AMOCRM_WEBHOOK_SECRET>` на события «Сделка добавлена», «Сделка изменена», «Смена этапа», «Сделка удалена», «Сделка восстановлена». Идентификаторы полей сделки и этапов «Отменена» и «Проведена» — в `AMOCRM_FIELDS` и `AMOCRM_STATUSES` ([интеграция](../integrations/amocrm.md#маппинг-сделки)). Поля в amoCRM добавляет интегратор (F-07, [issue #10](https://github.com/KORTEZZ12/excursion-dispatch/issues/10)).

**5. Внешняя проверка.** Сервис мониторинга раз в минуту открывает `https://<домен>/health`, после трёх неудач подряд звонит или пишет SMS администраторам (NFR-07, NFR-16). `/health` отвечает 503, если не отвечает база или планировщик не делал шаг дольше 2 минут: процесс может отвечать на запросы, а сводки при этом не уйдут.

**6. Проверка.** В панели «Пригласить гида», ссылку — себе. Пройти подключение в боте, подтвердить себя в панели. Создать тестовую сделку в amoCRM на завтра — группа должна появиться на доске в течение минуты. Назначить себя — в боте придёт сообщение. Отменить сделку — придёт отмена.

## Каждый день

| Когда | Что проверить | Где |
|---|---|---|
| Утром | Тревоги за ночь, открытые эскалации, «Требует внимания» | Панель |
| 19:05 | Сводки ушли: тревоги «Сводки на завтра не отправлены» нет | Панель, Telegram администраторов |
| Раз в неделю | Отчёт пилота, кандидаты в забытые группы — разобрать с гидами | `docker compose exec app npm run -s report -- <с> <по>` |
| Раз в неделю | Свежая копия базы есть и не пустая, копия унесена с машины | `ls -la backups` |
| Раз в месяц | Копия восстанавливается ([архитектура](../design/architecture.md#развёртывание-предложение)) | [Проверка без рабочей базы](#резервные-копии-и-восстановление) |

## Тревоги

Тревога приходит администраторам в Telegram, видна на доске сутки и должна звонить (Q-06, пока провайдера нет — только журнал `dispatch.alarm`).

| Тревога | Что проверить | Что делать |
|---|---|---|
| `DIGEST_NOT_SENT` — сводки не ушли к 19:05 | `docker compose logs --since 1h app`; ответы Telegram в `dispatch.notification.last_error` | Администраторы рассылают вручную ([ручной режим](manual-mode.md#сводка-на-завтра)). Причину устранить до 22:00, потом сводка не уйдёт |
| `QUEUE_STALLED` — очередь стоит больше 5 минут | Доступен ли `api.telegram.org` с машины; ответы 429 и 5xx в `last_error` | Сбой Telegram — ждать, очередь догонит сама. Процесс завис — `docker compose restart app` |
| `TELEGRAM_FAILED` — сообщение не доставлено за 5 попыток | `last_error` сообщения из тревоги | Администратор пишет гиду сам. Если ошибка повторяется у всех — как `QUEUE_STALLED` |
| Внешняя проверка: `/health` не отвечает | `docker compose ps`, `docker compose logs app db` | Ниже, «Сбои» |

```sql
SELECT dedup_key, status, attempts, last_error, scheduled_at FROM dispatch.notification
 WHERE status IN ('QUEUED', 'FAILED') ORDER BY scheduled_at DESC LIMIT 20;
```

## «Требует внимания»

Заявки, которые диспетчер не смог принять сам. Закрывает администратор в панели с комментарием, а после исправления сделки в amoCRM пункт закрывается сам (SAR-3).

| Причина | Что делать |
|---|---|
| Поля сделки не заполнены или с ошибкой | Заполнить или исправить в amoCRM: в подробностях — какие поля и какое значение не подошло. Сделка применится по вебхуку или при сверке |
| Маршрута нет в справочнике | Исправить название в сделке или добавить маршрут SQL, затем изменить сделку |
| Дата экскурсии в прошлом | Ошибка в сделке: исправить дату |
| Нет тарифа на дату | Добавить тариф на период, затем изменить сделку |
| Отменена в панели, а в amoCRM активна | Аварийную отмену повторить в amoCRM (BR-04) |
| В amoCRM не поставлен этап «Проведена» | Поставить этап в amoCRM |

## Сбои

| Что | Что видно | Что делать |
|---|---|---|
| amoCRM не отвечает | Новых групп нет, администраторы получили «amoCRM не отвечает: заявка … ждёт обработки» | Ничего: событие повторяется через 1, 5 и 15 минут и дальше раз в 15 минут, сверка догрузит пропуск (NFR-06). Срочную отмену — кнопкой «Отменить» на доске, потом повторить в amoCRM (BR-04) |
| «Заявка … не обработана: ошибка диспетчера» | Остальные заявки идут, эта повторяется раз в 15 минут | `SELECT dedup_key, attempts, result FROM dispatch.inbound_event WHERE result LIKE 'ERROR%'` и журнал `app`. Это дефект: завести issue с текстом ошибки. Если заявку нужно отменить срочно — аварийная отмена на доске |
| Вебхуки amoCRM не приходят | Группы появляются с задержкой до 15 минут | Проверить вебхук в настройках amoCRM: если за 2 часа больше 100 ошибок, amoCRM его отключает |
| Telegram не отвечает | `QUEUE_STALLED` | Очередь повторяет сама. Сообщения со сроком годности после срока не уйдут (NFR-08) — ручной режим |
| Процесс упал или завис | `/health` — 503 или нет ответа | `docker compose restart app`. Состояние в базе: пропущенные проходы планировщика выполнятся на первом шаге |
| База не отвечает | `/health` — 503, `docker compose ps` — `db` не healthy | `docker compose logs db`; место на диске — `df -h`. Не помогло — восстановление из копии |
| Машина недоступна | Внешняя проверка звонит | [Ручной режим](manual-mode.md#диспетчер-недоступен-целиком), новая машина, восстановление из копии |

## Резервные копии и восстановление

Копия — раз в сутки, `app/backups/dispatch-<дата>.dump`, хранится 14 дней. Значит, при потере машины теряется до суток изменений: на пилоте их восстанавливают по старому чату, после пилота — вопрос Q-08. Копию стоит раз в неделю уносить с машины. В ней телефоны клиентов, поэтому хранить её нужно так же закрыто, как базу (NFR-10).

Проверить, что копия восстанавливается, не трогая рабочую базу:

```bash
docker compose exec -T backup createdb -h db -U dispatch restore_check
docker compose exec -T backup pg_restore -h db -U dispatch -d restore_check --no-owner /backups/dispatch-<дата>.dump
docker compose exec -T backup psql -h db -U dispatch -d restore_check -c 'SELECT file FROM public.schema_migration'
docker compose exec -T backup dropdb -h db -U dispatch restore_check
```

Восстановить рабочую базу:

```bash
docker compose stop app
docker compose exec -T backup dropdb -h db -U dispatch dispatch
docker compose exec -T backup createdb -h db -U dispatch dispatch
docker compose exec -T backup pg_restore -h db -U dispatch -d dispatch --no-owner /backups/dispatch-<дата>.dump
docker compose start app
```

После восстановления сверка с amoCRM догрузит изменённые сделки, но назначения после времени копии нужно повторить в панели по чату администраторов.

## Обновление

```bash
git pull
docker compose build app && docker compose up -d app
```

Новые файлы схемы применяются при запуске. Они только добавляют, поэтому откат — предыдущий образ и копия базы, сделанная перед обновлением: `docker compose exec -T backup pg_dump -h db -U dispatch -d dispatch -Fc -f /backups/before-update.dump`. Обновлять — в окно плановых работ с 02:00 до 05:00 (NFR-07).

## Настройки и секреты

- **Параметры P-xx** администратор меняет без перезапуска: `PUT /v1/parameters/{code}` ([бизнес-правила](../requirements/business-rules.md#параметры)). P-01 и P-06 меняются только релизом.
- **Секрет вебхука Telegram:** новый `TELEGRAM_WEBHOOK_SECRET` в `.env`, `docker compose up -d app`, затем снова `setWebhook`.
- **Секрет вебхука amoCRM:** новый `AMOCRM_WEBHOOK_SECRET`, перезапуск и новый адрес вебхука в amoCRM. Пропущенные за это время события догрузит сверка.
- **Токен администратора:** убрать из `ADMIN_TOKENS` и перезапустить `app` — токен перестаёт действовать сразу.

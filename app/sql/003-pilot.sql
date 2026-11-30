-- Подготовка к пилоту релиза 1 (docs/pilot/README.md)

-- Время в истории — время сервиса (M-16). В модели данных с версии 0.7, здесь — для баз, созданных раньше
CREATE OR REPLACE FUNCTION dispatch.event_time() RETURNS timestamptz LANGUAGE sql STABLE AS $$
    SELECT COALESCE(NULLIF(current_setting('dispatch.now', true), '')::timestamptz, now())
$$;
ALTER TABLE dispatch.parameter_event ALTER COLUMN at SET DEFAULT dispatch.event_time();
ALTER TABLE dispatch.group_event ALTER COLUMN at SET DEFAULT dispatch.event_time();
ALTER TABLE dispatch.escalation_event ALTER COLUMN at SET DEFAULT dispatch.event_time();

-- =====================================================================
-- Отчёт пилота: метрики видения, которые можно посчитать по данным сервиса.
-- Период — даты начала групп по Москве. p_now — момент отчёта: показатель, срок которого ещё не наступил, не считается.
-- Запуск: npm run report -- <с> <по> или SELECT * FROM report.pilot_metrics('2026-12-01', '2026-12-14')
-- =====================================================================

CREATE SCHEMA report;

-- Состояние группы на момент времени — по истории (NFR-11)
CREATE FUNCTION report.group_state_at(p_group uuid, p_at timestamptz)
RETURNS TABLE (status text, guide_id uuid, assignment_id uuid) LANGUAGE sql STABLE AS $$
    SELECT to_status, guide_id, assignment_id FROM dispatch.group_event
     WHERE group_id = p_group AND at <= p_at
     ORDER BY at DESC, id DESC LIMIT 1
$$;

CREATE FUNCTION report.groups_in(p_from date, p_to date)
RETURNS TABLE (group_id uuid, starts_at timestamptz, route text, created_at timestamptz) LANGUAGE sql STABLE AS $$
    SELECT g.id, g.starts_at, r.name, (SELECT min(e.at) FROM dispatch.group_event e WHERE e.group_id = g.id)
      FROM dispatch.excursion_group g
      JOIN dispatch.booking b ON b.id = g.booking_id
      JOIN dispatch.route r ON r.id = b.route_id
     WHERE (g.starts_at AT TIME ZONE 'Europe/Moscow')::date BETWEEN p_from AND p_to
$$;

-- «Ни одна группа без гида не остаётся незамеченной» (видение): за P-04 до начала, а для поздней группы — к сроку
-- поиска BR-08 первого раунда, то есть через P-05 после создания вне тихих часов, у группы есть гид или открытая
-- эскалация «Гид не найден». Допуск — минута на шаг планировщика. Закрытые к этому моменту группы не считаются
CREATE FUNCTION report.checkpoints(p_from date, p_to date, p_now timestamptz DEFAULT now())
RETURNS TABLE (group_id uuid, starts_at timestamptz, route text, checked_at timestamptz, status_then text, noticed boolean)
LANGUAGE sql STABLE AS $$
    WITH c AS (
        SELECT g.*,
               LEAST(g.starts_at,
                     CASE WHEN g.created_at <= g.starts_at - dispatch.param_interval('P-04', '24 hours')
                          THEN g.starts_at - dispatch.param_interval('P-04', '24 hours')
                          ELSE COALESCE((SELECT t.due_at FROM dispatch.search_timer t WHERE t.group_id = g.group_id AND t.search_round = 1),
                                        g.created_at + dispatch.param_interval('P-05', '30 minutes'))
                     END) + interval '1 minute' AS checked_at
          FROM report.groups_in(p_from, p_to) g
    )
    SELECT c.group_id, c.starts_at, c.route, c.checked_at, s.status,
           s.guide_id IS NOT NULL OR EXISTS (
               SELECT 1 FROM dispatch.escalation e
                WHERE e.group_id = c.group_id AND e.reason = 'NO_GUIDE' AND e.opened_at <= c.checked_at
                  AND (e.resolved_at IS NULL OR e.resolved_at > c.checked_at))
      FROM c CROSS JOIN LATERAL report.group_state_at(c.group_id, c.checked_at) s
     WHERE c.checked_at <= p_now AND s.status NOT IN ('CANCELLED', 'HANDED_OVER')
$$;

-- «Гид не забывает группу» (видение): гиду пришла эскалация «Нет подтверждения», а выход по этому назначению он так и
-- не подтвердил. Это кандидаты: забыл ли гид на самом деле, администратор выясняет у гида, и итог идёт в опрос пилота.
-- Гид, который подтвердил после срока, группу не забыл — его видно в late_confirmations
CREATE FUNCTION report.forgotten_candidates(p_from date, p_to date, p_now timestamptz DEFAULT now())
RETURNS TABLE (group_id uuid, starts_at timestamptz, route text, guide text, escalated_at timestamptz, outcome text)
LANGUAGE sql STABLE AS $$
    SELECT g.group_id, g.starts_at, g.route,
           (SELECT gd.full_name FROM dispatch.group_event ev JOIN dispatch.guide gd ON gd.id = ev.guide_id
             WHERE ev.assignment_id = e.assignment_id ORDER BY ev.id LIMIT 1),
           e.opened_at,
           CASE WHEN e.status <> 'RESOLVED' THEN 'эскалация не закрыта'
                WHEN e.resolved_by IS NOT NULL THEN 'закрыта администратором: ' || e.comment
                WHEN cur.assignment_id IS DISTINCT FROM e.assignment_id THEN 'гида сменили или группу закрыли'
                ELSE 'эскалация закрылась без подтверждения' END
      FROM dispatch.escalation e
      JOIN report.groups_in(p_from, p_to) g ON g.group_id = e.group_id
      JOIN dispatch.excursion_group cur ON cur.id = e.group_id
     WHERE e.reason = 'NO_CONFIRMATION' AND g.starts_at <= p_now
       AND NOT EXISTS (SELECT 1 FROM dispatch.group_event ev WHERE ev.assignment_id = e.assignment_id AND ev.to_status = 'CONFIRMED')
     ORDER BY g.starts_at
$$;

CREATE FUNCTION report.late_confirmations(p_from date, p_to date)
RETURNS bigint LANGUAGE sql STABLE AS $$
    SELECT count(*) FROM dispatch.escalation e JOIN report.groups_in(p_from, p_to) g ON g.group_id = e.group_id
     WHERE e.reason = 'NO_CONFIRMATION'
       AND EXISTS (SELECT 1 FROM dispatch.group_event ev WHERE ev.assignment_id = e.assignment_id AND ev.to_status = 'CONFIRMED')
$$;

-- «Гид находится вовремя» (видение): раунд поиска закончился назначением до срока эскалации BR-08.
-- Раунд, у которого срок не наступил и гида ещё нет, и раунд, который закрылся отменой группы до срока, не считаются
CREATE FUNCTION report.search_rounds(p_from date, p_to date, p_now timestamptz DEFAULT now())
RETURNS TABLE (group_id uuid, starts_at timestamptz, route text, search_round integer, due_at timestamptz, assigned_at timestamptz, on_time boolean)
LANGUAGE sql STABLE AS $$
    WITH r AS (
        SELECT t.group_id, g.starts_at, g.route, t.search_round, t.started_at, t.due_at,
               (SELECT min(ev.at) FROM dispatch.group_event ev
                 WHERE ev.group_id = t.group_id AND ev.at >= t.started_at AND ev.guide_id IS NOT NULL) AS assigned_at,
               (SELECT min(ev.at) FROM dispatch.group_event ev
                 WHERE ev.group_id = t.group_id AND ev.at >= t.started_at AND ev.to_status IN ('CANCELLED', 'HANDED_OVER')) AS closed_at
          FROM dispatch.search_timer t JOIN report.groups_in(p_from, p_to) g ON g.group_id = t.group_id
    )
    SELECT group_id, starts_at, route, search_round, due_at, assigned_at, COALESCE(assigned_at <= due_at, false)
      FROM r
     WHERE (assigned_at IS NOT NULL OR due_at <= p_now)
       AND NOT (closed_at IS NOT NULL AND closed_at <= due_at AND (assigned_at IS NULL OR closed_at < assigned_at))
$$;

-- NFR-02 для сводки на завтра: каждый гид, у которого в P-06 накануне были группы на день, получил сводку
-- не позже чем через 2 минуты после P-06
CREATE FUNCTION report.digests(p_from date, p_to date, p_now timestamptz DEFAULT now())
RETURNS TABLE (day date, guide_id uuid, planned_at timestamptz, sent_at timestamptz, on_time boolean)
LANGUAGE sql STABLE AS $$
    WITH d AS (
        SELECT day::date, ((day::date - 1)::text || ' ' || (SELECT value FROM dispatch.parameter WHERE code = 'P-06'))::timestamp
                          AT TIME ZONE 'Europe/Moscow' AS planned_at
          FROM generate_series(p_from, p_to, interval '1 day') AS day
    ), expected AS (
        SELECT DISTINCT d.day, d.planned_at, s.guide_id
          FROM d JOIN report.groups_in(d.day, d.day) g ON true
          CROSS JOIN LATERAL report.group_state_at(g.group_id, d.planned_at) s
         WHERE s.guide_id IS NOT NULL AND s.status IN ('ASSIGNED', 'CONFIRMED') AND d.planned_at + interval '2 minutes' <= p_now
    )
    SELECT x.day, x.guide_id, x.planned_at, n.sent_at, COALESCE(n.sent_at <= x.planned_at + interval '2 minutes', false)
      FROM expected x
      LEFT JOIN dispatch.notification n ON n.dedup_key = 'digest:' || x.guide_id || ':' || x.day AND n.status = 'SENT'
$$;

CREATE FUNCTION report.share(p_ok bigint, p_total bigint) RETURNS text LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN p_total = 0 THEN 'нет данных'
                ELSE p_ok || ' из ' || p_total || ' (' || round(100.0 * p_ok / p_total) || '%)' END
$$;

-- Сводка: показатель, значение, цель и выполнена ли она. Цель «—» — контрольный показатель без цели
CREATE FUNCTION report.pilot_metrics(p_from date, p_to date, p_now timestamptz DEFAULT now())
RETURNS TABLE (code text, metric text, value text, target text, met boolean) LANGUAGE sql STABLE AS $$
    WITH
    f AS (SELECT count(*) AS n FROM report.forgotten_candidates(p_from, p_to, p_now)),
    cp AS (SELECT count(*) FILTER (WHERE noticed) AS ok, count(*) AS total FROM report.checkpoints(p_from, p_to, p_now)),
    sr AS (SELECT count(*) FILTER (WHERE on_time) AS ok, count(*) AS total FROM report.search_rounds(p_from, p_to, p_now)),
    dg AS (SELECT count(*) FILTER (WHERE on_time) AS ok, count(*) AS total FROM report.digests(p_from, p_to, p_now)),
    es AS (
        SELECT count(*) FILTER (WHERE LEAST(e.acked_at, e.resolved_at) <= e.opened_at + dispatch.param_interval('P-16', '15 minutes')) AS ok,
               count(*) AS total
          FROM dispatch.escalation e
         WHERE (e.opened_at AT TIME ZONE 'Europe/Moscow')::date BETWEEN p_from AND p_to
           AND e.opened_at + dispatch.param_interval('P-16', '15 minutes') <= p_now),
    al AS (
        SELECT count(DISTINCT (kind, at)) AS n FROM dispatch.alarm
         WHERE (at AT TIME ZONE 'Europe/Moscow')::date BETWEEN p_from AND p_to),
    att AS (
        SELECT count(*) FILTER (WHERE resolved_at IS NULL) AS open, count(*) AS total FROM dispatch.attention
         WHERE (created_at AT TIME ZONE 'Europe/Moscow')::date BETWEEN p_from AND p_to)
    SELECT 'PM-1', 'Гид не забывает группу: эскалация «Нет подтверждения», а выход так и не подтверждён', f.n::text, '0', f.n = 0 FROM f
    UNION ALL
    SELECT 'PM-2', 'Гид подтвердил выход после срока', report.late_confirmations(p_from, p_to)::text, '—', NULL
    UNION ALL
    SELECT 'PM-3', 'Группа без гида не остаётся незамеченной: гид или эскалация за 24 ч, у поздней — к сроку поиска',
           report.share(cp.ok, cp.total), '100%', CASE WHEN cp.total > 0 THEN cp.ok = cp.total END FROM cp
    UNION ALL
    SELECT 'PM-4', 'Гид назначен до срока эскалации BR-08', report.share(sr.ok, sr.total), '95%',
           CASE WHEN sr.total > 0 THEN sr.ok >= 0.95 * sr.total END FROM sr
    UNION ALL
    SELECT 'PM-5', 'Сводка на завтра ушла не позже чем через 2 мин после P-06 (NFR-02)', report.share(dg.ok, dg.total), '99%',
           CASE WHEN dg.total > 0 THEN dg.ok >= 0.99 * dg.total END FROM dg
    UNION ALL
    SELECT 'PM-6', 'Эскалацию взяли в работу или закрыли за P-16 (BR-25)', report.share(es.ok, es.total), '—', NULL FROM es
    UNION ALL
    SELECT 'PM-7', 'Тревоги NFR-16', al.n::text, '—', NULL FROM al
    UNION ALL
    SELECT 'PM-8', '«Требует внимания»: не закрыто', report.share(att.open, att.total), '—', NULL FROM att
$$;

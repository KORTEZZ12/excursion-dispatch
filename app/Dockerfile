# Образ диспетчера. Контекст сборки — корень репозитория: сервис применяет модель данных docs/design/ddl.sql.
#   docker build -f app/Dockerfile -t excursion-dispatch .
# Цели: runtime — сервис для пилота, demo — панель с данными дня и подменами Telegram и amoCRM.

FROM node:22-alpine AS deps
WORKDIR /srv/app
COPY app/package.json app/package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-alpine AS runtime
ENV NODE_ENV=production PORT=8080
WORKDIR /srv/app
COPY --from=deps /srv/app/node_modules ./node_modules
COPY app/package.json ./
COPY app/src ./src
COPY app/sql ./sql
COPY app/public ./public
COPY docs/design/ddl.sql /srv/docs/design/ddl.sql
USER node
EXPOSE 8080
# /health: база отвечает и планировщик делает шаги (NFR-07, NFR-16)
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/health > /dev/null || exit 1
CMD ["node", "src/main.mjs"]

FROM node:22-alpine AS demo
ENV PORT=8080
WORKDIR /srv/app
COPY app/package.json app/package-lock.json ./
RUN npm ci
COPY app/src ./src
COPY app/sql ./sql
COPY app/public ./public
COPY app/test ./test
COPY docs/design/ddl.sql /srv/docs/design/ddl.sql
COPY docs/api/openapi.yaml /srv/docs/api/openapi.yaml
USER node
EXPOSE 8080
CMD ["node", "test/demo.mjs"]

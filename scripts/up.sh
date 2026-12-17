#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

DB_USER="${DB_USER:-catraca}"
DB_NAME="${DB_NAME:-catraca}"
PORT="${PORT:-3000}"

echo "[catraca] Subindo containers (db + app)..."
docker compose up -d --build

echo "[catraca] Aguardando PostgreSQL ficar pronto..."
for i in $(seq 1 60); do
  if docker compose exec -T db pg_isready -U "$DB_USER" -d "$DB_NAME" >/dev/null 2>&1; then
    break
  fi
  if [ "$i" -eq 60 ]; then
    echo "[catraca] ERRO: PostgreSQL não ficou pronto dentro do tempo limite." >&2
    exit 1
  fi
  sleep 1
done

echo "[catraca] Aplicando schema inicial (db/schema.sql)..."
docker compose exec -T db psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" < db/schema.sql

if [ -d db/migrations ]; then
  shopt -s nullglob
  for migration in db/migrations/*.sql; do
    echo "[catraca] Aplicando migração: $migration"
    docker compose exec -T db psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" < "$migration"
  done
  shopt -u nullglob
fi

echo "[catraca] Aplicando seed idempotente (db/seed.sql)..."
docker compose exec -T db psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" < db/seed.sql

if command -v curl >/dev/null 2>&1; then
  echo "[catraca] Aguardando aplicação responder em http://localhost:${PORT}/health..."
  for i in $(seq 1 30); do
    if curl -fsS "http://localhost:${PORT}/health" >/dev/null 2>&1; then
      echo "[catraca] Aplicação pronta em http://localhost:${PORT}"
      exit 0
    fi
    if [ "$i" -eq 30 ]; then
      echo "[catraca] ERRO: Aplicação não respondeu em /health dentro do tempo limite." >&2
      exit 1
    fi
    sleep 1
  done
fi

echo "[catraca] Ambiente iniciado em http://localhost:${PORT}"

#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "[catraca] Derrubando containers e volumes do projeto..."
docker compose down -v --remove-orphans

echo "[catraca] Ambiente derrubado com sucesso."

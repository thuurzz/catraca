#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [ ! -d node_modules ]; then
  echo "[gates] node_modules ausente; instalando dependências..."
  if [ -f package-lock.json ]; then
    npm ci
  else
    npm install
  fi
fi

echo "[gates] 1/3 Typecheck..."
npm run typecheck

echo "[gates] 2/3 Lint..."
npm run lint

echo "[gates] 3/3 Testes..."
npm test

echo "[gates] Todos os gates passaram."

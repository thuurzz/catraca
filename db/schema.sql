-- Schema inicial do projeto Catraca (Harness)
-- Este arquivo deve permanecer idempotente (CREATE TABLE/INDEX IF NOT EXISTS).
-- Tabelas de domínio (events, tickets, sessions, etc.) serão adicionadas pelas features (F1, F2, F3...).

-- Contas de organizadores (via seed) e participantes (seed + cadastro pela interface).
-- NOTA MVP DE ESTUDO: para manter a seed SQL simples e determinística entre agentes,
-- a coluna password_hash armazena a senha em texto claro (sem hash criptográfico).
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('organizer', 'participant')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_accounts_role ON accounts (role);

-- Chaves de autenticação de parceiros externos (header X-Api-Key).
CREATE TABLE IF NOT EXISTS partner_keys (
  id TEXT PRIMARY KEY,
  api_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- =============================================================================
-- As tabelas de domínio (events, tickets, etc.) serão adicionadas pelas
-- features correspondentes (F1 em diante), aqui ou em db/migrations/*.sql.
-- =============================================================================

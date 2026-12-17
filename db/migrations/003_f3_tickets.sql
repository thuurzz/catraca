-- Migração F3: Criação da tabela de ingressos (tickets) e índices (idempotente)
CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE RESTRICT,
  participant_id TEXT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  buyer_email TEXT NULL,
  code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'confirmed', 'declined', 'cancelled', 'refunded')),
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  checked_in BOOLEAN NOT NULL DEFAULT FALSE,
  channel TEXT NOT NULL CHECK (channel IN ('web', 'partner_api')),
  decide_at TIMESTAMPTZ NULL,
  resolved_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_tickets_channel_owner CHECK (
    (channel = 'web' AND participant_id IS NOT NULL)
    OR (channel = 'partner_api' AND participant_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_tickets_event_id_status
  ON tickets (event_id, status);

CREATE INDEX IF NOT EXISTS idx_tickets_participant_id_created_at
  ON tickets (participant_id, created_at DESC)
  WHERE participant_id IS NOT NULL;

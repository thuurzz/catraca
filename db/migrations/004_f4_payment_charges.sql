-- Migração F4: Gateway de Pagamento Simulado (persistência assíncrona)
-- Idempotente: pode ser reaplicada com segurança em cada execução de ./scripts/up.sh

CREATE TABLE IF NOT EXISTS payment_charges (
  id TEXT PRIMARY KEY,
  reference_id TEXT NOT NULL UNIQUE,
  card_last4 CHAR(4) NOT NULL,
  planned_decision TEXT NOT NULL CHECK (planned_decision IN ('approved', 'declined')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined')),
  decide_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ NULL,
  callback_delivered_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_charges_pending_decide_at
  ON payment_charges (decide_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_payment_charges_undelivered
  ON payment_charges (resolved_at)
  WHERE status <> 'pending' AND callback_delivered_at IS NULL;

-- Migração F1: Criação da tabela de eventos e índices (idempotente)
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  organizer_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (char_length(trim(name)) > 0),
  starts_at TIMESTAMPTZ NOT NULL,
  location TEXT NOT NULL CHECK (char_length(trim(location)) > 0),
  capacity INTEGER NOT NULL CHECK (capacity >= 1),
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'cancelled')),
  occupied_seats INTEGER NOT NULL DEFAULT 0 CHECK (occupied_seats >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_events_capacity_ge_occupied CHECK (capacity >= occupied_seats)
);

CREATE INDEX IF NOT EXISTS idx_events_organizer_id
  ON events (organizer_id);

CREATE INDEX IF NOT EXISTS idx_events_status_starts_at
  ON events (status, starts_at);

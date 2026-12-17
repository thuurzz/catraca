-- Seed idempotente do projeto Catraca
-- Pode ser executada repetidamente sem duplicar registros nem falhar.
--
-- Credenciais fixas (documentadas em AGENTS.md e README.md):
--   Organizador A : orga@catraca.test / senha-orga
--   Organizador B : orgb@catraca.test / senha-orgb
--   Participante  : part@catraca.test / senha-part
--   Chave parceiro: partner-key-catraca-123
--
-- NOTA MVP DE ESTUDO: password_hash armazena a senha em texto claro.

INSERT INTO accounts (id, name, email, password_hash, role)
VALUES
  ('acc_orga', 'Organizador A', 'orga@catraca.test', 'senha-orga', 'organizer'),
  ('acc_orgb', 'Organizador B', 'orgb@catraca.test', 'senha-orgb', 'organizer'),
  ('acc_part', 'Participante Seed', 'part@catraca.test', 'senha-part', 'participant')
ON CONFLICT DO NOTHING;

INSERT INTO partner_keys (id, api_key, name, active)
VALUES
  ('pkey_default', 'partner-key-catraca-123', 'Parceiro Padrão', TRUE)
ON CONFLICT DO NOTHING;

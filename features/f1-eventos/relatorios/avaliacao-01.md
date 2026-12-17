# Relatório de Avaliação — F1: Eventos

- **Data:** 2026-12-17T12:05:35-03:00
- **Commit avaliado:** 24579a75d73bdb568c614db9b4a061b3b30204a5
- **Ferramenta:** Claude Code CLI 2.1.319
- **Modelo:** deepseek-v4-pro (via LiteLLM bridge / Ollama Cloud)
- **Implementador (contexto separado):** Antigravity CLI (gemini-4-neon-high)

---

## Nota de Ambiente (ajustes locais, não são bugs do código)

- As portas `3000` e `3001` já estavam ocupadas nesta máquina por outros containers/processos (`homelab-painel` em `3002`, `catraca-verif` em `3001`, etc.). O ambiente foi subido em **`PORT=3006`**; portanto todos os comandos abaixo usam `BASE="http://localhost:3006"` no lugar de `localhost:3000`.
- A `main` atual já contém a feature de contas **F2** integrada. Conforme instruído, a autenticação foi feita por **login de sessão** (`POST /login` com cookie jar) em vez do cabeçalho `X-Organizer-Id`:
  - Organizador A → `/tmp/orga.cookies` (`orga@catraca.test` / `senha-orga`)
  - Organizador B → `/tmp/orgb.cookies` (`orgb@catraca.test` / `senha-orgb`)
  - Participante → `/tmp/part.cookies` (`part@catraca.test` / `senha-part`)

Variáveis da sessão de avaliação:

```bash
export BASE="http://localhost:3006"
export FUTURE_DATE="$(date -u -d '+30 days' '+%Y-%m-%dT21:00:00-03:00')"   # 2027-01-16T21:00:00-03:00
export FUTURE_DATE_2="$(date -u -d '+45 days' '+%Y-%m-%dT20:00:00-03:00')" # 2027-01-31T20:00:00-03:00
export PAST_DATE="$(date -u -d '-1 day' '+%Y-%m-%dT21:00:00-03:00')"       # 2026-12-16T21:00:00-03:00
```

---

## F1-V01 — Migração idempotente e integridade da tabela `events` — **PASS**

**Procedimento/evidência:**

Re-execução de `./scripts/up.sh` (idempotência):

```bash
PORT=3006 GATEWAY_FAST_MIN_MS=200 GATEWAY_FAST_MAX_MS=400 GATEWAY_SLOW_MIN_MS=1000 GATEWAY_SLOW_MAX_MS=1500 ./scripts/up.sh
# up.sh exit code: 0
# ... [catraca] Aplicando seed idempotente (db/seed.sql)...
# INSERT 0 0
# INSERT 0 0
# [catraca] Aplicação pronta em http://localhost:3006
```

`\d events`:

```text
     Column     |           Type           | Nullable |    Default
----------------+--------------------------+----------+---------------
 id             | text                     | not null |
 organizer_id   | text                     | not null |
 name           | text                     | not null |
 starts_at      | timestamp with time zone | not null |
 location       | text                     | not null |
 capacity       | integer                  | not null |
 price_cents    | integer                  | not null |
 status         | text                     | not null | 'draft'::text
 occupied_seats | integer                  | not null | 0
 created_at     | timestamp with time zone | not null | now()
 updated_at     | timestamp with time zone | not null | now()
Indexes:
    "events_pkey" PRIMARY KEY, btree (id)
    "idx_events_organizer_id" btree (organizer_id)
    "idx_events_status_starts_at" btree (status, starts_at)
Check constraints:
    "chk_events_capacity_ge_occupied" CHECK (capacity >= occupied_seats)
    "events_capacity_check" CHECK (capacity >= 1)
    "events_location_check" CHECK (char_length(TRIM(BOTH FROM location)) > 0)
    "events_name_check" CHECK (char_length(TRIM(BOTH FROM name)) > 0)
    "events_occupied_seats_check" CHECK (occupied_seats >= 0)
    "events_price_cents_check" CHECK (price_cents > 0)
    "events_status_check" CHECK (status = ANY (ARRAY['draft','published','cancelled']))
Foreign-key constraints:
    "events_organizer_id_fkey" FOREIGN KEY (organizer_id) REFERENCES accounts(id) ON DELETE RESTRICT
```

Critérios atendidos: re-execução termina com exit code `0` sem erro; todas as colunas, FK para `accounts(id)` e constraints `CHECK` exigidas presentes.

---

## F1-V02 — Criação de evento válido preservando todos os campos — **PASS**

**Evidência:**

```bash
curl -sS -w "\n%{http_code}" -b /tmp/orga.cookies -X POST "$BASE/organizer/events" \
  -H "Content-Type: application/json" -H "Accept: application/json" \
  -d '{"name":"Jazz no Porão","startsAt":"2027-01-16T21:00:00-03:00","location":"Rua Augusta, 120","capacity":5,"priceCents":10000}'
```

```json
{"event":{"id":"evt_b37e4e52474f","organizerId":"acc_orga","name":"Jazz no Porão","startsAt":"2027-01-17T00:00:00.000Z","location":"Rua Augusta, 120","capacity":5,"priceCents":10000,"status":"draft","occupiedSeats":0,"availableSeats":5,"createdAt":"2026-12-17T15:03:56.357Z","updatedAt":"2026-12-17T15:03:56.357Z"},"manageUrl":"/organizer/events/evt_b37e4e52474f"}
201
```

Banco:

```text
        id        | organizer_id |     name      |     location     | capacity | price_cents | status | occupied_seats |       starts_at
------------------+--------------+---------------+------------------+----------+-------------+--------+----------------+------------------------
 evt_b37e4e52474f | acc_orga     | Jazz no Porão | Rua Augusta, 120 |        5 |       10000 | draft  |              0 | 2027-01-17 00:00:00+00
```

Critérios atendidos: `201` com `event.id` não vazio, `name`, `location`, `capacity=5`, `priceCents=10000`, `status="draft"`, `occupiedSeats=0`, `manageUrl="/organizer/events/evt_b37e4e52474f"`; PostgreSQL preserva todos os valores (`organizer_id='acc_orga'`, `starts_at` = `2027-01-17 00:00 UTC` ≡ `2027-01-16 21:00 -03:00`).

---

## F1-V03 — Rejeição de campos inválidos na criação — **PASS**

**Evidência** (7 requisições, todas `422`; `BEFORE_COUNT=1`, `AFTER_COUNT=1`):

| Caso | Corpo | HTTP |
|---|---|---|
| data no passado | `{"error":"validation_error","messages":["A data e hora de início deve estar no futuro."]}` | `422` |
| lotação `0` | `{"error":"validation_error","messages":["A lotação deve ser um número inteiro maior ou igual a 1."]}` | `422` |
| lotação `2.5` | `{"error":"validation_error","messages":["A lotação deve ser um número inteiro maior ou igual a 1."]}` | `422` |
| preço `0` | `{"error":"validation_error","messages":["O preço do ingresso deve ser um valor maior que zero."]}` | `422` |
| preço `-100` | `{"error":"validation_error","messages":["O preço do ingresso deve ser um valor maior que zero."]}` | `422` |
| nome `"   "` | `{"error":"validation_error","messages":["O nome do evento é obrigatório."]}` | `422` |
| local `""` | `{"error":"validation_error","messages":["O local do evento é obrigatório."]}` | `422` |

Contagem: `SELECT count(*) FROM events;` → `1` antes e `1` depois (nenhum evento criado).

---

## F1-V04 — Rejeição de campos inválidos na edição — **PASS**

**Evidência** (4 tentativas sobre `evt_b37e4e52474f`, todas `422`):

| Caso | HTTP |
|---|---|
| `startsAt` no passado | `422` `{"error":"validation_error","messages":["A data e hora de início deve estar no futuro."]}` |
| `capacity: 0` | `422` `{"error":"validation_error","messages":["A lotação deve ser um número inteiro maior ou igual a 1."]}` |
| `priceCents: 0` | `422` `{"error":"validation_error","messages":["O preço do ingresso deve ser um valor maior que zero."]}` |
| `name: ""` | `422` `{"error":"validation_error","messages":["O nome do evento é obrigatório."]}` |

Banco após as tentativas (valores originais preservados):

```text
     name      | capacity | price_cents |       starts_at
---------------+----------+-------------+------------------------
 Jazz no Porão |        5 |       10000 | 2027-01-17 00:00:00+00
```

---

## F1-V05 — Evento nasce em rascunho, fora da vitrine — **PASS**

**Evidência:**

Criação forçando `"status":"published"`:

```json
{"event":{"id":"evt_1096476d9879",...,"name":"Rascunho Forcado",...,"status":"draft",...},"manageUrl":"/organizer/events/evt_1096476d9879"}
201
```

Banco:

```text
        id        |       name       | status
------------------+------------------+--------
 evt_1096476d9879 | Rascunho Forcado | draft
 evt_b37e4e52474f | Jazz no Porão    | draft
```

Vitrine (visitante, sem autenticação):

```bash
curl -sS "$BASE/"                            # HTML não contém "Jazz no Porão" nem "Rascunho Forcado"
curl -sS -H "Accept: application/json" "$BASE/"   # {"events":[]}
```

---

## F1-V06 — Publicação e aparição imediata na vitrine — **PASS**

**Evidência:**

```bash
curl -sS -w "\n%{http_code}" -b /tmp/orga.cookies -X POST "$BASE/organizer/events/evt_b37e4e52474f/publish" -H "Accept: application/json"
```

```json
{"event":{...,"status":"published","priceCents":10000,"availableSeats":5,...}}
200
```

Vitrine HTML contém: `Jazz no Porão`, `Rua Augusta, 120`, `R$ 100,00`, `Vagas disponíveis:</strong> 5` (verificado via `grep -F`).

Vitrine JSON contém o item com `status="published"`, `priceCents=10000`, `availableSeats=5`, e **não** lista `Rascunho Forcado`:

```json
{"events":[{"id":"evt_b37e4e52474f",...,"status":"published","priceCents":10000,"availableSeats":5,...}]}
```

---

## F1-V07 — Edição de lotação respeitando vagas ocupadas — **PASS**

**Evidência:**

```bash
UPDATE events SET occupied_seats = 3 WHERE id = 'evt_b37e4e52474f';  -- UPDATE 1
```

| Passo | Corpo enviado | Resposta |
|---|---|---|
| `capacity: 2` (< 3) | — | `422` `{"error":"capacity_below_occupied","messages":["A lotação não pode ser menor que as vagas ocupadas (3)."]}` |
| `capacity: 3` (== 3) | — | `200` `{"event":{...,"capacity":3,...}}` |
| `capacity: 8` (> 3) | — | `200` `{"event":{...,"capacity":8,"occupiedSeats":3,"availableSeats":5,...}}` |

Banco e vitrine (após passo 4):

```text
 capacity | occupied_seats
----------+----------------
        8 |              3
```

Vitrine JSON → `availableSeats = 5` (`8 - 3`).

---

## F1-V08 — Alteração de preço para compras futuras — **PASS**

**Evidência:**

```bash
curl -sS -w "\n%{http_code}" -b /tmp/orga.cookies -X PATCH "$BASE/organizer/events/evt_b37e4e52474f" \
  -H "Content-Type: application/json" -H "Accept: application/json" \
  -d '{"name":"Jazz no Porão","startsAt":"2027-01-31T20:00:00-03:00","location":"Rua Augusta, 120","capacity":8,"priceCents":15000}'
```

```json
{"event":{...,"priceCents":15000,"startsAt":"2027-01-31T23:00:00.000Z",...}}
200
```

Banco: `price_cents = 15000`, `starts_at = 2027-01-31 23:00:00+00`. Vitrine HTML exibe `R$ 150,00`. A preservação do valor pago em compras anteriores (snapshot em `tickets.price_cents`) é verificada ponta a ponta em `F3-CA08`/`CF-08` (fora do escopo de F1).

---

## F1-V09 — Página de gestão com URL própria e fluxos HTML — **PASS**

**Evidência:**

1. Criação via formulário HTML (`application/x-www-form-urlencoded`, `price=75,50`):

```text
HTTP/1.1 303 See Other
location: /organizer/events/evt_d0b26218d0d0
```

Banco: `price_cents = 7550`, `status = draft`.

2. `GET /organizer/events/evt_d0b26218d0d0` (estado `draft`) → `200`, contém:
   - `#event-summary` com `Workshop SDD`, `Auditório Central`, `R$ 75,50`, `20` (lotação) e rótulo `Rascunho`;
   - `#event-edit` com `action="/organizer/events/evt_d0b26218d0d0/edit"`;
   - `#event-publish` com `action="/organizer/events/evt_d0b26218d0d0/publish"`;
   - seções `#event-panel` e `#event-checkin`.

   Seções verificadas presentes: `event-summary`, `event-edit`, `event-publish`, `event-cancel`, `event-panel`, `event-checkin`.

3. Após `POST /organizer/events/evt_d0b26218d0d0/publish` → `303` → `/organizer/events/evt_d0b26218d0d0`; HTML passa a exibir `Publicado`, mantém formulário de edição, exibe `#event-cancel` com `action="/organizer/events/evt_d0b26218d0d0/cancel"`, além de `#event-panel` e `#event-checkin` (e oculta `#event-publish`).

---

## F1-V10 — Cancelamento irreversível e bloqueio de vitrine/edição/republicação — **PASS**

**Evidência:**

1. Cancelar:

```bash
curl -sS -w "\n%{http_code}" -b /tmp/orga.cookies -X POST "$BASE/organizer/events/evt_b37e4e52474f/cancel" -H "Accept: application/json"
```

```json
{"event":{...,"status":"cancelled","occupiedSeats":0,"availableSeats":0,...},"cancelledTickets":0,"refundedTickets":0}
200
```

2. Vitrine JSON não contém `evt_b37e4e52474f`; consulta de gestão retorna `status=cancelled availableSeats=0 occupiedSeats=0`.

3. Edição e republicação pós-cancelamento:

```text
PATCH  -> 409 {"error":"event_cancelled","message":"Evento cancelado não pode ser editado."}
publish -> 409 {"error":"event_cancelled","message":"Evento cancelado não pode ser republicado."}
```

Banco permanece inalterado: `name='Jazz no Porão'`, `status='cancelled'`, `capacity=8`, `price_cents=15000`.

4. HTML de gestão exibe `Cancelado` e `Evento cancelado`, **sem** formulário de edição (`action=".../edit"` ausente) e **sem** botão de publicar (`action=".../publish"` ausente), exibindo o aviso `Evento cancelado não pode ser editado nem republicado`.

---

## F1-V11 — Isolamento de propriedade por organizador — **PASS**

**Evidência:**

1. Listar como Organizador B:

```text
GET /organizer/events (orgb) -> 200 {"events":[]}
```

2. Acessar/mutar `evt_d0b26218d0d0` (do Organizador A) como Organizador B:

```text
GET  (HTML)        -> 403  (sem "Workshop SDD"/"Auditório Central" no corpo)
GET  (JSON)        -> 403  {"error":"forbidden"}
PATCH (edição)     -> 403  {"error":"forbidden"}
```

3. Sem credencial (visitante) e com participante:

```text
GET /organizer/events/evt_d0b26218d0d0  (sem credencial)  -> 401  (sem vazamento de dados)
GET /organizer/events/evt_d0b26218d0d0  (participante)     -> 403  (sem vazamento de dados)
```

---

## F1-V12 — Gates automatizados do projeto — **PASS**

**Evidência:**

```bash
./scripts/gates.sh
# exit code: 0
```

- `npm run typecheck` — OK
- `npm run lint` — OK
- `npm test` (`vitest run`) — `Test Files 14 passed (14)`, `Tests 103 passed (103)`, incluindo `tests/events.test.ts` (9 testes) com o fluxo `F1 — Fluxo HTTP completo de Eventos (F1-CA01..F1-CA07 e CF-11)`.

---

## Conclusão

**APROVADO.** Todos os 12 itens verificáveis do contrato (`F1-V01` a `F1-V12`) receberam veredito **PASS** com evidência concreta (códigos HTTP, corpos JSON/HTML e saídas SQL). Nenhum item reprovado.

Critérios de aceite do PRD cobertos e rastreados: `F1-CA01` (F1-V01/V02/V09), `F1-CA02` (F1-V03/V04), `F1-CA03` (F1-V02/V05), `F1-CA04` (F1-V06/V09), `F1-CA05` (F1-V01/V07), `F1-CA06` (F1-V08), `F1-CA07` (F1-V09/V10), e parcela `F1` de `CF-11` (F1-V11).

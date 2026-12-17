# Relatório de Avaliação — F3: Compras e Vagas

- **Data:** 2026-12-17T12:07:50-03:00
- **Commit avaliado:** 24579a75d73bdb568c614db9b4a061b3b30204a5
- **Ferramenta:** Claude Code CLI 2.1.319
- **Modelo:** deepseek-v4-pro (via LiteLLM bridge / Ollama Cloud)
- **Implementador (contexto separado):** Antigravity CLI (gemini-4-neon-high)

---

## Nota de ambiente (ajustes locais, não são bugs do código)

1. **Porta:** as portas `3000` **e** `3003` estavam ocupadas nesta máquina (`3003` por um processo `python3`). O ambiente foi levantado em `PORT=3100` (primeira porta livre detectada). Em todos os comandos `localhost:3000`/`localhost:3003` foi substituído por `localhost:3100`.
2. **Latência do gateway acelerada** (conforme instruído): `GATEWAY_FAST_MIN_MS=200 GATEWAY_FAST_MAX_MS=400 GATEWAY_SLOW_MIN_MS=1000 GATEWAY_SLOW_MAX_MS=1500`. Consequência: cartões *rápidos* resolvem em ~200–400 ms (contrato fala em 2–5 s) e cartões *lentos* em ~1–1,5 s (contrato fala em 30–40 s). Onde o contrato usa *sleeps* calibrados para a latência padrão (ex.: `t=15s`/`t=45s` para o cartão lento `0004`), a verificação foi feita sobre a **semântica** (estado `pending` imediatamente após a compra → `confirmed`/`declined` após a resolução), documentando o timing real medido.
3. **Autenticação:** sessão via `POST /login` + cookie (F2 já integrada), em vez do header `X-Organizer-Id`.

---

## Itens Verificáveis

### `F3-V01` — Migração idempotente e integridade da tabela `tickets` — **PASS**

**Evidência:**

Re-execução de `./scripts/up.sh` concluiu com **exit code `0`**, imprimindo `NOTICE: relation "tickets" already exists, skipping` (migração idempotente):

```
[catraca] Aplicando migração: db/migrations/003_f3_tickets.sql
NOTICE:  relation "tickets" already exists, skipping
CREATE INDEX
NOTICE:  relation "idx_tickets_event_id_status" already exists, skipping
...
UP_EXIT_CODE=0
```

`\d tickets` confirma todas as colunas, chave única, FKs, CHECKs e índices exigidos:

```
    Column     |           Type           | Nullable |     Default
 id            | text                     | not null |
 event_id      | text                     | not null |
 participant_id| text                     |          |
 buyer_email   | text                     |          |
 code          | text                     | not null |
 status        | text                     | not null | 'pending'::text
 price_cents   | integer                  | not null |
 checked_in    | boolean                  | not null | false
 channel       | text                     | not null |
 decide_at     | timestamp with time zone |          |
 resolved_at   | timestamp with time zone |          |
 created_at    | timestamp with time zone | not null | now()
 updated_at    | timestamp with time zone | not null | now()
Indexes:
    "tickets_pkey" PRIMARY KEY, btree (id)
    "idx_tickets_event_id_status" btree (event_id, status)
    "idx_tickets_participant_id_created_at" btree (participant_id, created_at DESC) WHERE participant_id IS NOT NULL
    "tickets_code_key" UNIQUE CONSTRAINT, btree (code)
Check constraints:
    "chk_tickets_channel_owner" CHECK (channel = 'web' AND participant_id IS NOT NULL OR channel = 'partner_api' AND participant_id IS NULL)
    "tickets_channel_check" CHECK (channel = ANY (ARRAY['web', 'partner_api']))
    "tickets_price_cents_check" CHECK (price_cents > 0)
    "tickets_status_check" CHECK (status = ANY (ARRAY['pending','confirmed','declined','cancelled','refunded']))
Foreign-key constraints:
    "tickets_event_id_fkey" FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE RESTRICT
    "tickets_participant_id_fkey" FOREIGN KEY (participant_id) REFERENCES accounts(id) ON DELETE RESTRICT
```

---

### `F3-V02` — Compra válida de 1 ingresso nasce `pending`, ocupa vaga e responde sem aguardar o gateway — **PASS**

**Evidência (comando + saída):**

Compra de 1 ingresso no evento `E1` (`evt_15a698d0216a`, capacity=2, priceCents=10000) com cartão lento `4000000000000003`, enviando `quantity:5`:

```
{"ticketId":"tkt_1b12727bd34e","code":"CUDGVCXC","eventId":"evt_15a698d0216a","status":"pending","priceCents":10000,"checkedIn":false}
202
ELAPSED_MS=50
```

Estado imediato no PostgreSQL e na vitrine:

```
 events: status=published, occupied_seats=1, capacity=2
 tickets: code=CUDGVCXC, status=pending, price_cents=10000, participant_id=acc_part, channel=web, has_decide_at=t
 GET / → occupiedSeats:1, availableSeats:1
```

Critérios atendidos: HTTP `202` com `ticketId`/`code` não vazios, `status:"pending"`, `priceCents:10000`; `ELAPSED_MS=50 < 1000`; exatamente **1** linha em `tickets` (ignorando `quantity:5`) com `participant_id='acc_part'`, `channel='web'`, `has_decide_at=t`; `occupied_seats=1` e `availableSeats:1`.

---

### `F3-V03` — Rejeição de cartão inválido antes de criar ingresso/alterar vagas — **PASS**

**Evidência:**

```
BEFORE=1|1|1
card=[]                     => {"error":"invalid_request",...,"reason":"invalid_card_number"} HTTP:422
card=[123]                  => {"error":"invalid_request",...} HTTP:422
card=[400000000000001]      => {"error":"invalid_request",...} HTTP:422
card=[40000000000000001]    => {"error":"invalid_request",...} HTTP:422
card=[4000-0000-0000-0001]  => {"error":"invalid_request",...} HTTP:422
card=[abcd000000000001]     => {"error":"invalid_request",...} HTTP:422
AFTER=1|1|1
```

Critérios atendidos: 6 tentativas → HTTP `422` `"error":"invalid_request"`; `AFTER_STATE === BEFORE_STATE` (nenhum ingresso, nenhuma cobrança, `occupied_seats` inalterado).

---

### `F3-V04` — Recusa para evento inexistente/draft/cancelado e liberação após publicar — **PASS**

**Evidência:**

```
target=evt_inexistente_999 => {"error":"event_not_available",...} HTTP:404
target=evt_add079c326ec (draft)    => {"error":"event_not_available",...} HTTP:404
target=evt_266930a3cba4 (cancelled)=> {"error":"event_not_available",...} HTTP:404

DB antes da publicação:
 draft     | occupied_seats=0 | tickets=0
 cancelled | occupied_seats=0 | tickets=0

Após publicar E_DRAFT e comprar:
{"ticketId":"tkt_f98f6dfafb73",...,"status":"pending","priceCents":8000,...}
202
```

Critérios atendidos: 3 tentativas → HTTP `404` `"error":"event_not_available"`; `E_DRAFT` e `E_CANCEL` com `occupied_seats=0` e `0` ingressos; após publicar, compra retorna `202` com `status:"pending"` e `priceCents:8000`.

---

### `F3-V05` — Resolução assíncrona do gateway (0001 confirma, 0002/0004 recusam e liberam) — **PASS**

> Timing acelerado: cartões rápidos ~200–400 ms, lentos ~1–1,5 s. A semântica exigida foi verificada com o timing real.

**Evidência:**

Cartão rápido aprovado `0001` (`T_0001`), após resolução:

```
tkt_ff10819aba9e | status=confirmed | has_resolved_at=t | occupied_seats=1 | available=1
GET /my-tickets → "confirmado"
```

Cartão rápido recusado `0002` (`T_0002`):

```
imediato: pending|occ=2
após resolução: declined|occ=1
```

Cartão lento recusado `0004` (`T_0004`):

```
imediato (dentro da janela lenta): pending|occ=2
após resolução: declined|occ=1
```

Critérios atendidos: `0001` → `confirmed` mantendo vaga; `0002` e `0004` → `pending` ocupando vaga imediatamente e `declined` liberando a vaga após a resolução (semântica `CF-03` verificada, com timing acelerado).

---

### `F3-V06` — Guarda `status='pending'` ignora resposta tardia do gateway — **PASS**

**Evidência (node script no container `app`):**

```
cancelEventTickets: {"cancelledCount":1,"refundedCount":0}
afterLateDecision: {"ticket_status":"cancelled","event_status":"cancelled","occupied_seats":0,"charge_status":"approved","delivered":true}
```

Critérios atendidos: `cancelledCount:1`; mesmo após a cobrança resolver para `charge_status:"approved"` e ser entregue (`delivered:true`), o ingresso permanece `ticket_status:"cancelled"` (jamais volta a `confirmed`) e `occupied_seats` permanece `0`.

---

### `F3-V07` — Esgotamento de vagas (0 disponíveis, inclusive por `pending`) — **PASS**

**Evidência (evento `E_SOLD` com capacity=1 ocupada por cartão lento `0004`):**

```
1) Vitrine HTML:  <p class="sold-out">Ingressos esgotados</p>
                  OK: formulario ausente para evento esgotado
2) JSON purchase:  {"error":"sold_out","message":"Ingressos esgotados"} 409
3) HTML form:      <div class="errors">Ingressos esgotados</div>  HTTP_CODE:409
4) DB:             occupied_seats=1, capacity=1, tickets=1
```

Critérios atendidos: vitrine exibe literalmente `Ingressos esgotados` e não renderiza o formulário; JSON → `409 sold_out`; HTML → `409` com `Ingressos esgotados`; banco confirma `occupied_seats=1`, `capacity=1`, `1` ingresso.

---

### `F3-V08` — PROVA DE R07 SOB CONCORRÊNCIA (30 compras, lotação 5, 2 rodadas) — **PASS**

**Evidência (contagem HTTP nas duas rodadas):**

```
=== Rodada 1 (evt_645b45004d4e) ===
      5 202
     25 409
Estado imediato: capacity=5, occupied_seats=5, total_tickets=5, distinct_codes=5
Após confirmação: capacity=5, occupied_seats=5, confirmed_tickets=5

=== Rodada 2 (evt_5bd46d51674e) ===
      5 202
     25 409
Estado imediato: capacity=5, occupied_seats=5, total_tickets=5, distinct_codes=5
Após confirmação: capacity=5, occupied_seats=5, confirmed_tickets=5
```

Critérios atendidos (em ambas as rodadas): exatamente `5 202` / `25 409` (zero `500`, zero `202` extras); `occupied_seats=5 ≤ capacity=5`; `confirmed_tickets=5`.

---

### `F3-V09` — Código único, "Meus ingressos" (status em português, reload) e isolamento — **PASS**

**Evidência:**

Códigos gerados, todos distintos:

```
CODES: new_ok=RCHWCQ47 new_no=8WTSXTXX other=2ZCKCRVZ api=643E53EG
```

`GET /my-tickets` (participante novo) — isolamento e exibição:

```
evento "Noite do Samba V09" presente ✓
código RCHWCQ47 (C_NEW_OK) presente ✓
código 8WTSXTXX (C_NEW_NO) presente ✓
OK: isolado de outro participante (C_OTHER não vazou)
OK: isolado de ingresso partner_api (C_API não vazou)
status presentes: confirmado (1), recusado (1)
```

> Sobre "status inicial `pendente`": com a latência acelerada, os cartões rápidos `0001`/`0002` resolvem em ~200–400 ms, de modo que a consulta imediata a `/my-tickets` já reflete `confirmado`/`recusado` (o que comprova exatamente o **reload** do critério 3). O estado inicial `pending` é provado diretamente pelas respostas `202` das compras (`"status":"pending"`), e a renderização do rótulo `pendente` foi verificada de forma suplementar com um cartão lento `0003`:

```
SLOW purchase result: pending|EDQC9CAC
GET /my-tickets imediato → <span class="badge badge-pending">pendente</span>  ✓
```

Controle de acesso e unicidade global:

```
visitor:401
organizer:403
SELECT count(*) AS total, count(DISTINCT code) AS unique_codes FROM tickets;
 total | unique_codes
    22 |           22
```

Critérios atendidos: 4 códigos distintos, `total === unique_codes` no banco; `/my-tickets` exibe apenas os ingressos próprios (nunca `C_OTHER`/`C_API`); status em português (`pendente`, `confirmado`, `recusado`) renderizados; visitante `401` e organizador `403`.

---

### `F3-V10` — Snapshot imutável de preço frente à alteração posterior do evento — **PASS**

**Evidência:**

```
T_OLD=tkt_950a9a7aa250  T_NEW=tkt_018c114cd73c  (preço alterado 10000 → 15000 entre as compras)

 id                | price_cents
 tkt_950a9a7aa250  | 10000   (T_OLD — inalterado)
 tkt_018c114cd73c  | 15000   (T_NEW)
```

Critérios atendidos: `T_OLD` mantém `price_cents=10000`; `T_NEW` registra `price_cents=15000`.

---

### `F3-V11` — Sincronia de lotação entre F3 e edição em F1 — **PASS**

**Evidência:**

```
1) Reduzir capacity 2 → 1: {"error":"capacity_below_occupied","messages":["A lotação não pode ser menor que as vagas ocupadas (2)."]} 422
2) Aumentar capacity → 3:   {"event":{...,"capacity":3,"occupiedSeats":2,"availableSeats":1,...}} 200
3) 3ª compra em F3:         {"ticketId":"tkt_ff170c8d60e2",...,"status":"pending",...} 202
   events.occupied_seats → 3
```

Critérios atendidos: redução → `422 capacity_below_occupied`; aumento → `200` `availableSeats:1`; 3ª compra → `202` e `occupied_seats=3`.

---

### `F3-V12` — Fluxo HTML web (303 /my-tickets) e invariante SQL de R05 — **PASS**

**Evidência:**

```
Vitrine: <form method="POST" action="/events/evt_9c7667e07933/purchase" class="purchase-form"> ✓
HTML form POST:
  HTTP/1.1 303 See Other
  location: /my-tickets

Invariante R05 (0 linhas esperadas):
  id | occupied_seats | canonical_occupied
  ---+----------------+--------------------
  (0 rows)
```

Critérios atendidos: vitrine renderiza o `<form>` de compra; `POST` HTML responde `303 See Other` com `Location: /my-tickets`; consulta de divergência do invariante `R05` retorna **0 linhas**.

---

### `F3-V13` — Gates automatizados (typecheck, lint, testes) — **PASS**

**Evidência:**

```
[gates] 1/3 Typecheck...   (tsc --noEmit)              ✓
[gates] 2/3 Lint...        (eslint src tests)          ✓
[gates] 3/3 Testes...      (vitest run)                ✓
 Test Files  14 passed (14)
      Tests  103 passed (103)
GATES_EXIT_CODE=0
```

Suítes da Wave 0 e da F3 executadas e aprovadas, sem regressões: `health` (1), `events` (9), `f2-auth` (8), `gateway.unit` (9), `gateway.integration` (9), `tickets.unit` (6), `tickets.integration` (7), `tickets.concurrency` (2) — além das suítes Wave 2 (`cancellation`, `checkin.*`, `panel.*`, `f8-partner-api`).

---

## Mapeamento PRD → Itens (veredito)

| Critério | Itens | Veredito |
|---|---|---|
| `F3-CA01` (R05, R06) | V02, V12, V13 | PASS |
| `F3-CA02` (R06) | V03, V13 | PASS |
| `F3-CA03` (R02, R06) | V04, V13 | PASS |
| `F3-CA04` (R05, R08) | V05, V06, V13 | PASS |
| `F3-CA05` (R07) | V07, V13 | PASS |
| `F3-CA06` (R07) | V08, V13 | PASS |
| `F3-CA07` (R09) | V09, V12, V13 | PASS |
| `F3-CA08` (R03) | V10, V13 | PASS |
| `CF-01` (F1 → F3) | V02, V04 | PASS |
| `CF-02` (F1 → F3) | V11 | PASS |
| `CF-03` (F4 → F3) | V05, V09 | PASS |
| `CF-12` (F2 ↔ F3) | V09 | PASS |

---

## Conclusão

**APROVADO.** Todos os itens verificáveis do contrato (`F3-V01` a `F3-V13`) foram executados e passaram com evidência concreta (códigos HTTP, corpos JSON, saídas SQL e contagem da rajada de concorrência `5 202 / 25 409`), bem como os critérios `F3-CA01`–`F3-CA08` e os cross-feature `CF-01`, `CF-02`, `CF-03` e `CF-12`. Os gates (`typecheck`, `lint`, `vitest run`) passaram integralmente (103 testes). Não há itens `FAIL`.

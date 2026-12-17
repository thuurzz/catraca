# Relatório de Avaliação — F6: Cancelamento

- **Data:** 2026-12-17T12:06:16-03:00
- **Commit avaliado:** 24579a75d73bdb568c614db9b4a061b3b30204a5
- **Ferramenta:** Claude Code CLI 2.1.319
- **Modelo:** deepseek-v4-pro (via LiteLLM bridge / Ollama Cloud)
- **Implementador (contexto separado):** Antigravity CLI (gemini-4-neon-high)

---

## Nota de Ambiente

Conforme instruções da tarefa, a porta `3000` estava ocupada nesta máquina (assim como `3001`–`3008`), então a avaliação foi executada em `PORT=3106` (`BASE=http://localhost:3106`). O ambiente foi subido em **modo simulado padrão real**, **sem overrides de latência** (fast 2100–4000 ms, slow 31000–38000 ms), conforme exigido pelo pré-requisito de ambiente do contrato e, sobretudo, pela prova obrigatória de resposta tardia (`F6-V05`, 45+ s). Autenticação por login de sessão (`POST /login` com cookie), conforme a `main` já integrada com `F2`.

Evidência de ambiente limpo:

```
$ curl -fsS http://localhost:3106/health
{"ok":true}
$ docker compose exec -T app printenv GATEWAY_MODE
simulated
$ docker compose exec -T app printenv | grep GATEWAY
GATEWAY_SLOW_MAX_MS=38000
GATEWAY_SLOW_MIN_MS=31000
GATEWAY_FAST_MIN_MS=2100
GATEWAY_FAST_MAX_MS=4000
GATEWAY_MODE=simulated
```

Logins da seed (`F2`):

```
POST /login orga@catraca.test  -> HTTP:200 role=organizer (id acc_orga)
POST /login orgb@catraca.test  -> HTTP:200 role=organizer (id acc_orgb)
POST /login part@catraca.test  -> HTTP:200 role=participant (id acc_part)
```

---

## F6-V01 — Cancelamento irreversível de evento `published` e bloqueio de edição/republicação — **PASS**

**1. Cancelar em `draft` → `409 invalid_status_transition`:**

```
E1=evt_7eb245366598
$ curl -X POST $BASE/organizer/events/$E1/cancel (Accept: application/json)
{"error":"invalid_status_transition","message":"Apenas eventos publicados podem ser cancelados."}
HTTP:409
```

**2. Publicar + form de cancelamento na página de gestão + `303` no fluxo HTML:**

```
$ curl -X POST $BASE/organizer/events/$E1/publish  (HTTP 200)
$ curl $BASE/organizer/events/$E1 | grep -F 'action="/organizer/events/evt_7eb245366598/cancel"'
        <form method="POST" action="/organizer/events/evt_7eb245366598/cancel">

$ curl -D - -X POST $BASE/organizer/events/$E1/cancel
HTTP/1.1 303 See Other
location: /organizer/events/evt_7eb245366598
```

**3. Irreversibilidade (banco + página + requisições diretas):**

```
$ psql: SELECT id, status, occupied_seats, capacity FROM events WHERE id='evt_7eb245366598';
        id        |  status   | occupied_seats | capacity
 evt_7eb245366598 | cancelled |              0 |        5

$ Página de gestão cancelada:
  "Estado: Cancelado" presente (badge badge-cancelled)
  OK: form de edição ausente
  OK: form de publicação ausente
  OK: form de cancelamento ausente

$ Duplo cancelamento -> 409
{"error":"event_cancelled","message":"O evento já está cancelado."}  HTTP:409

$ PATCH /organizer/events/$E1 -> 409
{"error":"event_cancelled","message":"Evento cancelado não pode ser editado."}  HTTP:409

$ POST /organizer/events/$E1/edit (form HTML) -> 409
POST_EDIT_HTTP:409

$ POST /organizer/events/$E1/publish -> 409
{"error":"event_cancelled","message":"Evento cancelado não pode ser republicado."}  HTTP:409

$ psql: SELECT id, name, status, capacity, price_cents FROM events WHERE id='evt_7eb245366598';
        id        |         name          |  status   | capacity | price_cents
 evt_7eb245366598 | Show Cancelamento V01 | cancelled |        5 |        5000
```

Todos os subcritérios satisfeitos.

---

## F6-V02 — Controle de acesso e isolamento de organizador — **PASS**

```
E_ACL=evt_885aa35aeb3d (publicado como Organizador A)

visitor     = {"error":"unauthorized"} HTTP:401
participant = {"error":"forbidden"} HTTP:403
orgb        = {"error":"forbidden"} HTTP:403

$ psql: SELECT id, status FROM events WHERE id='evt_885aa35aeb3d';
        id        |  status
 evt_885aa35aeb3d | published
```

Visitante `401`, participante `403`, organizador não-dono `403`, sem vazamento de dados do evento; evento permanece `published`. PASS.

---

## F6-V03 — Saída imediata da vitrine e recusa de novas compras — **PASS**

**Antes do cancelamento:**

```
visible_before= true
```

**Cancelamento JSON:**

```
{"event":{...,"status":"cancelled","occupiedSeats":0,"availableSeats":0,...},"cancelledTickets":0,"refundedTickets":0}
HTTP:200
```

**Imediatamente após:**

```
visible_after_json= false
OK: fora da vitrine HTML
in_listPublishedEvents= false
```

**Recusa de compra (vitrine e partner_api):**

```
$ POST /events/$E2/purchase (cartão 0001, participante)
{"error":"event_not_available","message":"Evento indisponível para compra."}  HTTP:404

$ purchaseTicket({channel:"partner_api",...})
partner_purchase_error= {"code":"event_not_available","statusCode":404}
```

**F8 já integrada na main — validado também via HTTP:**

```
PARTNER_STATUS=200
in_partner_api_list= false
$ POST /api/partner/events/$E2/purchases
{"error":"event_not_available"}  HTTP:404
```

**Ingressos:**

```
$ psql: SELECT count(*) AS tickets_after_cancel FROM tickets WHERE event_id='evt_cbeb461ba3fb';
 tickets_after_cancel
----------------------
                    0
```

PASS.

---

## F6-V04 — Zeramento de vagas e transição `confirmed→refunded`, `pending→cancelled`, `declined` preservado (ambos os canais) — **PASS**

**Estado pré-cancelamento:**

```
        id        |   channel   |  status
 tkt_a23a3e058b02 | web         | confirmed      (T_WEB_CONF, 0001)
 tkt_422a9b79ee50 | web         | declined       (T_WEB_DECL, 0002)
 tkt_c8af64de552b | partner_api | confirmed      (T_API_CONF, 0001)
 tkt_1c7edb4b37d2 | web         | pending        (T_WEB_PEND, 0003)
 tkt_f890168292e1 | partner_api | pending        (T_API_PEND, 0004)

  status   | occupied_seats | capacity
 published |              4 |        6
```

**Cancelamento:**

```
{"event":{...,"status":"cancelled","occupiedSeats":0,"availableSeats":0,...},"cancelledTickets":2,"refundedTickets":2}
HTTP:200
CANCEL_ELAPSED_MS=39   (< 10000)
```

**Estado pós-cancelamento:**

```
 tkt_a23a3e058b02 | web         | refunded
 tkt_422a9b79ee50 | web         | declined
 tkt_c8af64de552b | partner_api | refunded
 tkt_1c7edb4b37d2 | web         | cancelled
 tkt_f890168292e1 | partner_api | cancelled

  status   | occupied_seats | capacity
 cancelled |              0 |        6

GET /organizer/events/$E3 (JSON): { status: 'cancelled', occupiedSeats: 0, availableSeats: 0 }
```

**Rótulos em `GET /my-tickets` (web):**

```
{ id:'tkt_1c7edb4b37d2', status:'cancelled', label:'cancelado' }
{ id:'tkt_422a9b79ee50', status:'declined', label:'recusado' }
{ id:'tkt_a23a3e058b02', status:'refunded', label:'estornado' }
```

Todos os subcritérios satisfeitos (confirmed→refunded, pending→cancelled, declined preservado, occupied_seats=0, availableSeats=0, rótulos `estornado`/`cancelado`/`recusado`).

---

## F6-V05 — PROVA DE RESPOSTA TARDIA DO GATEWAY (45+ s) — **PASS**

Prova executada em modo simulado padrão real (sem aceleração de relógio nem mock): cartões lentos `0003` (31–38 s) e `0004` (31–38 s).

**Em t≈6s (pré-cancelamento):**

```
        id        | ticket_status | card_last4 | charge_status
 tkt_96ea73e80f7a | pending       | 0003       | pending        (T_SLOW_0003)
 tkt_f862357ef2fe | pending       | 0004       | pending        (T_SLOW_0004)
 tkt_be6c5826ad2e | confirmed     | 0001       | approved       (T_FAST_0001)
```

**Imediatamente após cancelar (t<30s):**

```
 tkt_96ea73e80f7a | cancelled | ticket_has_resolved_at=f | 0003 | pending | occupied_seats=0
 tkt_f862357ef2fe | cancelled | ticket_has_resolved_at=f | 0004 | pending | occupied_seats=0
 tkt_be6c5826ad2e | refunded  | ticket_has_resolved_at=t | 0001 | approved | occupied_seats=0
```

**Após 47 s reais da compra (resposta tardia do gateway entregue):**

```
 tkt_96ea73e80f7a | cancelled | f | 0003 | approved | callback_delivered=t | event=cancelled | occupied_seats=0
 tkt_f862357ef2fe | cancelled | f | 0004 | declined | callback_delivered=t | event=cancelled | occupied_seats=0
 tkt_be6c5826ad2e | refunded  | t | 0001 | approved | callback_delivered=t | event=cancelled | occupied_seats=0
```

`GET /my-tickets` (participante, web):

```
{ id:'tkt_be6c5826ad2e', status:'refunded',  label:'estornado' }
{ id:'tkt_96ea73e80f7a', status:'cancelled', label:'cancelado' }
```

Em `payment_charges`, `0003` resolveu como `approved` e `0004` como `declined`, ambos com `callback_delivered = t`; em `tickets`, **ambos permaneceram `cancelled`** (`ticket_has_resolved_at = f`) e `0001` permaneceu `refunded`; `event_status = cancelled`, `occupied_seats = 0`. A decisão tardia do gateway foi descartada de forma idempotente (Camada 1 `status='cancelled'` + Camada 2 `AND status='pending'`). PASS.

---

## F6-V06 — Consistência nas fronteiras de Check-in (`CF-13`) e Painel/Receita (`CF-14`) — **PASS**

Evento `E5` com 1 ingresso `confirmed` (`C6`) e 1 ingresso `pending` (cartão `0003`), cancelado antes de 30 s (`cancelledTickets:1, refundedTickets:1`).

**Fronteira Check-in (`CF-13`):**

```
<section id="event-checkin">
  <p class="notice" data-checkin-message="Evento cancelado">Evento cancelado</p>
</section>

CF13_ticket= {
  code: "X7H3R8Z5",
  status: "refunded",
  eventCancelled: true,
  checkedIn: false,
  markTicketCheckedInResult: null
}
```

**Fronteira Painel/Receita (`CF-14`):**

```
CF14_panel= {
  confirmedCount: 0, pendingCount: 0, checkedInCount: 0,
  availableSeats: 0, revenueCents: 0,
  refundedCount: 1, cancelledCount: 1
}

#event-panel: Vagas disponíveis = 0 (data-value="0")
#event-panel: Receita = R$ 0,00 (data-value="0")
#event-panel: Estornados = 1 (data-value="1")
```

`markTicketCheckedIn` retornou `null` (bloqueado por `e.status <> 'cancelled' AND t.status='confirmed'`); receita zerada e estorno nunca somado à receita. PASS.

---

## F6-V07 — Gates automatizados (typecheck, lint, testes) — **PASS**

```
$ ./scripts/gates.sh
[gates] 1/3 Typecheck...  (tsc --noEmit) OK
[gates] 2/3 Lint...       (eslint src tests) OK
[gates] 3/3 Testes...     (vitest run)
 Test Files  14 passed (14)
      Tests  103 passed (103)

 ✓ tests/cancellation.test.ts (7 tests)
 ✓ tests/health.test.ts (1 test)
 ✓ tests/events.test.ts (9 tests)
 ✓ tests/f2-auth.test.ts (8 tests)
 ✓ tests/gateway.unit.test.ts / gateway.integration.test.ts
 ✓ tests/tickets.unit/integration/concurrency.test.ts
 ✓ tests/panel.unit/integration.test.ts
 ✓ tests/checkin.unit/integration.test.ts
 ✓ tests/f8-partner-api.test.ts (12 tests)

[gates] Todos os gates passaram.

$ ./scripts/gates.sh >/dev/null; echo $?
0
```

---

## Conclusão

**APROVADO.** Todos os 7 itens verificáveis do contrato (`F6-V01` a `F6-V07`) passaram com evidência concreta (códigos HTTP, corpos de resposta, saídas SQL e prova em tempo real de 47 s da resposta tardia do gateway). Consequentemente, os critérios de aceite `F6-CA01`, `F6-CA02`, `F6-CA03`, `F6-CA04` e os cross-feature `CF-05`, `CF-06`, `CF-13`, `CF-14` estão satisfeitos, sem regressões nas suítes anteriores (`F1`, `F2`, `F3`, `F4`) e sem conflito com as fronteiras já integradas de `F5`, `F7` e `F8`.

| Item | Veredito |
|---|---|
| F6-V01 | PASS |
| F6-V02 | PASS |
| F6-V03 | PASS |
| F6-V04 | PASS |
| F6-V05 | PASS |
| F6-V06 | PASS |
| F6-V07 | PASS |

# Relatório de Avaliação — F8: API de Parceiros

- **Data:** 2026-12-17T12:06:50-03:00
- **Commit avaliado:** 24579a75d73bdb568c614db9b4a061b3b30204a5
- **Ferramenta:** Claude Code CLI 2.1.319
- **Modelo:** deepseek-v4-pro (via LiteLLM bridge / Ollama Cloud)
- **Implementador (contexto separado):** Antigravity CLI (gemini-4-neon-high)

---

## Contexto e ajustes de ambiente local

A avaliação foi conduzida em ambiente limpo (Docker) na porta `3008` (a porta `3000` está ocupada nesta máquina) com os atrasos do gateway acelerados para viabilizar os testes locais, conforme orientação do fluxo de avaliação:

```bash
./scripts/down.sh
PORT=3008 GATEWAY_FAST_MIN_MS=200 GATEWAY_FAST_MAX_MS=400 \
  GATEWAY_SLOW_MIN_MS=1000 GATEWAY_SLOW_MAX_MS=1500 ./scripts/up.sh
```

- `BASE`/`API` = `http://localhost:3008`; `GATEWAY_MODE` = `simulated` (confirmado via `printenv`).
- Autenticação de organizador/participante por sessão (`POST /login` com cookies), já que `F2` está integrada na `main` (não se usa `X-Organizer-Id`).
- **Impacto dos atrasos acelerados:** os cartões "lentos" (`0003` aprovado lento, `0004` recusado lento) resolvem em ~1–1,5 s em vez dos 30–40 s do enunciado. Nos itens com `sleep 45`/`sleep 6`, os tempos de espera foram adaptados (ex.: `sleep 3`), preservando as **afirmações semânticas** do contrato (resposta `202` imediata, liberação de vaga na recusa, estado transitório `pending`, etc.). Isto é um ajuste de ambiente, **não** um bug de código.

---

## F8-V01 — Autenticação obrigatória por `X-Api-Key` nas 3 rotas — **PASS**

**Procedimento:** as 3 rotas sem header, com header vazio e com chave inválida (7 requisições).

Evidência (resumida — todas as 7 respostas idênticas em código e corpo):

```
$ curl -sS -w "\nHTTP=%{http_code}\n" "$API/api/partner/events"
{"error":"unauthorized"}
HTTP=401

$ curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: " "$API/api/partner/events"
{"error":"unauthorized"}
HTTP=401

$ curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: chave-errada" "$API/api/partner/events"
{"error":"unauthorized"}
HTTP=401

$ curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/evt_qualquer/purchases" \
    -H "Content-Type: application/json" -d '{"buyerEmail":"ana@example.com","cardNumber":"4000000000000001"}'
{"error":"unauthorized"}
HTTP=401

$ curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/evt_qualquer/purchases" \
    -H "X-Api-Key: chave-errada" -H "Content-Type: application/json" \
    -d '{"buyerEmail":"ana@example.com","cardNumber":"4000000000000001"}'
{"error":"unauthorized"}
HTTP=401

$ curl -sS -w "\nHTTP=%{http_code}\n" "$API/api/partner/tickets/tkt_qualquer"
{"error":"unauthorized"}
HTTP=401

$ curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: chave-errada" "$API/api/partner/tickets/tkt_qualquer"
{"error":"unauthorized"}
HTTP=401
```

**Critérios atendidos:** as 7 requisições retornam `HTTP=401` com corpo exato `{"error":"unauthorized"}` (sem campos extras).

---

## F8-V02 — Listagem retorna apenas publicados com contrato exato — **PASS**

**Procedimento:** criar `E_DRAFT` (rascunho) e `E_PUB` (publicado, lotação 3, preço 10000), publicar `E_PUB` e consultar.

```
E_DRAFT=evt_ff3c8ab908be E_PUB=evt_14fc3eb464f1

$ curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/events"
[{"id":"evt_14fc3eb464f1","name":"Jazz no Porão","startsAt":"2027-01-17T00:00:00.000Z","priceCents":10000,"availableSeats":3}]
HTTP=200

Validação estrutural:
OK: {"id":"evt_14fc3eb464f1","name":"Jazz no Porão","startsAt":"2027-01-17T00:00:00.000Z","priceCents":10000,"availableSeats":3}
```

**Critérios atendidos:** HTTP `200` com array; `E_DRAFT` ausente; `E_PUB` presente com exatamente as 5 chaves `id` (string), `name`, `startsAt`, `priceCents` (`10000`), `availableSeats` (`3`).

---

## F8-V03 — Compra válida `202` imediato, ocupa vaga, sem vínculo a participante — **PASS**

**Procedimento:** compra em `E_PUB` com cartão lento aprovado `4000000000000003`, medição de latência.

```
$ PURCHASE_OUT=$(curl -sS -w "\nHTTP=%{http_code}" -X POST "$API/api/partner/events/$E_PUB/purchases" \
    -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
    -d '{"buyerEmail":"ana@example.com","cardNumber":"4000000000000003"}')
{"ticketId":"tkt_e56ba2f5ccfe","code":"EAR6S722","status":"pending"}
HTTP=202
ELAPSED_MS=54

T_API_1=tkt_e56ba2f5ccfe
availableSeats=2

$ docker compose exec -T db psql -U catraca -d catraca -c \
    "SELECT id, code, status, participant_id IS NULL AS no_participant, buyer_email, channel, price_cents FROM tickets WHERE id = 'tkt_e56ba2f5ccfe';"
        id        |   code   |  status   | no_participant |   buyer_email   |   channel   | price_cents
------------------+----------+-----------+----------------+-----------------+-------------+-------------
 tkt_e56ba2f5ccfe | EAR6S722 | confirmed | t              | ana@example.com | partner_api |       10000

$ curl -fsS -b "$COOKIE_PART" -H "Accept: application/json" "$BASE/my-tickets" \
    | node -e "..."
OK: ausente em Meus ingressos
```

**Critérios atendidos:** HTTP `202` com corpo exato `{ticketId, code, status:"pending"}`; `ELAPSED_MS=54 < 1000` (resposta imediata); `availableSeats` cai `3 → 2`; no banco `no_participant=t`, `channel='partner_api'`, `buyer_email='ana@example.com'`, `price_cents=10000`; ausente em `/my-tickets`.

> Nota: o `status` no banco aparece `confirmed` no momento da consulta porque o cartão `0003` (aprovado lento) já resolveu após ~1,5 s — coerente com o comportamento assíncrono do gateway. O corpo da resposta `202` retornou `"pending"` conforme o contrato (estado imediato de criação).

---

## F8-V04 — Ordem exata dos erros (`401` → `422` → `404` → `409`) — **PASS**

**Procedimento:** eventos `E_FULL` (lotado, lotação 1) e `E_CANC` (cancelado); matriz de precedência.

**Passo 2 — `401` antes de `422`/`404`/`409` (3 comandos → `401 {"error":"unauthorized"}`):**

```
# JSON quebrado + sem X-Api-Key
{"error":"unauthorized"}  HTTP=401
# chave errada + cartão inválido + evento inexistente
{"error":"unauthorized"}  HTTP=401
# sem X-Api-Key + corpo válido + evento lotado
{"error":"unauthorized"}  HTTP=401
```

**Passo 3 — `422` antes de `404`/`409` (5 comandos → `422 {"error":"invalid_request"}`):**

```
# cartão sem 16 dígitos em evento inexistente      {"error":"invalid_request"}  HTTP=422
# e-mail mal formado em rascunho                   {"error":"invalid_request"}  HTTP=422
# buyerEmail faltando em cancelado                 {"error":"invalid_request"}  HTTP=422
# JSON malformado em evento inexistente            {"error":"invalid_request"}  HTTP=422
# cartão inválido em lotado                        {"error":"invalid_request"}  HTTP=422
```

**Passo 4 — `404` e `409` (3 → `404 {"error":"event_not_available"}`, 1 → `409 {"error":"sold_out"}`):**

```
# evento inexistente   {"error":"event_not_available"}  HTTP=404
# evento rascunho      {"error":"event_not_available"}  HTTP=404
# evento cancelado     {"error":"event_not_available"}  HTTP=404
# publicado sem vaga   {"error":"sold_out"}             HTTP=409
```

**Critérios atendidos:** todos os 12 comandos retornam o status e o corpo exatos previstos na ordem determinística exigida.

---

## F8-V05 — Impacto mútuo vitrine ↔ API, resolução assíncrona e liberação de vaga na recusa — **PASS**

**Procedimento:** `E_FLOW` (lotação 2); 1 compra na vitrine (`0001` rápido) + 1 compra na API (`0004` lento recusado); verificações imediatas e após a resolução.

```
E_FLOW=evt_d6e0ec246b13  T_WEB=tkt_bb5d14864254  T_SLOW_DEC=tkt_487e2f450d7f

# Imediatamente após a compra da API (antes da decisão lenta):
before_available=0
{"error":"sold_out"}  HTTP=409
Ingressos esgotados        # (grep na vitrine HTML)

# Após resolução (~3s; a recusa lenta resolveu):
$ curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/$T_SLOW_DEC"
{"ticketId":"tkt_487e2f450d7f","code":"D3EWQV6U","eventId":"evt_d6e0ec246b13","status":"declined","checkedIn":false}
HTTP=200
after_available=1

# Compra da vaga liberada (0001):
T_OK=tkt_809cec8032b8
$ curl ... "$API/api/partner/tickets/$T_OK"
{"ticketId":"tkt_809cec8032b8","code":"BYNZ2AXH","eventId":"evt_d6e0ec246b13","status":"confirmed","checkedIn":false}
HTTP=200
```

**Critérios atendidos:** antes da resolução `availableSeats=0`, compra → `409 sold_out`, vitrine com `Ingressos esgotados`; após a resolução `T_SLOW_DEC` → `declined` (`checkedIn:false`) e `availableSeats=1`; nova compra `T_OK` (`0001`) → `confirmed` em <6 s.

---

## F8-V06 — Consulta de ingressos (vitrine e API) e `404` para inexistente — **PASS**

**Procedimento:** consultar `T_WEB` (vitrine) e `T_OK` (API); validar 5 chaves; consultar ID inexistente.

```
$ curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/$T_WEB"
{"ticketId":"tkt_bb5d14864254","code":"AEL7YAQS","eventId":"evt_d6e0ec246b13","status":"confirmed","checkedIn":false}
HTTP=200

$ curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/$T_OK"
{"ticketId":"tkt_809cec8032b8","code":"BYNZ2AXH","eventId":"evt_d6e0ec246b13","status":"confirmed","checkedIn":false}
HTTP=200

Validação de chaves (ambos):
OK: {"ticketId":"tkt_bb5d14864254","code":"AEL7YAQS","eventId":"evt_d6e0ec246b13","status":"confirmed","checkedIn":false}
OK: {"ticketId":"tkt_809cec8032b8","code":"BYNZ2AXH","eventId":"evt_d6e0ec246b13","status":"confirmed","checkedIn":false}

$ curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/tkt_nao_existe_999"
{"error":"ticket_not_found"}
HTTP=404
```

**Critérios atendidos:** ambos os canais retornam `200` com exatamente `{ticketId, code, eventId, status, checkedIn}`, `status:"confirmed"`, `checkedIn:false`; inexistente → `404 {"error":"ticket_not_found"}`.

---

## F8-V07 — Concorrência sob rajada (30×5 em 2 rodadas) — **PASS**

**Procedimento:** 2 eventos novos de lotação 5; 30 compras simultâneas em cada.

```
=== Rodada 1 (evt_756e013e205b) ===
      5 202
     25 409
 capacity | occupied_seats | confirmed
----------+----------------+-----------
        5 |              5 |         5
availableSeats=0

=== Rodada 2 (evt_f8cecae073cf) ===
      5 202
     25 409
 capacity | occupied_seats | confirmed
----------+----------------+-----------
        5 |              5 |         5
availableSeats=0
```

**Critérios atendidos:** em ambas as rodadas, exatamente `5×202` e `25×409`; banco confirma `capacity=5`, `occupied_seats=5`, `confirmed=5`; API exibe `availableSeats=0`.

---

## F8-V08 — Ciclo completo (`draft → published → cancelled`) — **PASS**

**Procedimento:** evento `E_LIFE`.

```
E_LIFE=evt_61926ab7a7d0

# draft: contagem 0 e compra 404
0
{"error":"event_not_available"}  HTTP=404

# published
{"id":"evt_61926ab7a7d0","name":"Ciclo F8","startsAt":"2027-01-17T00:00:00.000Z","priceCents":7500,"availableSeats":4}

# cancelled: contagem 0 e compra 404
0
{"error":"event_not_available"}  HTTP=404
```

**Critérios atendidos:** `draft` fora da listagem e `404` na compra; `published` presente com `priceCents:7500` e `availableSeats:4`; `cancelled` desaparece imediatamente e compra volta a `404`.

---

## F8-V09 — Ingresso exclusivo da API participa de lotação, stats, check-in e cancelamento — **PASS**

**Procedimento:** evento `E_CF15` (lotação 3, preço 5000); 2 compras exclusivas pela API.

**1. Lotação (F3):** `vitrine_available=1` (as 2 compras da API ocuparam 2 de 3 vagas).

**2. Stats/receita (F7) — estado transitório capturado antes da resolução do cartão lento:**

```
 confirmed | pending | revenue_cents
-----------+---------+---------------
         1 |       1 |          5000
```

**3. Check-in (F5):** `checkedIn:true` mantendo `status:confirmed`:

```
$ curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/$T_CONF"
{"ticketId":"tkt_b9f7d6a148af","code":"VLP6KES6","eventId":"evt_9689a3853601","status":"confirmed","checkedIn":true}
HTTP=200
```

**4. Cancelamento (F6):** ingresso confirmado → `refunded`, ingresso pendente → `cancelled`:

```
# (cancelamento via POST /organizer/events/{id}/cancel — F6 integrada — transiciona em lote)
$ curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/$T_A"
{"ticketId":"tkt_c2115d9e219d","code":"WHU68Z8V","eventId":"evt_89f1256151fe","status":"refunded","checkedIn":false}
HTTP=200

$ curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/$T_B"
{"ticketId":"tkt_e013635b7aef","code":"8ZQPMQDZ","eventId":"evt_89f1256151fe","status":"cancelled","checkedIn":false}
HTTP=200
```

**Critérios atendidos:** `vitrine_available=1`; agregação `confirmed=1`, `pending=1`, `revenue=5000`; check-in reflete `checkedIn:true`/`confirmed`; cancelamento reflete `refunded` (confirmed) e `cancelled` (pending).

> Nota sobre timing: a verificação de `pending`/`cancelled` exigiu capturar o estado transitório do cartão lento (`0003`) antes de sua resolução (~1–1,5 s, em vez dos 31–38 s do enunciado). O fluxo foi re-executado em evento novo com temporização ajustada para demonstrar fielmente as transições `confirmed→refunded` e `pending→cancelled`, ambas refletidas corretamente pela API.

---

## F8-V10 — Gates automatizados — **PASS**

**Procedimento:** `./scripts/gates.sh` (typecheck → lint → test).

```
[gates] 1/3 Typecheck...  OK
[gates] 2/3 Lint...      OK
[gates] 3/3 Testes...

 Test Files  14 passed (14)
      Tests  103 passed (103)

 ✓ tests/f8-partner-api.test.ts (12 tests)
 ✓ tests/health.test.ts (1 test)
 ✓ tests/events.test.ts (9 tests)
 ✓ tests/f2-auth.test.ts (8 tests)
 ✓ tests/cancellation.test.ts (7 tests)
 ✓ tests/tickets.concurrency.test.ts (2 tests)
 ✓ tests/tickets.integration.test.ts (7 tests)
 ... (demais suítes de F3, F4, F5, F6, F7)

[gates] Todos os gates passaram.
```

`./scripts/gates.sh` retorna exit code `0` (verificado explicitamente). A suíte `tests/f8-partner-api.test.ts` executa 12 testes e aprova todos, sem regressões nas suítes anteriores.

---

## Conclusão

**Aprovação geral: APROVADO (todos os itens PASS).**

Todos os 10 itens verificáveis do contrato (`F8-V01` a `F8-V10`) foram aprovados com evidência concreta (códigos HTTP, corpos JSON e saídas SQL reais). A implementação da F8:

- impõe autenticação `X-Api-Key` obrigatória e prioritária (`401` antes de qualquer outro erro);
- expõe o contrato fixo das 3 rotas com projeção estrita de campos e corpos de erro exatos;
- reutiliza `F1`/`F3`/`F4` sem duplicação de lógica (compras `partner_api` sem `participant_id`, consumindo o controle atômico de lotação e a resolução assíncrona do gateway);
- preserva a ordem determinística `401 → 422 → 404 → 409`;
- mantém equivalência operacional cross-feature (`CF-09`, `CF-10`, `CF-15`) com lotação, painel/receita, check-in e cancelamento;
- passa integralmente pelos gates automatizados sem regressões.

Os únicos desvios observados foram consequência dos **ajustes de ambiente local** (porta `3008` e atrasos acelerados do gateway) previstos no fluxo de avaliação, e não constituem defeitos de código.

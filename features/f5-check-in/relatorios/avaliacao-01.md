# Relatório de Avaliação — F5: Check-in

- **Data:** 2026-12-17T12:06:35-03:00
- **Commit avaliado:** 24579a75d73bdb568c614db9b4a061b3b30204a5
- **Ferramenta:** Claude Code CLI 2.1.319
- **Modelo:** deepseek-v4-pro (via LiteLLM bridge / Ollama Cloud)
- **Implementador (contexto separado):** Antigravity CLI (gemini-4-neon-high)

---

## Nota de ambiente

Ambiente limpo provisionado em `PORT=3005` (porta 3000 ocupada na máquina) com latência do gateway acelerada conforme orientação do avaliador: `GATEWAY_FAST_MIN_MS=200 GATEWAY_FAST_MAX_MS=400 GATEWAY_SLOW_MIN_MS=1000 GATEWAY_SLOW_MAX_MS=1500`. Autenticação via login de sessão (F2 integrada), não via `X-Organizer-Id`.

- `GET /health` → `{"ok":true}`; `GATEWAY_MODE` → `simulated`.
- Eventos base: `E1=evt_bea8111f27fb` (Orga A), `E2=evt_13999800a550` (Orgb B), `E3=evt_c3ce265be9e3` (Orga A, cancelado).

---

## F5-V01 — Regra 1: código inexistente, vazio ou de outro evento — **PASS**

Compra de 1 ingresso em `E2` (cartão `0001`), código `C_E2=R6W5HAN4`. Como Organizador A, submissões no check-in de `E1`:

```
code=[ZZZZZZZZ] => {"allowed":false,"outcome":"invalid_ticket","message":"Ingresso inválido para este evento","code":"ZZZZZZZZ","ticket":null} HTTP:200
code=[] => {"allowed":false,"outcome":"invalid_ticket","message":"Ingresso inválido para este evento","code":"","ticket":null} HTTP:200
code=[R6W5HAN4] => {"allowed":false,"outcome":"invalid_ticket","message":"Ingresso inválido para este evento","code":"R6W5HAN4","ticket":null} HTTP:200
```

PostgreSQL (`C_E2` inalterado):

```
   code   |     event_id     |  status   | checked_in
----------+------------------+-----------+------------
 R6W5HAN4 | evt_13999800a550 | confirmed | f
```

Todas as 3 respostas: HTTP `200`, `allowed:false`, `outcome:"invalid_ticket"`, `message:"Ingresso inválido para este evento"` (exato), `ticket:null`. `C_E2` mantém `status='confirmed'` e `checked_in=f`. **APROVADO.**

---

## F5-V02 — Regra 3: ingresso não confirmado (`pending`/`declined`) — **PASS**

`C_PEND=TC34LE7G` (cartão lento `0003`, `pending`) e `C_DECL=HRV2NLSY` (cartão `0002`, `declined`). Check-in imediato de `C_PEND` (ainda `pending`):

```
{"allowed":false,"outcome":"ticket_not_confirmed","message":"Ingresso não confirmado","code":"TC34LE7G","ticket":{"ticketId":"tkt_26b18dc3ea6a","code":"TC34LE7G","eventId":"evt_bea8111f27fb","status":"pending","checkedIn":false}}
HTTP:200
```

Após `sleep 6`, check-in de `C_DECL` (`declined`):

```
{"allowed":false,"outcome":"ticket_not_confirmed","message":"Ingresso não confirmado","code":"HRV2NLSY","ticket":{"ticketId":"tkt_3bc2fff9f643","code":"HRV2NLSY","eventId":"evt_bea8111f27fb","status":"declined","checkedIn":false}}
HTTP:200
```

PostgreSQL:

```
   code   |  status   | checked_in
----------+-----------+------------
 HRV2NLSY | declined  | f
 TC34LE7G | confirmed | f
```

Ambos retornam HTTP `200` com `outcome:"ticket_not_confirmed"` e `message:"Ingresso não confirmado"` (exato). Ambos permanecem `checked_in=f`. (`C_PEND` tornou-se `confirmed` após o `sleep 6` por resolução normal do gateway lento, sem check-in.) **APROVADO.**

---

## F5-V03 — Regra 5: 1ª leitura `confirmed` da vitrine (`web`) libera entrada — **PASS**

`C_WEB=KL9HWX2K` (cartão `0001`, `confirmed`). 1º check-in com espaços nas bordas (verificação de `trim`):

```
{"allowed":true,"outcome":"allowed","message":"Entrada liberada","code":"KL9HWX2K","ticket":{"ticketId":"tkt_b8d3a396f52f","code":"KL9HWX2K","eventId":"evt_bea8111f27fb","status":"confirmed","checkedIn":true}}
HTTP:200
```

PostgreSQL:

```
   code   | channel |  status   | checked_in
----------+---------+-----------+------------
 KL9HWX2K | web     | confirmed | t
```

HTTP `200`, `allowed:true`, `outcome:"allowed"`, `message:"Entrada liberada"` (exato), `ticket.status:"confirmed"`, `ticket.checkedIn:true`. No banco: `channel='web'`, `status='confirmed'` (inalterado), `checked_in=t`. **APROVADO.**

---

## F5-V04 — Regra 5: 1ª leitura `confirmed` do canal `partner_api` libera entrada — **PASS**

`C_API=S5U9G6LZ` criado via `purchaseTicket` com `channel:"partner_api"` (cartão `0001`). 1º check-in:

```
{"allowed":true,"outcome":"allowed","message":"Entrada liberada","code":"S5U9G6LZ","ticket":{"ticketId":"tkt_51d26d9c897b","code":"S5U9G6LZ","eventId":"evt_bea8111f27fb","status":"confirmed","checkedIn":true}}
HTTP:200
```

PostgreSQL:

```
   code   |   channel   | participant_id |  status   | checked_in
----------+-------------+----------------+-----------+------------
 S5U9G6LZ | partner_api |                | confirmed | t
```

HTTP `200`, `allowed:true`, `message:"Entrada liberada"` (exato). No banco: `channel='partner_api'`, `participant_id IS NULL`, `status='confirmed'`, `checked_in=t`. **APROVADO.**

---

## F5-V05 — Regra 4: 2ª leitura `Ingresso já utilizado`, sem duplicar contagem — **PASS**

`CHECKINS_BEFORE=2`. Reutilização de `C_WEB` (2×) e `C_API` (1×):

```
reused=[KL9HWX2K] => {"allowed":false,"outcome":"already_checked_in","message":"Ingresso já utilizado","code":"KL9HWX2K","ticket":{...,"status":"confirmed","checkedIn":true}} HTTP:200
reused=[KL9HWX2K] => {"allowed":false,"outcome":"already_checked_in","message":"Ingresso já utilizado","code":"KL9HWX2K","ticket":{...,"status":"confirmed","checkedIn":true}} HTTP:200
reused=[S5U9G6LZ] => {"allowed":false,"outcome":"already_checked_in","message":"Ingresso já utilizado","code":"S5U9G6LZ","ticket":{...,"status":"confirmed","checkedIn":true}} HTTP:200
```

`CHECKINS_AFTER=2` (estritamente igual a `CHECKINS_BEFORE`). Todas as 3 respostas: HTTP `200`, `outcome:"already_checked_in"`, `message:"Ingresso já utilizado"` (exato), `ticket.status:"confirmed"`, `ticket.checkedIn:true`. Sem incremento duplicado. **APROVADO.**

---

## F5-V06 — Regra 2: evento cancelado (`CF-13`) — **PASS**

`E3` criado/publicado, `C6=PU27W3BJ` (`0001` → `confirmed`) e `C5=GL36FVLC` (`0003` → `pending`). Cancelamento de `E3` (F6 já integrada: `cancelledTickets:1, refundedTickets:1`).

HTML de `GET /organizer/events/E3` (seção `#event-checkin`):

```html
<section id="event-checkin" class="panel">
  <h2>Check-in</h2>
  <p class="notice" data-checkin-message="Evento cancelado">Evento cancelado</p>
</section>
```

Check-in de `C6` (`refunded`) e `C5` (`cancelled`) em `E3` cancelado:

```
--- C6 (refunded) ---
{"allowed":false,"outcome":"event_cancelled","message":"Evento cancelado","code":"PU27W3BJ","ticket":{...,"status":"refunded","checkedIn":false}}
HTTP:200
--- C5 (cancelled) ---
{"allowed":false,"outcome":"event_cancelled","message":"Evento cancelado","code":"GL36FVLC","ticket":{...,"status":"cancelled","checkedIn":false}}
HTTP:200
```

PostgreSQL (inalterado, `checked_in=f`):

```
   code   |  status   | checked_in
----------+-----------+------------
 GL36FVLC | cancelled | f
 PU27W3BJ | refunded  | f
```

HTML exibe literalmente `Evento cancelado` no lugar do `<form>`. `POST` retorna HTTP `200`, `outcome:"event_cancelled"`, `message:"Evento cancelado"` (exato) — nunca `Entrada liberada` nem `Ingresso não confirmado`. `checked_in=f` em ambos. **APROVADO.**

---

## F5-V07 — Precedência estrita `1 → 2 → 3 → 4 → 5` — **PASS**

**`1 > 2`** (código inexistente / de outro evento em `E3` cancelado):

```
--- ZZZZZZZZ em E3 cancelado ---
{"allowed":false,"outcome":"invalid_ticket","message":"Ingresso inválido para este evento","code":"ZZZZZZZZ","ticket":null} HTTP:200
--- C_E2 (outro evento) em E3 cancelado ---
{"allowed":false,"outcome":"invalid_ticket","message":"Ingresso inválido para este evento","code":"R6W5HAN4","ticket":null} HTTP:200
```

**`2 > 4`** (`C6` com `status='confirmed'`, `checked_in=TRUE` em `E3` cancelado):

```
{"allowed":false,"outcome":"event_cancelled","message":"Evento cancelado","code":"PU27W3BJ","ticket":{...,"status":"confirmed","checkedIn":true}} HTTP:200
```

**`3 > 4`** (`C_DECL` `declined` com `checked_in=TRUE` em `E1` ativo):

```
{"allowed":false,"outcome":"ticket_not_confirmed","message":"Ingresso não confirmado","code":"HRV2NLSY","ticket":{...,"status":"declined","checkedIn":true}} HTTP:200
```

- `1 > 2`: `invalid_ticket` / `Ingresso inválido para este evento` (nunca `Evento cancelado`). ✓
- `2 > 4`: `event_cancelled` / `Evento cancelado` (nunca `Ingresso já utilizado`). ✓
- `3 > 4`: `ticket_not_confirmed` / `Ingresso não confirmado` (nunca `Ingresso já utilizado`). ✓
- Combinado com `F5-V06` (`2 > 3`) e `F5-V05` (`4 > 5`), fica comprovada a ordem estrita completa. **APROVADO.**

---

## F5-V08 — Fluxo HTML SSR (`/organizer/events/:id` e form `POST /check-in`) — **PASS**

`C_HTML=HX9T94DV` (cartão `0001`, `confirmed`). `GET /organizer/events/E1` renderiza:

```html
<form method="POST" action="/organizer/events/evt_bea8111f27fb/check-in" class="checkin-form">
  ...
  <input id="checkin-code" name="code" type="text" autocomplete="off" ... required value="" />
  ...
  <button type="submit">Validar check-in</button>
</form>
```

Submissões `application/x-www-form-urlencoded` (todos os `grep -F` com exit code `0`):

```
(a) code=$C_HTML (1ª) → "Entrada liberada"                       → GREP OK
(b) code=$C_HTML (2ª) → "Ingresso já utilizado"                  → GREP OK
(c) code=$C_DECL       → "Ingresso não confirmado"               → GREP OK
(d) code=ZZZZZZZZ      → "Ingresso inválido para este evento"    → GREP OK
(e) code=$C6 em E3     → "Evento cancelado"                      → GREP OK
```

Formulário presente com `method="POST"`, `action` correto e `input name="code"`. As 5 mensagens literais exatas aparecem no HTML retornado. **APROVADO.**

---

## F5-V09 — Controle de acesso e isolamento (`R13`) — **PASS**

`C_R13=YWE3SQW5` (cartão `0001`, `confirmed`). Submissões no check-in de `E1`:

```
visitor:     {"error":"unauthorized"} HTTP:401
participant: {"error":"forbidden"}   HTTP:403
orgB_on_E1:  {"error":"forbidden"}   HTTP:403
not_found:   {"error":"not_found","message":"Evento não encontrado."} HTTP:404
```

PostgreSQL (`C_R13` permanece `checked_in=f`):

```
   code   |  status   | checked_in
----------+-----------+------------
 YWE3SQW5 | confirmed | f
```

Visitante `401`, participante `403`, Organizador B `403`, evento inexistente `404`. Nenhuma resposta expõe nome do evento nem dados do ingresso. `checked_in=f` mantido. **APROVADO.**

---

## F5-V10 — Atomicidade sob check-in simultâneo — **PASS**

Ingresso `confirmed` `C_CONC=EXRXRT28` (`checked_in=f`), 10 requisições simultâneas (`xargs -P 10`), uma resposta por arquivo:

```
files: 10
{
  "Ingresso já utilizado": 9,
  "Entrada liberada": 1
}
```

PostgreSQL:

```
   code   |  status   | checked_in
----------+-----------+------------
 EXRXRT28 | confirmed | t
```

Exatamente **1** `Entrada liberada` e **9** `Ingresso já utilizado`; zero erros `500`, zero liberações duplicadas. `status='confirmed'` e `checked_in=t`. **APROVADO.**

---

## F5-V11 — Gates automatizados (typecheck, lint, testes) — **PASS**

`./scripts/gates.sh` → exit code `0` (`Todos os gates passaram.`):

```
[gates] 1/3 Typecheck...  (tsc --noEmit)          OK
[gates] 2/3 Lint...       (eslint src tests)      OK
[gates] 3/3 Testes...     (vitest run)            OK

Test Files  14 passed (14)
     Tests  103 passed (103)
```

Suítes relevantes presentes e aprovadas, sem regressão: `health`, `events`, `f2-auth`, `cancellation`, `tickets.concurrency`, `panel.*`, `gateway.*`, `tickets.*`, `f8-partner-api`, **`checkin.unit` (14 testes)** e **`checkin.integration` (7 testes)**. **APROVADO.**

---

## Conclusão

**Aprovação geral: APROVADO.** Todos os itens verificáveis do contrato (`F5-V01` a `F5-V11`) foram aprovados com evidência concreta (respostas HTTP, corpo JSON/HTML e consultas `psql`). Os critérios `F5-CA01` a `F5-CA06` e os cross-feature `CF-04` e `CF-13` estão integralmente cobertos, e a guarda transversal `R13` (isolamento entre organizadores/participantes/visitantes) foi validada em `F5-V09`.

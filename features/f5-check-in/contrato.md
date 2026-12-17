# Contrato de Avaliação — F5: Check-in

> **Feature:** `F5` — Check-in  
> **Wave:** 2 *(consome `F3` via `D3`, hospedada na página de gestão de `F1` e protegida por `F2`)*  
> **Regras do PRD:** `R10` *(com integração de `R04`, `R09`, `R11` e guarda transversal `R13`)*  
> **Critérios do PRD cobertos:** `F5-CA01`, `F5-CA02`, `F5-CA03`, `F5-CA04`, `F5-CA05`, `F5-CA06` + cross-feature `CF-04` e `CF-13`  
> **Spec de referência:** [spec.md](file:///home/hermes/catraca/features/f5-check-in/spec.md)  
> **Plano de referência:** [plano.md](file:///home/hermes/catraca/features/f5-check-in/plano.md)

Este documento é o **acordo formal entre o agente implementador e o agente avaliador independente**. Todos os itens abaixo são verificáveis por comando concreto (`curl`, `psql`, `node`, `xargs`, `./scripts/gates.sh`) e efeito observável no ambiente padrão do produto.

---

## 1. Pré-requisitos de Ambiente

Antes de executar os itens deste contrato, o avaliador deve subir um ambiente limpo no **modo simulado padrão** (sem chaves externas nem overrides de latência):

1. **Confirmar ausência de overrides de latência** (`GATEWAY_MODE` ausente ou `simulated`; nenhuma variável `GATEWAY_*_MS` definida no shell ou `.env`).
2. **Derrubar e subir o ambiente via harness:**
   ```bash
   ./scripts/down.sh
   ./scripts/up.sh
   ```
   - **Esperado:** exit code `0`, PostgreSQL saudável, schema, migrações e seed aplicados sem erro.
3. **Confirmar healthcheck e modo do gateway:**
   ```bash
   curl -fsS http://localhost:3000/health
   # Esperado: {"ok":true}

   docker compose exec -T app printenv GATEWAY_MODE
   # Esperado: simulated
   ```
4. **Preparar variáveis, sessões autenticadas (`F2` + seed) e eventos base da avaliação:**
   ```bash
   export BASE="http://localhost:3000"
   export FUTURE_DATE="$(date -u -d '+30 days' '+%Y-%m-%dT21:00:00-03:00')"
   export COOKIE_ORGA="/tmp/f5_orga.cookies"
   export COOKIE_ORGB="/tmp/f5_orgb.cookies"
   export COOKIE_PART="/tmp/f5_part.cookies"
   rm -f "$COOKIE_ORGA" "$COOKIE_ORGB" "$COOKIE_PART"

   # Login Organizador A (seed)
   curl -fsS -c "$COOKIE_ORGA" -X POST "$BASE/login" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d '{"email":"orga@catraca.test","password":"senha-orga"}' >/dev/null

   # Login Organizador B (seed)
   curl -fsS -c "$COOKIE_ORGB" -X POST "$BASE/login" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d '{"email":"orgb@catraca.test","password":"senha-orgb"}' >/dev/null

   # Login Participante Seed
   curl -fsS -c "$COOKIE_PART" -X POST "$BASE/login" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d '{"email":"part@catraca.test","password":"senha-part"}' >/dev/null

   # Criar e publicar evento E1 do Organizador A (lotação 10, R$ 100,00)
   export E1=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d "{\"name\":\"Show Check-in E1\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Bar Central\",\"capacity\":10,\"priceCents\":10000}" \
     | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).event.id);')
   curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E1/publish" \
     -H "Accept: application/json" >/dev/null

   # Criar e publicar evento E2 do Organizador B (lotação 5, R$ 20,00)
   export E2=$(curl -fsS -b "$COOKIE_ORGB" -X POST "$BASE/organizer/events" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d "{\"name\":\"Show Outro Evento E2\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Sala B\",\"capacity\":5,\"priceCents\":2000}" \
     | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).event.id);')
   curl -fsS -b "$COOKIE_ORGB" -X POST "$BASE/organizer/events/$E2/publish" \
     -H "Accept: application/json" >/dev/null

   echo "E1=$E1 E2=$E2"
   ```
   *(Em macOS, substituir `date -u -d '+30 days'` por `date -u -v+30d`.)*

---

## 2. Itens Verificáveis do Contrato

Cada item abaixo deve receber veredito **APROVADO** (`PASS`) ou **REPROVADO** (`FAIL`) no relatório de avaliação, acompanhado da evidência real obtida na execução (saídas HTTP, HTML e SQL).

### `F5-V01` — Regra 1: código inexistente, vazio ou pertencente a outro evento (`F5-CA01`, `CF-04`)

- **Procedimento:**
  1. Comprar 1 ingresso em `E2` (outro evento, pertencente ao Organizador B) com cartão `4000000000000001` e aguardar confirmação (`6s`):
     ```bash
     export C_E2=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E2/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).code);')
     sleep 6
     echo "C_E2=$C_E2"
     ```
  2. Como Organizador A, submeter no check-in de `E1`: (a) código inexistente `ZZZZZZZZ`, (b) código vazio `""` e (c) o código válido `$C_E2` pertencente a `E2`:
     ```bash
     for TEST_CODE in "ZZZZZZZZ" "" "$C_E2"; do
       RES=$(curl -sS -w " HTTP:%{http_code}" -b "$COOKIE_ORGA" \
         -X POST "$BASE/organizer/events/$E1/check-in" \
         -H "Content-Type: application/json" -H "Accept: application/json" \
         -d "{\"code\":\"$TEST_CODE\"}")
       echo "code=[$TEST_CODE] => $RES"
     done
     ```
  3. Verificar no PostgreSQL que o ingresso `$C_E2` não foi alterado:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT code, event_id, status, checked_in FROM tickets WHERE code = '$C_E2';"
     ```
- **Critério de aprovação:**
  1. Todas as 3 tentativas retornam HTTP **`200`** com `"allowed":false`, `"outcome":"invalid_ticket"`, `"message":"Ingresso inválido para este evento"` (exato) e `"ticket":null` (sem vazar nenhum dado do ingresso ou evento `E2`).
  2. No PostgreSQL, o ingresso `$C_E2` mantém `status = 'confirmed'` e `checked_in = f` (nenhum ingresso alterado).

---

### `F5-V02` — Regra 3: ingresso não confirmado (`pending` e `declined`) em evento não cancelado (`F5-CA03`, `CF-04`)

- **Procedimento:**
  1. Comprar 2 ingressos em `E1`:
     - `C_PEND`: cartão lento `4000000000000003` (permanece `pending` por 30–40s).
     - `C_DECL`: cartão recusado rápido `4000000000000002` (vira `declined` em 2–5s).
     ```bash
     export C_PEND=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E1/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000003"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).code);')

     export C_DECL=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E1/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000002"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).code);')

     echo "C_PEND=$C_PEND C_DECL=$C_DECL"
     ```
  2. Imediatamente (enquanto `C_PEND` está `pending`), tentar check-in de `$C_PEND` em `E1`:
     ```bash
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E1/check-in" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"code\":\"$C_PEND\"}"
     ```
  3. Aguardar `6s` para `C_DECL` virar `declined` (enquanto `C_PEND` ainda está `pending`) e tentar check-in de `$C_DECL` em `E1`:
     ```bash
     sleep 6
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E1/check-in" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"code\":\"$C_DECL\"}"
     ```
  4. Conferir ambos no PostgreSQL:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT code, status, checked_in FROM tickets WHERE code IN ('$C_PEND', '$C_DECL') ORDER BY code;"
     ```
- **Critério de aprovação:**
  1. Tanto para `$C_PEND` (`status = 'pending'`) quanto para `$C_DECL` (`status = 'declined'`), o endpoint retorna HTTP **`200`** com `"allowed":false`, `"outcome":"ticket_not_confirmed"` e `"message":"Ingresso não confirmado"` (exato).
  2. No PostgreSQL, ambos permanecem com `checked_in = f`.

---

### `F5-V03` — Regra 5: 1ª leitura de ingresso `confirmed` comprado pela vitrine (`web`) libera entrada (`F5-CA04`, `CF-04`)

- **Procedimento:**
  1. Comprar 1 ingresso em `E1` pela vitrine (`POST /events/$E1/purchase`) com cartão `4000000000000001` e aguardar `6s` para confirmação:
     ```bash
     export C_WEB=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E1/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).code);')
     sleep 6
     echo "C_WEB=$C_WEB"
     ```
  2. Executar o 1º check-in de `$C_WEB` (incluindo espaços nas bordas para verificar `trim`) como Organizador A:
     ```bash
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E1/check-in" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"code\":\"  $C_WEB  \"}"
     ```
  3. Conferir no PostgreSQL o estado do ingresso `$C_WEB`:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT code, channel, status, checked_in FROM tickets WHERE code = '$C_WEB';"
     ```
- **Critério de aprovação:**
  1. Retorna HTTP **`200`** com `"allowed":true`, `"outcome":"allowed"`, `"message":"Entrada liberada"` (exato), `"ticket.status":"confirmed"` e `"ticket.checkedIn":true`.
  2. No PostgreSQL, `$C_WEB` apresenta `channel = 'web'`, `status = 'confirmed'` (inalterado) e `checked_in = t`.

---

### `F5-V04` — Regra 5: 1ª leitura de ingresso `confirmed` comprado pelo canal API de parceiros (`partner_api`) libera entrada (`F5-CA04`)

- **Procedimento:**
  1. Criar 1 ingresso em `E1` pelo canal `partner_api` usando o serviço transacional de `F3` (`purchaseTicket` com `channel: "partner_api"` e cartão `4000000000000001`) e aguardar `6s` para confirmação:
     ```bash
     export C_API=$(docker compose exec -T app node -e '
       const db = require("./dist/db/pool");
       const { purchaseTicket } = require("./dist/services/tickets");
       const { createSimulatedPaymentGateway } = require("./dist/services/gateway");
       (async () => {
         const gw = createSimulatedPaymentGateway(db.pool);
         const res = await purchaseTicket({
           channel: "partner_api",
           eventId: process.argv[1],
           buyerEmail: "parceiro.checkin@example.com",
           cardNumber: "4000000000000001"
         }, gw);
         console.log(res.ticket.code);
         await db.closePool();
       })().catch((e) => { console.error(e); process.exit(1); });
     ' "$E1")
     sleep 6
     echo "C_API=$C_API"
     ```
  2. Realizar o 1º check-in de `$C_API` em `E1`:
     ```bash
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E1/check-in" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"code\":\"$C_API\"}"
     ```
  3. Conferir no PostgreSQL:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT code, channel, participant_id, status, checked_in FROM tickets WHERE code = '$C_API';"
     ```
- **Critério de aprovação:**
  1. Retorna HTTP **`200`** com `"allowed":true`, `"outcome":"allowed"`, `"message":"Entrada liberada"` (exato), `"ticket.status":"confirmed"` e `"ticket.checkedIn":true`.
  2. No PostgreSQL, `$C_API` apresenta `channel = 'partner_api'`, `participant_id IS NULL`, `status = 'confirmed'` e `checked_in = t`.

---

### `F5-V05` — Regra 4: 2ª leitura de ingresso já utilizado exibe `Ingresso já utilizado` e não duplica contagem (`F5-CA05`, `CF-04`)

- **Procedimento:**
  1. Registrar a contagem de check-ins em `E1` antes de reutilizar `$C_WEB` e `$C_API`:
     ```bash
     CHECKINS_BEFORE=$(docker compose exec -T db psql -tA -U catraca -d catraca -c \
       "SELECT COUNT(*) FROM tickets WHERE event_id = '$E1' AND status = 'confirmed' AND checked_in = TRUE;")
     echo "CHECKINS_BEFORE=$CHECKINS_BEFORE"
     ```
  2. Submeter `$C_WEB` novamente (2ª e 3ª leituras) e `$C_API` novamente (2ª leitura) no check-in de `E1`:
     ```bash
     for REUSED_CODE in "$C_WEB" "$C_WEB" "$C_API"; do
       RES=$(curl -sS -w " HTTP:%{http_code}" -b "$COOKIE_ORGA" \
         -X POST "$BASE/organizer/events/$E1/check-in" \
         -H "Content-Type: application/json" -H "Accept: application/json" \
         -d "{\"code\":\"$REUSED_CODE\"}")
       echo "reused=[$REUSED_CODE] => $RES"
     done
     ```
  3. Conferir a contagem de check-ins após as reutilizações:
     ```bash
     CHECKINS_AFTER=$(docker compose exec -T db psql -tA -U catraca -d catraca -c \
       "SELECT COUNT(*) FROM tickets WHERE event_id = '$E1' AND status = 'confirmed' AND checked_in = TRUE;")
     echo "CHECKINS_AFTER=$CHECKINS_AFTER"
     ```
- **Critério de aprovação:**
  1. Todas as 3 tentativas retornam HTTP **`200`** com `"allowed":false`, `"outcome":"already_checked_in"`, `"message":"Ingresso já utilizado"` (exato), `"ticket.status":"confirmed"` e `"ticket.checkedIn":true`.
  2. `CHECKINS_AFTER` é estritamente igual a `CHECKINS_BEFORE` (`2` neste ponto da sequência — sem incremento duplicado).

---

### `F5-V06` — Regra 2: evento cancelado (UI substituída e `POST` direto com ingresso estornado/cancelado) (`F5-CA02`, `CF-13`)

- **Procedimento:**
  1. Criar e publicar o evento `E3` (lotação `5`, R$ 50,00) como Organizador A e comprar 2 ingressos:
     - `C6`: cartão `4000000000000001` (aguardar `6s` para ficar `confirmed`).
     - `C5`: cartão lento `4000000000000003` (permanece `pending`).
     ```bash
     export E3=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Show Cancelamento E3\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Clube\",\"capacity\":5,\"priceCents\":5000}" \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E3/publish" \
       -H "Accept: application/json" >/dev/null

     export C6=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E3/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).code);')
     sleep 6

     export C5=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E3/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000003"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).code);')

     echo "E3=$E3 C6=$C6 C5=$C5"
     ```
  2. Cancelar `E3` como Organizador A (`POST /organizer/events/$E3/cancel`):
     ```bash
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E3/cancel" \
       -H "Accept: application/json"
     ```
  3. Verificar a página de gestão HTML (`GET /organizer/events/$E3`) após o cancelamento:
     ```bash
     HTML_CANCEL=$(curl -fsS -b "$COOKIE_ORGA" "$BASE/organizer/events/$E3")
     echo "$HTML_CANCEL" | sed -n '/id="event-checkin"/,/<\/section>/p'
     ```
  4. Garantir o estado pós-cancelamento da `F6` em `tickets` (quando `F6` já estiver integrada na `main`, os ingressos já estarão `refunded`/`cancelled`; na branch isolada da `F5` na Wave 2, aplica-se a transição idempotente `confirmed → refunded` e `pending → cancelled` para comprovar `CF-13`) e submeter `$C6` (`refunded`) e `$C5` (`cancelled`) via `POST /organizer/events/$E3/check-in`:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c "
       UPDATE tickets SET status = 'refunded'  WHERE event_id = '$E3' AND status = 'confirmed';
       UPDATE tickets SET status = 'cancelled' WHERE event_id = '$E3' AND status = 'pending';
       SELECT code, status, checked_in FROM tickets WHERE event_id = '$E3' ORDER BY code;
     "

     echo "--- Check-in C6 (refunded em E3 cancelado) ---"
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E3/check-in" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"code\":\"$C6\"}"

     echo "--- Check-in C5 (cancelled em E3 cancelado) ---"
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E3/check-in" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"code\":\"$C5\"}"

     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT code, status, checked_in FROM tickets WHERE event_id = '$E3' ORDER BY code;"
     ```
- **Critério de aprovação:**
  1. No HTML de `GET /organizer/events/$E3`, a seção `#event-checkin` exibe literalmente **`Evento cancelado`** no lugar do campo `<form>` de check-in.
  2. No `POST /organizer/events/$E3/check-in`, tanto `$C6` (`status = 'refunded'`) quanto `$C5` (`status = 'cancelled'`) retornam HTTP **`200`** com `"allowed":false`, `"outcome":"event_cancelled"` e `"message":"Evento cancelado"` (exato) — **nunca** `Entrada liberada` e **nunca** `Ingresso não confirmado`.
  3. No PostgreSQL, `$C6` e `$C5` permanecem com `checked_in = f`.

---

### `F5-V07` — Precedência estrita `1 → 2 → 3 → 4 → 5` (`1 > 2`, `2 > 3`, `2 > 4`, `3 > 4`) (`F5-CA06`, `F5-CA02`)

- **Procedimento:**
  1. **`1 > 2` (Regra 1 precede Regra 2 em evento cancelado):** submeter em `E3` (cancelado) um código inexistente (`ZZZZZZZZ`) e o código válido `$C_E2` (de outro evento `E2`):
     ```bash
     echo "--- 1 > 2: inexistente em E3 cancelado ---"
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E3/check-in" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"code":"ZZZZZZZZ"}'

     echo "--- 1 > 2: codigo de outro evento em E3 cancelado ---"
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E3/check-in" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"code\":\"$C_E2\"}"
     ```
  2. **`2 > 4` (Regra 2 precede Regra 4 em evento cancelado):** marcar `$C6` em `E3` (cancelado) com `checked_in = TRUE` (simulando ingresso que fez check-in antes do cancelamento) e submetê-lo no check-in de `E3`:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "UPDATE tickets SET status = 'confirmed', checked_in = TRUE WHERE code = '$C6';"

     echo "--- 2 > 4: ingresso ja usado (checked_in=true) em E3 cancelado ---"
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E3/check-in" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"code\":\"$C6\"}"

     # Restaurar C6 para refunded + checked_in=false
     docker compose exec -T db psql -U catraca -d catraca -c \
       "UPDATE tickets SET status = 'refunded', checked_in = FALSE WHERE code = '$C6';"
     ```
  3. **`3 > 4` (Regra 3 precede Regra 4 em evento não cancelado):** em `E1` (não cancelado), definir temporariamente `checked_in = TRUE` no ingresso `$C_DECL` (que está `declined`), submeter `$C_DECL` no check-in de `E1`, e restaurar `checked_in = FALSE`:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "UPDATE tickets SET checked_in = TRUE WHERE code = '$C_DECL';"

     echo "--- 3 > 4: ingresso declined com checked_in=true em E1 ativo ---"
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E1/check-in" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"code\":\"$C_DECL\"}"

     docker compose exec -T db psql -U catraca -d catraca -c \
       "UPDATE tickets SET checked_in = FALSE WHERE code = '$C_DECL';"
     ```
- **Critério de aprovação:**
  1. **`1 > 2`:** ambos `ZZZZZZZZ` e `$C_E2` submetidos em `E3` cancelado retornam `"outcome":"invalid_ticket"` e `"message":"Ingresso inválido para este evento"` (nunca `Evento cancelado`).
  2. **`2 > 4`:** `$C6` com `checked_in = TRUE` em `E3` cancelado retorna `"outcome":"event_cancelled"` e `"message":"Evento cancelado"` (nunca `Ingresso já utilizado`).
  3. **`3 > 4`:** `$C_DECL` (`declined`, `checked_in = TRUE`) em `E1` ativo retorna `"outcome":"ticket_not_confirmed"` e `"message":"Ingresso não confirmado"` (nunca `Ingresso já utilizado`).
  4. Combinado com `F5-V06` (`2 > 3`) e `F5-V05` (`4 > 5`), fica comprovada integralmente a ordem estrita `1 → 2 → 3 → 4 → 5`.

---

### `F5-V08` — Fluxo HTML SSR na página de gestão (`/organizer/events/:id` e form `POST /check-in`) (`F5-CA01`–`F5-CA05`)

- **Procedimento:**
  1. Comprar 1 novo ingresso em `E1` (`4000000000000001`) e aguardar confirmação (`6s`):
     ```bash
     export C_HTML=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E1/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).code);')
     sleep 6
     ```
  2. Conferir o formulário HTML na página de gestão de `E1` (`GET /organizer/events/$E1`):
     ```bash
     curl -fsS -b "$COOKIE_ORGA" "$BASE/organizer/events/$E1" \
       | sed -n '/id="event-checkin"/,/<\/section>/p'
     ```
  3. Enviar via `application/x-www-form-urlencoded` (como navegador): (a) 1ª leitura de `$C_HTML`, (b) 2ª leitura de `$C_HTML`, (c) `$C_DECL`, (d) `ZZZZZZZZ`, e (e) `$C6` em `E3` cancelado:
     ```bash
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E1/check-in" \
       -d "code=$C_HTML" | grep -F "Entrada liberada"

     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E1/check-in" \
       -d "code=$C_HTML" | grep -F "Ingresso já utilizado"

     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E1/check-in" \
       -d "code=$C_DECL" | grep -F "Ingresso não confirmado"

     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E1/check-in" \
       -d "code=ZZZZZZZZ" | grep -F "Ingresso inválido para este evento"

     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E3/check-in" \
       -d "code=$C6" | grep -F "Evento cancelado"
     ```
- **Critério de aprovação:**
  1. `GET /organizer/events/$E1` renderiza `<form method="POST" action="/organizer/events/$E1/check-in"` com input `name="code"` dentro de `#event-checkin`.
  2. Todos os 5 `grep -F` encontram exatamente a mensagem literal correspondente no HTML retornado (exit code `0` em todos).

---

### `F5-V09` — Controle de acesso e isolamento de organizador no check-in (`R13`, suporte a `CF-11`)

- **Procedimento:**
  1. Comprar 1 ingresso em `E1` (`4000000000000001`) e aguardar confirmação (`6s`):
     ```bash
     export C_R13=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E1/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).code);')
     sleep 6
     ```
  2. Tentar `POST /organizer/events/$E1/check-in` com `$C_R13` como: (a) visitante deslogado, (b) participante autenticado, (c) Organizador B (não dono de `E1`), e (d) Organizador A em evento inexistente:
     ```bash
     echo "visitor: $(curl -sS -w ' HTTP:%{http_code}' -X POST "$BASE/organizer/events/$E1/check-in" \
       -H 'Content-Type: application/json' -H 'Accept: application/json' -d "{\"code\":\"$C_R13\"}")"

     echo "participant: $(curl -sS -w ' HTTP:%{http_code}' -b "$COOKIE_PART" -X POST "$BASE/organizer/events/$E1/check-in" \
       -H 'Content-Type: application/json' -H 'Accept: application/json' -d "{\"code\":\"$C_R13\"}")"

     echo "orgB_on_E1: $(curl -sS -w ' HTTP:%{http_code}' -b "$COOKIE_ORGB" -X POST "$BASE/organizer/events/$E1/check-in" \
       -H 'Content-Type: application/json' -H 'Accept: application/json' -d "{\"code\":\"$C_R13\"}")"

     echo "not_found: $(curl -sS -w ' HTTP:%{http_code}' -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/evt_inexistente/check-in" \
       -H 'Content-Type: application/json' -H 'Accept: application/json' -d "{\"code\":\"$C_R13\"}")"
     ```
  3. Verificar no PostgreSQL que `$C_R13` continua `checked_in = f`:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT code, status, checked_in FROM tickets WHERE code = '$C_R13';"
     ```
- **Critério de aprovação:**
  1. Visitante recebe HTTP **`401`** (`unauthorized`), Participante recebe HTTP **`403`** (`forbidden`), Organizador B recebe HTTP **`403`** (`forbidden`) e evento inexistente recebe HTTP **`404`** (`not_found`).
  2. Nenhuma resposta negada exibe nome do evento `Show Check-in E1` nem dados do ingresso `$C_R13`.
  3. No PostgreSQL, `$C_R13` permanece com `checked_in = f`.

---

### `F5-V10` — Atomicidade sob check-in simultâneo (duplo clique / leitores concorrentes) (`F5-CA04`, `F5-CA05`)

- **Procedimento:**
  1. Disparar 10 requisições simultâneas de check-in para o mesmo ingresso confirmado `$C_R13` (ainda `checked_in = f`):
     ```bash
     seq 10 | xargs -P 10 -I{} curl -sS -w "\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E1/check-in" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"code\":\"$C_R13\"}" \
       | node -e '
         const lines = require("fs").readFileSync(0,"utf8").trim().split("\n").filter(Boolean);
         const counts = {};
         for (const line of lines) {
           const m = JSON.parse(line).message;
           counts[m] = (counts[m] || 0) + 1;
         }
         console.log(JSON.stringify(counts, null, 2));
       '
     ```
  2. Conferir no PostgreSQL:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT code, status, checked_in FROM tickets WHERE code = '$C_R13';"
     ```
- **Critério de aprovação:**
  1. Das 10 respostas simultâneas, exatamente **`1`** retorna `"Entrada liberada"` e exatamente **`9`** retornam `"Ingresso já utilizado"` (zero erros `500`, zero liberações duplicadas).
  2. No PostgreSQL, `$C_R13` fica com `status = 'confirmed'` e `checked_in = t`.

---

### `F5-V11` — Gates automatizados do projeto (typecheck, lint e testes sem regressão)

- **Procedimento:**
  ```bash
  ./scripts/gates.sh
  ```
- **Critério de aprovação:**
  1. Exit code `0`, passando integralmente `npm run typecheck`, `npm run lint` e `npm test` (`vitest run`).
  2. As novas suítes da `F5` (`tests/checkin.unit.test.ts` e `tests/checkin.integration.test.ts`) e todas as suítes das Waves 0 e 1 (`health`, `events`, `f2-auth`, `gateway`, `tickets.*`) passam sem falhas nem regressões.

---

## 3. Mapeamento PRD → Itens do Contrato

### 3.1 Critérios de Aceite da Feature `F5` (`F5-CA01` a `F5-CA06`)

Todos os critérios exatos da seção **"F5 — Check-in"** de [prd/PRD.md](file:///home/hermes/catraca/prd/PRD.md) estão mapeados abaixo:

| Critério do PRD | Regra(s) | Descrição (exata do PRD) | Itens verificáveis no contrato |
|---|---|---|---|
| **`F5-CA01`** | `R10` | Ao informar um código inexistente (ex.: `ZZZZZZZZ`) ou um código válido pertencente a outro evento no check-in do evento E1, o sistema exibe exatamente `Ingresso inválido para este evento` e não altera nenhum ingresso. | `F5-V01`, `F5-V08`, `F5-V11` |
| **`F5-CA02`** | `R10` | Em um evento cancelado, o check-in exibe exatamente `Evento cancelado` (seja substituindo o campo de check-in na página de gestão ou ao submeter um código de ingresso desse evento), nunca liberando entrada nem exibindo `Ingresso não confirmado` para um ingresso estornado/cancelado desse evento. | `F5-V06`, `F5-V07`, `F5-V08`, `F5-V11` |
| **`F5-CA03`** | `R10` | Em evento não cancelado, ao informar o código de um ingresso deste evento cujo status não seja `confirmed` (por exemplo `pending` ou `declined`), o sistema exibe exatamente `Ingresso não confirmado` e mantém `checkedIn = false`. | `F5-V02`, `F5-V08`, `F5-V11` |
| **`F5-CA04`** | `R10` | Em evento não cancelado, ao informar pela primeira vez o código de um ingresso `confirmed` deste evento (seja comprado na vitrine ou pela API), o sistema exibe exatamente `Entrada liberada`, marca `checkedIn = true` e mantém o status do ingresso como `confirmed`. | `F5-V03`, `F5-V04`, `F5-V08`, `F5-V10`, `F5-V11` |
| **`F5-CA05`** | `R10` | Ao informar novamente o código de um ingresso que já teve entrada liberada (`checkedIn = true`), o sistema exibe exatamente `Ingresso já utilizado` e não incrementa novamente a contagem de check-ins. | `F5-V05`, `F5-V08`, `F5-V10`, `F5-V11` |
| **`F5-CA06`** | `R10` | A precedência entre as 5 condições segue estritamente a ordem 1 → 2 → 3 → 4 → 5 (em particular: regra 1 precede regra 2 quando o campo estiver disponível; regra 2 precede regra 3 e 4; regra 3 precede regra 4). | `F5-V06`, `F5-V07`, `F5-V11` |

### 3.2 Critérios Cross-Feature sob Responsabilidade da `F5` (`prd/PRD.md` §6)

| Critério Cross-Feature | Dependência / Fronteira | Regra(s) | Resumo (PRD) | Itens verificáveis no contrato |
|---|---|---|---|---|
| **`CF-04`** | `D3: F3 → F5` | `R09`, `R10` | O código único de um ingresso gerado por `F3` é reconhecido por `F5` na página de gestão: enquanto `pending` ou `declined` produz `Ingresso não confirmado`; após confirmado por `F3`, a 1ª leitura em `F5` produz `Entrada liberada` (marcando `checkedIn = true` no registro de `F3`) e a 2ª leitura produz `Ingresso já utilizado`; código de ingresso gerado por `F3` para outro evento produz `Ingresso inválido para este evento`. | `F5-V01`, `F5-V02`, `F5-V03`, `F5-V05`, `F5-V11` |
| **`CF-13`** | `F6 + F5 + F3` | `R10`, `R11` | Após cancelar um evento em `F6` que possuía um ingresso confirmado `C6` (agora `refunded` em `F3`), submeter `C6` no check-in de `F5` exibe exatamente `Evento cancelado` (ou a página de gestão exibe `Evento cancelado` no lugar do campo), jamais `Entrada liberada` nem `Ingresso não confirmado`. | `F5-V06`, `F5-V08`, `F5-V11` |

*(Adicionalmente, `F5-V09` cobre a guarda transversal `R13` / suporte a `CF-11` no endpoint de check-in.)*

---

## 4. Diretrizes para o Relatório de Avaliação

- A avaliação deve ser executada por um **agente independente** em contexto separado de quem escreveu a spec ou o código da `F5`.
- Cada rodada gera um **novo arquivo imutável** em `features/f5-check-in/relatorios/` (ex.: `features/f5-check-in/relatorios/avaliacao-01.md`), commitado exatamente uma vez (`git log -- <arquivo>` com 1 commit).
- O relatório deve registrar: data, hash do commit avaliado, ferramenta e modelo utilizados, e veredito (`APROVADO` ou `REPROVADO`) com evidência concreta (comandos, respostas HTTP/HTML e consultas `psql`) para **todos os itens `F5-V01` a `F5-V11`** e todos os critérios `F5-CA01`–`F5-CA06`, `CF-04` e `CF-13`.
- A feature `F5` só é considerada concluída quando o relatório mais recente aprovar **100% dos itens** (`F5-V01` a `F5-V11`).

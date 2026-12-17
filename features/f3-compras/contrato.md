# Contrato de Avaliação — F3: Compras e Vagas

> **Feature:** `F3` — Compras e Vagas  
> **Wave:** 1 *(integra e consome `F1`, `F2` e `F4` já na `main`)*  
> **Regras do PRD:** `R05`, `R06`, `R07`, `R08`, `R09` *(com suporte a `R02`, `R03`, `R11`, `R13`)*  
> **Critérios do PRD cobertos:** `F3-CA01`, `F3-CA02`, `F3-CA03`, `F3-CA04`, `F3-CA05`, `F3-CA06`, `F3-CA07`, `F3-CA08` + cross-feature `CF-01`, `CF-02`, `CF-03`, `CF-12`  
> **Spec de referência:** [spec.md](file:///home/hermes/catraca/features/f3-compras/spec.md)  
> **Plano de referência:** [plano.md](file:///home/hermes/catraca/features/f3-compras/plano.md)

Este documento é o **acordo formal entre o agente implementador e o agente avaliador independente**. Todos os itens abaixo são verificáveis por comando concreto (`curl`, `psql`, `xargs`, `node`, `./scripts/gates.sh`) e efeito observável no ambiente padrão do produto.

---

## 1. Pré-requisitos de Ambiente

Antes de iniciar a verificação dos itens deste contrato, o avaliador deve subir um ambiente limpo no **modo simulado padrão** (sem overrides de latência nem chaves externas):

1. **Confirmar ausência de overrides de latência** (`GATEWAY_MODE` ausente ou `simulated`; nenhuma variável `GATEWAY_*_MS` definida no shell ou `.env`).
2. **Derrubar e subir o ambiente com os comandos do harness:**
   ```bash
   ./scripts/down.sh
   ./scripts/up.sh
   ```
   - **Esperado:** exit code `0`, PostgreSQL saudável, `db/schema.sql`, `db/migrations/001_create_events.sql`, `002_f2_sessions.sql`, `003_f3_tickets.sql`, `004_f4_payment_charges.sql` e `db/seed.sql` aplicados sem erro.
3. **Confirmar healthcheck e modo do gateway:**
   ```bash
   curl -fsS http://localhost:3000/health
   # Esperado: {"ok":true}

   docker compose exec -T app printenv GATEWAY_MODE
   # Esperado: simulated
   ```
4. **Preparar variáveis e sessões autenticadas da avaliação (`F2` + seed):**
   ```bash
   export BASE="http://localhost:3000"
   export FUTURE_DATE="$(date -u -d '+30 days' '+%Y-%m-%dT21:00:00-03:00')"
   export FUTURE_DATE_2="$(date -u -d '+45 days' '+%Y-%m-%dT21:00:00-03:00')"
   export COOKIE_ORGA="/tmp/f3_orga.cookies"
   export COOKIE_PART="/tmp/f3_part.cookies"
   export COOKIE_NEW="/tmp/f3_newpart.cookies"
   rm -f "$COOKIE_ORGA" "$COOKIE_PART" "$COOKIE_NEW"

   # Login Organizador A (seed)
   curl -fsS -c "$COOKIE_ORGA" -X POST "$BASE/login" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d '{"email":"orga@catraca.test","password":"senha-orga"}' >/dev/null

   # Login Participante Seed
   curl -fsS -c "$COOKIE_PART" -X POST "$BASE/login" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d '{"email":"part@catraca.test","password":"senha-part"}' >/dev/null
   ```
   *(Em macOS, substituir `date -u -d '+30 days'` por `date -u -v+30d` e `+45 days` por `-v+45d`.)*

---

## 2. Itens Verificáveis do Contrato

Cada item abaixo deve receber veredito **APROVADO** (`PASS`) ou **REPROVADO** (`FAIL`) no relatório de avaliação, acompanhado da evidência real obtida na execução.

### `F3-V01` — Migração idempotente e integridade da tabela `tickets` no PostgreSQL

- **Procedimento:**
  ```bash
  ./scripts/up.sh
  docker compose exec -T db psql -U catraca -d catraca -c "\d tickets"
  ```
- **Critério de aprovação:**
  1. Re-executar `./scripts/up.sh` conclui com exit code `0` (migração `003_f3_tickets.sql` idempotente).
  2. `\d tickets` confirma as colunas `id`, `event_id`, `participant_id`, `buyer_email`, `code`, `status`, `price_cents`, `checked_in`, `channel`, `decide_at`, `resolved_at`, `created_at`, `updated_at`, chave única em `code`, FKs para `events(id)` e `accounts(id)`, constraints `CHECK` em `status`, `price_cents > 0`, `channel` e consistência canal/dono (`chk_tickets_channel_owner`), além dos índices `idx_tickets_event_id_status` e `idx_tickets_participant_id_created_at`.

---

### `F3-V02` — Compra válida de 1 ingresso nasce `pending`, ocupa vaga imediatamente e responde sem esperar o gateway (`F3-CA01`, `CF-01`)

- **Procedimento:**
  1. Criar e publicar evento `E1` (lotação `2`, preço `10000` = R$ 100,00) como Organizador A:
     ```bash
     E1=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Show V02\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Bar Central\",\"capacity\":2,\"priceCents\":10000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')

     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E1/publish" \
       -H "Accept: application/json" >/dev/null
     echo "E1=$E1"
     ```
  2. Comprar 1 ingresso com o cartão lento `4000000000000003` (30–40s), enviando inclusive `"quantity": 5` para comprovar que a compra cria sempre exatamente 1 ingresso, e medir o tempo de resposta HTTP:
     ```bash
     T0=$(node -e 'console.log(Date.now())')
     BUY_RES=$(curl -sS -w "\n%{http_code}" -b "$COOKIE_PART" \
       -X POST "$BASE/events/$E1/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000003","quantity":5}')
     T1=$(node -e 'console.log(Date.now())')
     echo "$BUY_RES"
     echo "ELAPSED_MS=$((T1 - T0))"
     ```
  3. Conferir imediatamente no PostgreSQL e na vitrine (`GET /`):
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT id, status, occupied_seats, capacity FROM events WHERE id = '$E1';"
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT id, code, status, price_cents, participant_id, channel, decide_at IS NOT NULL AS has_decide_at FROM tickets WHERE event_id = '$E1';"
     curl -fsS -H "Accept: application/json" "$BASE/" \
       | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.events.find(e => e.id === '$E1'));"
     ```
- **Critério de aprovação:**
  1. HTTP `202` com `ticketId` não vazio, `code` não vazio, `status: "pending"` e `priceCents: 10000`.
  2. `ELAPSED_MS < 1000` (respondeu imediatamente sem aguardar o atraso de 30–40s do gateway).
  3. Exatamente **1** linha criada em `tickets` (mesmo enviando `quantity: 5`), com `status = 'pending'`, `participant_id = 'acc_part'`, `channel = 'web'` e `has_decide_at = t`.
  4. `events.occupied_seats = 1` imediatamente e `GET /` mostra `availableSeats: 1` (reduziu de `2` para `1`).

---

### `F3-V03` — Rejeição de cartão inválido antes de criar ingresso ou alterar vagas (`F3-CA02`)

- **Procedimento:**
  ```bash
  BEFORE_STATE=$(docker compose exec -T db psql -tA -U catraca -d catraca -c \
    "SELECT (SELECT occupied_seats FROM events WHERE id = '$E1'), (SELECT count(*) FROM tickets WHERE event_id = '$E1'), (SELECT count(*) FROM payment_charges);")
  echo "BEFORE=$BEFORE_STATE"

  for BAD_CARD in "" "123" "400000000000001" "40000000000000001" "4000-0000-0000-0001" "abcd000000000001"; do
    RES=$(curl -sS -w " HTTP:%{http_code}" -b "$COOKIE_PART" \
      -X POST "$BASE/events/$E1/purchase" \
      -H "Content-Type: application/json" -H "Accept: application/json" \
      -d "{\"cardNumber\":\"$BAD_CARD\"}")
    echo "card=[$BAD_CARD] => $RES"
  done

  AFTER_STATE=$(docker compose exec -T db psql -tA -U catraca -d catraca -c \
    "SELECT (SELECT occupied_seats FROM events WHERE id = '$E1'), (SELECT count(*) FROM tickets WHERE event_id = '$E1'), (SELECT count(*) FROM payment_charges);")
  echo "AFTER=$AFTER_STATE"
  ```
- **Critério de aprovação:**
  1. Todas as 6 tentativas retornam HTTP **`422`** com `"error":"invalid_request"`.
  2. `AFTER_STATE` é estritamente idêntico a `BEFORE_STATE`: nenhum ingresso criado, nenhuma cobrança em `payment_charges` e `events.occupied_seats` inalterado.

---

### `F3-V04` — Recusa de compra para evento inexistente, rascunho (`draft`) ou cancelado (`cancelled`), e liberação após publicar (`F3-CA03`, `CF-01`)

- **Procedimento:**
  1. Criar `E_DRAFT` (permanece em `draft`) e `E_CANCEL` (publicado e depois cancelado):
     ```bash
     E_DRAFT=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Evento Rascunho V04\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Sala 1\",\"capacity\":3,\"priceCents\":8000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')

     E_CANCEL=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Evento Cancelado V04\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Sala 2\",\"capacity\":3,\"priceCents\":8000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')

     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_CANCEL/publish" -H "Accept: application/json" >/dev/null
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_CANCEL/cancel" -H "Accept: application/json" >/dev/null
     ```
  2. Tentar comprar nos 3 eventos indisponíveis (inexistente, `draft` e `cancelled`):
     ```bash
     for TARGET in "evt_inexistente_999" "$E_DRAFT" "$E_CANCEL"; do
       RES=$(curl -sS -w " HTTP:%{http_code}" -b "$COOKIE_PART" \
         -X POST "$BASE/events/$TARGET/purchase" \
         -H "Content-Type: application/json" -H "Accept: application/json" \
         -d '{"cardNumber":"4000000000000001"}')
       echo "target=$TARGET => $RES"
     done

     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT id, status, occupied_seats, (SELECT count(*) FROM tickets WHERE event_id = events.id) AS tickets FROM events WHERE id IN ('$E_DRAFT', '$E_CANCEL');"
     ```
  3. Publicar `E_DRAFT` em `F1` e comprar imediatamente em `F3` (`CF-01`):
     ```bash
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_DRAFT/publish" -H "Accept: application/json" >/dev/null
     curl -sS -w "\n%{http_code}\n" -b "$COOKIE_PART" \
       -X POST "$BASE/events/$E_DRAFT/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}'
     ```
- **Critério de aprovação:**
  1. As 3 tentativas no passo 2 retornam HTTP **`404`** com `"error":"event_not_available"`.
  2. Tanto `E_DRAFT` quanto `E_CANCEL` têm `occupied_seats = 0` e `0` ingressos antes da publicação.
  3. Após publicar `E_DRAFT`, o passo 3 retorna HTTP **`202`** com `status: "pending"` e `priceCents: 8000` (respeitando `capacity` e `priceCents` definidos em `F1`).

---

### `F3-V05` — Resolução assíncrona do gateway no modo padrão: `0001` confirma (mantém vaga), `0002` e `0004` recusam e liberam vaga (`F3-CA04`, `CF-03`)

- **Procedimento:**
  1. Criar e publicar `E_GW` (`capacity = 2`, `priceCents = 10000`):
     ```bash
     E_GW=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Show Gateway V05\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Porão\",\"capacity\":2,\"priceCents\":10000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_GW/publish" -H "Accept: application/json" >/dev/null
     ```
  2. **Cartão rápido aprovado (`0001`, 2–5s):** comprar `T_0001`, esperar `6s`, verificar `confirmed` no banco e `confirmado` em `GET /my-tickets`, mantendo `occupied_seats = 1`:
     ```bash
     T_0001=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_GW/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')
     sleep 6
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT t.id, t.status, t.resolved_at IS NOT NULL AS has_resolved_at, e.occupied_seats, (e.capacity - e.occupied_seats) AS available FROM tickets t JOIN events e ON e.id = t.event_id WHERE t.id = '$T_0001';"
     curl -fsS -b "$COOKIE_PART" "$BASE/my-tickets" | grep -o "confirmado" | head -n 1
     ```
  3. **Cartão rápido recusado (`0002`, 2–5s):** comprar `T_0002` (vagas caem `1 → 0`), esperar `6s`, verificar `declined` e liberação da vaga (`occupied_seats = 1`, `available = 1`):
     ```bash
     T_0002=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_GW/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000002"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')
     docker compose exec -T db psql -tA -U catraca -d catraca -c \
       "SELECT status || '|occ=' || (SELECT occupied_seats FROM events WHERE id = '$E_GW') FROM tickets WHERE id = '$T_0002';"
     sleep 6
     docker compose exec -T db psql -tA -U catraca -d catraca -c \
       "SELECT status || '|occ=' || (SELECT occupied_seats FROM events WHERE id = '$E_GW') FROM tickets WHERE id = '$T_0002';"
     ```
  4. **Cartão lento recusado (`0004`, 30–40s — `CF-03`):** comprar `T_0004`, verificar que em `t = 15s` ainda está `pending` ocupando a última vaga (`occupied_seats = 2`, `availableSeats = 0`) e que após `t = 45s` está `declined` com a vaga liberada (`occupied_seats = 1`, `availableSeats = 1`):
     ```bash
     T_0004=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_GW/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000004"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')

     sleep 15
     echo "--- Em t=15s (deve estar pending e occupied_seats=2) ---"
     docker compose exec -T db psql -tA -U catraca -d catraca -c \
       "SELECT status || '|occ=' || (SELECT occupied_seats FROM events WHERE id = '$E_GW') FROM tickets WHERE id = '$T_0004';"

     sleep 30
     echo "--- Em t=45s (deve estar declined e occupied_seats=1) ---"
     docker compose exec -T db psql -tA -U catraca -d catraca -c \
       "SELECT status || '|occ=' || (SELECT occupied_seats FROM events WHERE id = '$E_GW') FROM tickets WHERE id = '$T_0004';"
     ```
- **Critério de aprovação:**
  1. `T_0001`: após 6s, `status = 'confirmed'`, `has_resolved_at = t`, `occupied_seats = 1`, `available = 1`, e `GET /my-tickets` exibe `confirmado`.
  2. `T_0002`: imediatamente `pending|occ=2`; após 6s, `declined|occ=1` (vaga liberada).
  3. `T_0004`: em `t = 15s` (antes de 30s), `pending|occ=2`; em `t = 45s`, `declined|occ=1` (vaga liberada).

---

### `F3-V06` — Guarda condicionada a `status = 'pending'` ignora resposta tardia do gateway (`R08`, preparo `F6` / `R11`)

- **Procedimento:**
  1. Criar e publicar `E_GUARD` (`capacity = 2`, `priceCents = 5000`) e comprar `T_GUARD` com cartão lento aprovado `4000000000000003` (30–40s):
     ```bash
     E_GUARD=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Evento Guarda V06\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Palco\",\"capacity\":2,\"priceCents\":5000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_GUARD/publish" -H "Accept: application/json" >/dev/null

     T_GUARD=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_GUARD/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000003"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')
     ```
  2. Antes de 30s, acionar o cancelamento de evento + ingressos (`cancelEvent` + `cancelEventTickets` provido por `F3`) no container `app`, e em seguida forçar a resolução tardia no gateway (ou aguardar 45s no modo real):
     ```bash
     docker compose exec -T app node -e '
       const db = require("./dist/db/pool");
       const { cancelEvent } = require("./dist/services/events");
       const { cancelEventTickets, applyGatewayDecision } = require("./dist/services/tickets");
       const { createSimulatedPaymentGateway } = require("./dist/services/gateway");

       (async () => {
         const eventId = process.argv[1];
         const ticketId = process.argv[2];
         const res = await db.withTransaction(async (client) => {
           await cancelEvent(eventId, "acc_orga", client);
           return cancelEventTickets(eventId, client);
         });
         console.log("cancelEventTickets:", JSON.stringify(res));

         // Simula chegada da aprovação tardia do gateway (t + 60s)
         const gw = createSimulatedPaymentGateway(db.pool);
         gw.registerDecisionHandler(async (ev) => { await applyGatewayDecision(ev); });
         await gw.resolveDueCharges(new Date(Date.now() + 60000));

         const check = await db.query(
           "SELECT t.status AS ticket_status, e.status AS event_status, e.occupied_seats, pc.status AS charge_status, pc.callback_delivered_at IS NOT NULL AS delivered FROM tickets t JOIN events e ON e.id = t.event_id JOIN payment_charges pc ON pc.reference_id = t.id WHERE t.id = $1",
           [ticketId]
         );
         console.log("afterLateDecision:", JSON.stringify(check.rows[0]));
         await db.closePool();
       })().catch((e) => { console.error(e); process.exit(1); });
     ' "$E_GUARD" "$T_GUARD"
     ```
- **Critério de aprovação:**
  1. `cancelEventTickets` retorna `cancelledCount: 1`.
  2. Mesmo após a cobrança resolver para `charge_status: "approved"` e ser entregue (`delivered: true`), o ingresso permanece com **`ticket_status: "cancelled"`** (jamais volta para `confirmed`) e `occupied_seats` permanece `0`.

---

### `F3-V07` — Esgotamento de vagas (`0` disponíveis, inclusive por `pending`): vitrine exibe literalmente `Ingressos esgotados` e serviço retorna `409 sold_out` (`F3-CA05`)

- **Procedimento:**
  1. Criar e publicar `E_SOLD` com `capacity = 1` e ocupar a única vaga com cartão lento `4000000000000004` (`pending` por 30–40s):
     ```bash
     E_SOLD=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Show Esgotado V07\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Sala Pequena\",\"capacity\":1,\"priceCents\":6000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_SOLD/publish" -H "Accept: application/json" >/dev/null

     curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_SOLD/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000004"}' >/dev/null
     ```
  2. Imediatamente (antes de 30s, com a vaga ocupada por ingresso `pending`), inspecionar a vitrine HTML e enviar tentativas de compra JSON e HTML:
     ```bash
     # 1) Vitrine HTML como participante: deve exibir literalmente "Ingressos esgotados" e NÃO exibir formulário de compra para $E_SOLD
     SHOWCASE_HTML=$(curl -fsS -b "$COOKIE_PART" "$BASE/")
     echo "$SHOWCASE_HTML" | grep -F "Ingressos esgotados"
     echo "$SHOWCASE_HTML" | grep -F "/events/$E_SOLD/purchase" && echo "ERRO: formulario ainda apareceu!" || echo "OK: formulario ausente para evento esgotado"

     # 2) Tentativa direta JSON -> 409 sold_out
     curl -sS -w "\n%{http_code}\n" -b "$COOKIE_PART" \
       -X POST "$BASE/events/$E_SOLD/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}'

     # 3) Tentativa direta HTML form -> 409 contendo literalmente "Ingressos esgotados"
     HTML_SOLD=$(curl -sS -w "\nHTTP_CODE:%{http_code}" -b "$COOKIE_PART" \
       -X POST "$BASE/events/$E_SOLD/purchase" \
       -H "Content-Type: application/x-www-form-urlencoded" \
       --data-urlencode "cardNumber=4000000000000001")
     echo "$HTML_SOLD" | grep -F "Ingressos esgotados"
     echo "$HTML_SOLD" | tail -n 1

     # 4) Conferir no banco que continua apenas 1 ingresso e occupied_seats = 1
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT occupied_seats, capacity, (SELECT count(*) FROM tickets WHERE event_id = '$E_SOLD') AS tickets FROM events WHERE id = '$E_SOLD';"
     ```
- **Critério de aprovação:**
  1. `GET /` (HTML) exibe literalmente **`Ingressos esgotados`** para `E_SOLD` e não renderiza o formulário de compra dele.
  2. `POST /events/$E_SOLD/purchase` em JSON responde HTTP **`409`** com `"error":"sold_out"`.
  3. `POST /events/$E_SOLD/purchase` em HTML responde HTTP **`409`** contendo literalmente **`Ingressos esgotados`**.
  4. Banco confirma `occupied_seats = 1`, `capacity = 1` e exatamente `1` ingresso em `tickets`.

---

### `F3-V08` — PROVA OBRIGATÓRIA DE R07 SOB CONCORRÊNCIA: 30 compras simultâneas em evento de lotação 5 em 2 rodadas independentes (`F3-CA06`)

- **Objetivo:** provar sob rajada HTTP concorrente real que o `UPDATE` atômico no PostgreSQL impede completamente overselling (`occupied_seats <= capacity`).
- **Procedimento:** executar o bloco abaixo para **2 rodadas independentes** com eventos novos (`R1` e `R2`), cada um de lotação `5`:
  ```bash
  for ROUND in 1 2; do
    EVT=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
      -H "Content-Type: application/json" -H "Accept: application/json" \
      -d "{\"name\":\"Concorrencia R07 Rodada $ROUND\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Arena\",\"capacity\":5,\"priceCents\":1000}" \
      | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')

    curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$EVT/publish" -H "Accept: application/json" >/dev/null

    echo "=== Rodada $ROUND (evento $EVT, lotacao 5, 30 compras simultaneas) ==="
    seq 30 | xargs -P 30 -I{} curl -s -o /dev/null -w "%{http_code}\n" \
      -b "$COOKIE_PART" \
      -X POST "$BASE/events/$EVT/purchase" \
      -H "Content-Type: application/json" -H "Accept: application/json" \
      -d '{"cardNumber":"4000000000000001"}' | sort | uniq -c

    echo "--- Estado imediato no PostgreSQL (Rodada $ROUND) ---"
    docker compose exec -T db psql -U catraca -d catraca -c \
      "SELECT capacity, occupied_seats, (SELECT count(*) FROM tickets WHERE event_id = '$EVT') AS total_tickets, (SELECT count(DISTINCT code) FROM tickets WHERE event_id = '$EVT') AS distinct_codes FROM events WHERE id = '$EVT';"

    sleep 6
    echo "--- Estado apos confirmacao (Rodada $ROUND) ---"
    docker compose exec -T db psql -U catraca -d catraca -c \
      "SELECT capacity, occupied_seats, (SELECT count(*) FROM tickets WHERE event_id = '$EVT' AND status = 'confirmed') AS confirmed_tickets FROM events WHERE id = '$EVT';"
  done
  ```
- **Critério de aprovação (obrigatório em AMBAS as rodadas):**
  1. A contagem de status HTTP exibe **exatamente**:
     - **`5 202`** (5 compras aceitas em `pending`)
     - **`25 409`** (25 compras recusadas com `sold_out`)
     *(Zero respostas `500`, zero `202` extras).*
  2. No PostgreSQL imediatamente após a rajada: `capacity = 5`, `occupied_seats = 5`, `total_tickets = 5` e `distinct_codes = 5` (`occupied_seats <= capacity`).
  3. Após ~6 segundos: `confirmed_tickets = 5` e `occupied_seats = 5` (`availableSeats = 0`).

---

### `F3-V09` — Código único, página "Meus ingressos" (status em português e recarregamento) e isolamento por participante/API (`F3-CA07`, `CF-12`)

- **Procedimento:**
  1. Cadastrar um participante novo pela `F2` (`POST /register`):
     ```bash
     EMAIL_NEW="novo.f3.$(date +%s)@catraca.test"
     curl -fsS -c "$COOKIE_NEW" -X POST "$BASE/register" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Participante Novo F3\",\"email\":\"$EMAIL_NEW\",\"password\":\"senha123\"}" >/dev/null
     ```
  2. Criar e publicar `E_MY` (`capacity = 5`, `priceCents = 9000`):
     ```bash
     E_MY=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Noite do Samba V09\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Lapa\",\"capacity\":5,\"priceCents\":9000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_MY/publish" -H "Accept: application/json" >/dev/null
     ```
  3. Comprar 2 ingressos como o participante novo (`0001` e `0002`), 1 ingresso como o Participante Seed (`$COOKIE_PART`) e 1 ingresso via canal `partner_api` (`participant_id = NULL`):
     ```bash
     C_NEW_OK=$(curl -fsS -b "$COOKIE_NEW" -X POST "$BASE/events/$E_MY/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).code);')

     C_NEW_NO=$(curl -fsS -b "$COOKIE_NEW" -X POST "$BASE/events/$E_MY/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000002"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).code);')

     C_OTHER=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_MY/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).code);')

     C_API=$(docker compose exec -T app node -e '
       const db = require("./dist/db/pool");
       const { purchaseTicket } = require("./dist/services/tickets");
       const { createSimulatedPaymentGateway } = require("./dist/services/gateway");
       (async () => {
         const gw = createSimulatedPaymentGateway(db.pool);
         const res = await purchaseTicket({
           channel: "partner_api",
           eventId: process.argv[1],
           buyerEmail: "parceiro@example.com",
           cardNumber: "4000000000000001"
         }, gw);
         console.log(res.ticket.code);
         await db.closePool();
       })().catch((e) => { console.error(e); process.exit(1); });
     ' "$E_MY")

     echo "CODES: new_ok=$C_NEW_OK new_no=$C_NEW_NO other=$C_OTHER api=$C_API"
     ```
  4. Consultar `GET /my-tickets` como o participante novo imediatamente (status inicial `pendente`), depois recarregar após `6s` (status atualizados `confirmado` e `recusado`):
     ```bash
     echo "--- /my-tickets imediato ---"
     HTML_BEFORE=$(curl -fsS -b "$COOKIE_NEW" "$BASE/my-tickets")
     echo "$HTML_BEFORE" | grep -F "Noite do Samba V09"
     echo "$HTML_BEFORE" | grep -F "$C_NEW_OK"
     echo "$HTML_BEFORE" | grep -F "$C_NEW_NO"
     echo "$HTML_BEFORE" | grep -F "pendente"
     echo "$HTML_BEFORE" | grep -F "$C_OTHER" && echo "ERRO: vazou ingresso de outro participante!" || echo "OK: isolado de outro participante"
     echo "$HTML_BEFORE" | grep -F "$C_API" && echo "ERRO: vazou ingresso da API!" || echo "OK: isolado de ingresso partner_api"

     sleep 6
     echo "--- /my-tickets apos 6s (reload) ---"
     HTML_AFTER=$(curl -fsS -b "$COOKIE_NEW" "$BASE/my-tickets")
     echo "$HTML_AFTER" | grep -F "confirmado"
     echo "$HTML_AFTER" | grep -F "recusado"
     ```
  5. Conferir unicidade global de códigos e controle de acesso em `/my-tickets`:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT count(*) AS total, count(DISTINCT code) AS unique_codes FROM tickets;"
     curl -sS -o /dev/null -w "visitor:%{http_code}\n" "$BASE/my-tickets"
     curl -sS -o /dev/null -w "organizer:%{http_code}\n" -b "$COOKIE_ORGA" "$BASE/my-tickets"
     ```
- **Critério de aprovação:**
  1. Os 4 códigos gerados são todos distintos entre si; no banco, `total === unique_codes`.
  2. `GET /my-tickets` autenticado como `$COOKIE_NEW` exibe `Noite do Samba V09`, os códigos `$C_NEW_OK` e `$C_NEW_NO`, e status inicial `pendente` — e **nunca** exibe `$C_OTHER` nem `$C_API`.
  3. Ao recarregar `GET /my-tickets` após 6 segundos, os novos status em português (`confirmado` e `recusado`) aparecem corretamente.
  4. Visitante recebe HTTP `401` e Organizador recebe HTTP `403` em `GET /my-tickets`.

---

### `F3-V10` — Snapshot imutável de preço na compra frente à alteração posterior do evento (`F3-CA08`)

- **Procedimento:**
  ```bash
  E_PRICE=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
    -H "Content-Type: application/json" -H "Accept: application/json" \
    -d "{\"name\":\"Show Preco V10\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Teatro\",\"capacity\":3,\"priceCents\":10000}" \
    | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
  curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_PRICE/publish" -H "Accept: application/json" >/dev/null

  # Compra 1 a R$ 100,00 (10000)
  T_OLD=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_PRICE/purchase" \
    -H "Content-Type: application/json" -H "Accept: application/json" \
    -d '{"cardNumber":"4000000000000001"}' \
    | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')

  # Organizador A altera preço para R$ 150,00 (15000)
  curl -fsS -b "$COOKIE_ORGA" -X PATCH "$BASE/organizer/events/$E_PRICE" \
    -H "Content-Type: application/json" -H "Accept: application/json" \
    -d "{\"name\":\"Show Preco V10\",\"startsAt\":\"$FUTURE_DATE_2\",\"location\":\"Teatro\",\"capacity\":3,\"priceCents\":15000}" >/dev/null

  # Compra 2 a R$ 150,00 (15000)
  T_NEW=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_PRICE/purchase" \
    -H "Content-Type: application/json" -H "Accept: application/json" \
    -d '{"cardNumber":"4000000000000001"}' \
    | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')

  docker compose exec -T db psql -U catraca -d catraca -c \
    "SELECT id, price_cents FROM tickets WHERE id IN ('$T_OLD', '$T_NEW') ORDER BY created_at ASC;"
  ```
- **Critério de aprovação:**
  1. `$T_OLD` mantém **`price_cents = 10000`** (inalterado após a edição de preço do evento).
  2. `$T_NEW` registra **`price_cents = 15000`**.

---

### `F3-V11` — Sincronia de lotação entre `F3` e edição em `F1` (`CF-02`, `R03`, `R05`)

- **Procedimento:**
  ```bash
  E_CAP=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
    -H "Content-Type: application/json" -H "Accept: application/json" \
    -d "{\"name\":\"Evento Lotacao V11\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Clube\",\"capacity\":2,\"priceCents\":10000}" \
    | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
  curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_CAP/publish" -H "Accept: application/json" >/dev/null

  # Ocupar as 2 vagas via F3
  curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_CAP/purchase" \
    -H "Content-Type: application/json" -H "Accept: application/json" \
    -d '{"cardNumber":"4000000000000001"}' >/dev/null
  curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_CAP/purchase" \
    -H "Content-Type: application/json" -H "Accept: application/json" \
    -d '{"cardNumber":"4000000000000003"}' >/dev/null

  # 1) Tentar reduzir lotação abaixo das 2 vagas ocupadas -> 422 capacity_below_occupied
  curl -sS -w "\n%{http_code}\n" -b "$COOKIE_ORGA" -X PATCH "$BASE/organizer/events/$E_CAP" \
    -H "Content-Type: application/json" -H "Accept: application/json" \
    -d "{\"name\":\"Evento Lotacao V11\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Clube\",\"capacity\":1,\"priceCents\":10000}"

  # 2) Aumentar lotação para 3 -> 200 (disponibiliza 1 nova vaga)
  curl -sS -w "\n%{http_code}\n" -b "$COOKIE_ORGA" -X PATCH "$BASE/organizer/events/$E_CAP" \
    -H "Content-Type: application/json" -H "Accept: application/json" \
    -d "{\"name\":\"Evento Lotacao V11\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Clube\",\"capacity\":3,\"priceCents\":10000}"

  # 3) Comprar a 3ª vaga disponibilizada em F3 -> 202
  curl -sS -w "\n%{http_code}\n" -b "$COOKIE_PART" -X POST "$BASE/events/$E_CAP/purchase" \
    -H "Content-Type: application/json" -H "Accept: application/json" \
    -d '{"cardNumber":"4000000000000001"}'
  ```
- **Critério de aprovação:**
  1. Redução para `capacity = 1` retorna HTTP **`422`** com `error: "capacity_below_occupied"`.
  2. Aumento para `capacity = 3` retorna HTTP **`200`** com `availableSeats: 1`.
  3. A 3ª compra em `F3` é aceita com HTTP **`202`** (`status: "pending"`) e `events.occupied_seats` passa para `3`.

---

### `F3-V12` — Fluxo HTML web (`POST /events/:id/purchase` → `303 /my-tickets`) e invariante SQL de `R05`

- **Procedimento:**
  1. Criar e publicar `E_HTML` (`capacity = 2`, `priceCents = 4500`) e submeter a compra exatamente como o formulário HTML da vitrine:
     ```bash
     E_HTML=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Meetup HTML V12\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Coworking\",\"capacity\":2,\"priceCents\":4500}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_HTML/publish" -H "Accept: application/json" >/dev/null

     # Conferir que o formulário de compra está presente na vitrine para participante
     curl -fsS -b "$COOKIE_PART" "$BASE/" | grep -F "action=\"/events/$E_HTML/purchase\""

     # Submeter formulário HTML (sem Accept: application/json) -> 303 para /my-tickets
     curl -sS -D - -o /dev/null -b "$COOKIE_PART" \
       -X POST "$BASE/events/$E_HTML/purchase" \
       -H "Content-Type: application/x-www-form-urlencoded" \
       --data-urlencode "cardNumber=4000000000000001"
     ```
  2. Validar invariante `R05` no PostgreSQL sobre **todos** os eventos não cancelados:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c "
       SELECT e.id, e.occupied_seats,
              COUNT(t.id) FILTER (WHERE t.status IN ('pending', 'confirmed')) AS canonical_occupied
         FROM events e
         LEFT JOIN tickets t ON t.event_id = e.id
        WHERE e.status <> 'cancelled'
        GROUP BY e.id, e.occupied_seats
       HAVING e.occupied_seats <> COUNT(t.id) FILTER (WHERE t.status IN ('pending', 'confirmed'));
     "
     ```
- **Critério de aprovação:**
  1. A vitrine HTML renderiza `<form ... action="/events/$E_HTML/purchase">` para o participante autenticado.
  2. O `POST` do formulário HTML responde HTTP **`303 See Other`** com header `Location: /my-tickets` imediatamente.
  3. A consulta SQL de divergência do invariante `R05` retorna **0 linhas** (`occupied_seats` 100% sincronizado com `pending + confirmed` em todos os eventos ativos).

---

### `F3-V13` — Gates automatizados do projeto (typecheck, lint e testes, incluindo concorrência)

- **Procedimento:**
  ```bash
  ./scripts/gates.sh
  ```
- **Critério de aprovação:**
  1. Exit code `0`, passando integralmente `npm run typecheck`, `npm run lint` e `npm test` (`vitest run`).
  2. Todas as suítes da Wave 0 (`health`, `events`, `f2-auth`, `gateway`) e da F3 (`tickets.unit`, `tickets.integration`, `tickets.concurrency`) executam e passam sem falhas nem regressões.

---

## 3. Mapeamento PRD → Itens do Contrato

### 3.1 Critérios de Aceite da Feature `F3` (`F3-CA01` a `F3-CA08`)

Todos os critérios exatos da seção **"F3 — Compras e Vagas"** de [prd/PRD.md](file:///home/hermes/catraca/prd/PRD.md) estão mapeados abaixo:

| Critério do PRD | Regra(s) | Descrição (exata do PRD) | Itens verificáveis no contrato |
|---|---|---|---|
| **`F3-CA01`** | `R05`, `R06` | Uma compra (sempre de exatamente 1 ingresso) sobre um evento publicado com vaga disponível nasce com status `pendente` (`pending`), incrementa imediatamente as vagas ocupadas em 1 (reduzindo as vagas disponíveis em 1) e responde sem aguardar a decisão do gateway. | `F3-V02`, `F3-V12`, `F3-V13` |
| **`F3-CA02`** | `R06` | Uma tentativa de compra com cartão inválido (diferente de 16 dígitos numéricos) é rejeitada antes de criar qualquer ingresso e sem alterar as vagas ocupadas. | `F3-V03`, `F3-V13` |
| **`F3-CA03`** | `R02`, `R06` | Tentativas de compra para evento inexistente, em rascunho ou cancelado são recusadas sem criar ingresso nem alterar vagas. | `F3-V04`, `F3-V13` |
| **`F3-CA04`** | `R05`, `R08` | Quando o gateway aprova (ex.: cartão final `0001` em 2–5s), o ingresso transiciona de `pendente` para `confirmado` (`confirmed`) e continua ocupando a vaga; quando o gateway recusa (ex.: cartão final `0002` ou `0004`), o ingresso transiciona de `pendente` para `recusado` (`declined`) e a vaga é liberada (`vagas disponíveis` aumenta em 1). | `F3-V05`, `F3-V06`, `F3-V13` |
| **`F3-CA05`** | `R07` | Quando um evento publicado tem 0 vagas disponíveis (inclusive quando todas as vagas estão ocupadas por ingressos `pendentes`), novas tentativas de compra são recusadas: a vitrine exibe literalmente `Ingressos esgotados` (no lugar da ação de compra ou como resposta à tentativa) e o serviço retorna erro `sold_out`. | `F3-V07`, `F3-V13` |
| **`F3-CA06`** | `R07` | Sob compras simultâneas (ex.: 30 requisições paralelas para um evento novo de lotação 5, repetido em múltiplas rodadas com eventos distintos), exatamente 5 compras são aceitas (`pending`) e exatamente 25 são recusadas por falta de vaga (`sold_out`); as vagas ocupadas nunca excedem a lotação. | `F3-V08`, `F3-V13` |
| **`F3-CA07`** | `R09` | Todo ingresso criado recebe um código único (não repetido entre ingressos). Na página **"Meus ingressos"**, o participante autenticado visualiza somente os ingressos que comprou, exibindo para cada um: nome do evento, status em português (`pendente`, `confirmado`, `recusado`, `cancelado` ou `estornado`) e o código único; ao recarregar a página após a resposta do gateway, o novo status é exibido. | `F3-V09`, `F3-V12`, `F3-V13` |
| **`F3-CA08`** | `R03` | Cada ingresso armazena o preço vigente do evento no momento exato da sua compra; uma alteração posterior de preço no evento não modifica o valor registrado nos ingressos já comprados. | `F3-V10`, `F3-V13` |

### 3.2 Critérios Cross-Feature sob Responsabilidade da `F3` (`prd/PRD.md` §6)

| Critério Cross-Feature | Dependência / Fronteira | Regra(s) | Resumo (PRD) | Itens verificáveis no contrato |
|---|---|---|---|---|
| **`CF-01`** | `D1: F1 → F3` | `R02`, `R06` | Evento `draft` em `F1` não pode ser comprado em `F3`; assim que publicado em `F1`, `F3` passa a aceitá-lo usando sua `capacity` e `priceCents`. | `F3-V02`, `F3-V04` |
| **`CF-02`** | `D1: F1 → F3` | `R03`, `R05` | Após `F3` ocupar *N* vagas (`pending`/`confirmed`), editar lotação em `F1` para `< N` é rejeitado; aumentar lotação é aceito e disponibiliza novas vagas em `F3`. | `F3-V11` |
| **`CF-03`** | `D2: F4 → F3` | `R06`, `R08`, `R09` | Compra em `F3` nasce `pending` sem bloquear; cartão `0001` via `F4` confirma em até 5s e aparece `confirmado` em "Meus ingressos"; cartão `0004` permanece `pending` ocupando vaga nos primeiros 30s e passa a `declined` liberando vaga até 45s. | `F3-V05`, `F3-V09` |
| **`CF-12`** | `F2 ↔ F3` | `R06`, `R09`, `R13` | Participante recém-cadastrado via `F2` compra na vitrine (`F3`) e vê apenas seus próprios ingressos em "Meus ingressos"; ingressos de outro participante ou do canal `partner_api` nunca aparecem na sua lista. | `F3-V09` |

---

## 4. Diretrizes para o Relatório de Avaliação

- A avaliação deve ser executada por um **agente independente** em contexto separado de quem escreveu a spec ou o código da `F3`.
- Cada rodada gera um **novo arquivo imutável** em `features/f3-compras/relatorios/` (ex.: `features/f3-compras/relatorios/avaliacao-01.md`), commitado exatamente uma vez (`git log -- <arquivo>` com 1 commit).
- O relatório deve registrar: data, hash do commit avaliado, ferramenta e modelo utilizados, e veredito (`APROVADO` ou `REPROVADO`) com evidência concreta (comandos, saídas HTTP/SQL e contagem da rajada de concorrência `5 202` / `25 409`) para **todos os itens `F3-V01` a `F3-V13`** e todos os critérios `F3-CA01`–`F3-CA08` e `CF-01`, `CF-02`, `CF-03`, `CF-12`.
- A feature `F3` só é considerada concluída quando o relatório mais recente aprovar **100% dos itens** (`F3-V01` a `F3-V13`).

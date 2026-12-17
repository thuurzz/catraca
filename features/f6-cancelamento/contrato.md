# Contrato de Avaliação — F6: Cancelamento

> **Feature:** `F6` — Cancelamento  
> **Wave:** 2 *(consome `F1` Eventos, `F3` Compras e Vagas, guarda `F2` e reconciliação assíncrona `F4`)*  
> **Regras do PRD:** `R11` *(com efeitos verificados sobre `R02`, `R04`, `R05`, `R10`, `R12`, `R13`)*  
> **Critérios do PRD cobertos:** `F6-CA01`, `F6-CA02`, `F6-CA03`, `F6-CA04` + cross-feature `CF-05`, `CF-06`, `CF-13`, `CF-14`  
> **Spec de referência:** [spec.md](file:///home/hermes/catraca/features/f6-cancelamento/spec.md)  
> **Plano de referência:** [plano.md](file:///home/hermes/catraca/features/f6-cancelamento/plano.md)

Este documento é o **acordo formal entre o agente implementador e o agente avaliador independente**. Todos os itens abaixo são verificáveis por comando concreto (`curl`, `psql`, `node`, `./scripts/gates.sh`) e efeito observável no ambiente padrão do produto.

> **Nota de independência na Wave 2:** como `F5`, `F6`, `F7` e `F8` são desenvolvidas em paralelo em branches próprias, todos os comandos abaixo funcionam tanto na **branch isolada da `F6`** quanto na **`main` integrada** (exercitando diretamente os contratos providos por `F1` e `F3` para os canais `partner_api`, check-in e painel, e opcionalmente as rotas `/api/partner/*` caso `F8` já esteja presente).

---

## 1. Pré-requisitos de Ambiente

Antes de iniciar a verificação dos itens deste contrato, o avaliador deve subir um ambiente limpo no **modo simulado padrão** (sem overrides de latência nem chaves externas):

1. **Confirmar ausência de overrides de latência** (`GATEWAY_MODE` ausente ou `simulated`; nenhuma variável `GATEWAY_*_MS` definida no shell ou `.env`).
2. **Derrubar e subir o ambiente com os comandos do harness:**
   ```bash
   ./scripts/down.sh
   ./scripts/up.sh
   ```
   - **Esperado:** exit code `0`, PostgreSQL saudável, schema, migrações e seed aplicados sem erros.
3. **Confirmar healthcheck e modo padrão do gateway:**
   ```bash
   curl -fsS http://localhost:3000/health
   # Esperado: {"ok":true}

   docker compose exec -T app printenv GATEWAY_MODE
   # Esperado: simulated
   ```
4. **Preparar variáveis e sessões autenticadas da avaliação (seed `F2`):**
   ```bash
   export BASE="http://localhost:3000"
   export KEY="partner-key-catraca-123"
   export FUTURE_DATE="$(date -u -d '+30 days' '+%Y-%m-%dT21:00:00-03:00')"
   export FUTURE_DATE_2="$(date -u -d '+45 days' '+%Y-%m-%dT21:00:00-03:00')"
   export COOKIE_ORGA="/tmp/f6_orga.cookies"
   export COOKIE_ORGB="/tmp/f6_orgb.cookies"
   export COOKIE_PART="/tmp/f6_part.cookies"
   rm -f "$COOKIE_ORGA" "$COOKIE_ORGB" "$COOKIE_PART"

   # Login Organizador A
   curl -fsS -c "$COOKIE_ORGA" -X POST "$BASE/login" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d '{"email":"orga@catraca.test","password":"senha-orga"}' >/dev/null

   # Login Organizador B
   curl -fsS -c "$COOKIE_ORGB" -X POST "$BASE/login" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d '{"email":"orgb@catraca.test","password":"senha-orgb"}' >/dev/null

   # Login Participante Seed
   curl -fsS -c "$COOKIE_PART" -X POST "$BASE/login" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d '{"email":"part@catraca.test","password":"senha-part"}' >/dev/null
   ```
   *(Em macOS, substituir `date -u -d '+30 days'` por `date -u -v+30d` e `+45 days` por `-v+45d`.)*

---

## 2. Itens Verificáveis do Contrato

Cada item abaixo deve receber veredito **APROVADO** (`PASS`) ou **REPROVADO** (`FAIL`) no relatório de avaliação, acompanhado da evidência real obtida na execução.

### `F6-V01` — Cancelamento irreversível de evento `published` pela página de gestão e bloqueio de edição/republicação (`F6-CA01`, `CF-05`)

- **Procedimento:**
  1. Criar um evento `E1` em `draft` (lotação `5`, preço `5000` = R$ 50,00) como Organizador A e comprovar que cancelar em `draft` é rejeitado (`409 invalid_status_transition`):
     ```bash
     E1=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Show Cancelamento V01\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Bar Central\",\"capacity\":5,\"priceCents\":5000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     echo "E1=$E1"

     # Tentar cancelar em draft -> 409 invalid_status_transition
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E1/cancel" -H "Accept: application/json"
     ```
  2. Publicar `E1`, confirmar que o botão/formulário de cancelamento existe na página de gestão (`GET /organizer/events/$E1`) e cancelar via formulário HTML (`POST /organizer/events/$E1/cancel` → `303`):
     ```bash
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E1/publish" \
       -H "Accept: application/json" >/dev/null

     # Página de gestão publicada exibe formulário de cancelamento
     curl -fsS -b "$COOKIE_ORGA" "$BASE/organizer/events/$E1" \
       | grep -F "action=\"/organizer/events/$E1/cancel\""

     # Cancelar pelo fluxo HTML da página de gestão -> 303 para /organizer/events/$E1
     curl -sS -D - -o /dev/null -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E1/cancel"
     ```
  3. Comprovar irreversibilidade no banco, na página de gestão HTML e em requisições diretas ao backend (duplo cancelamento, edição via `POST /edit`, edição via `PATCH /:id` e republicação via `POST /publish`):
     ```bash
     # Estado no PostgreSQL
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT id, status, occupied_seats, capacity FROM events WHERE id = '$E1';"

     # Página de gestão cancelada: sem form de edição, sem form de publicação, sem form de cancelamento
     HTML_CANCELLED=$(curl -fsS -b "$COOKIE_ORGA" "$BASE/organizer/events/$E1")
     echo "$HTML_CANCELLED" | grep -F "Cancelado"
     echo "$HTML_CANCELLED" | grep -F "/organizer/events/$E1/edit" && echo "ERRO: form de edição visível!" || echo "OK: form de edição ausente"
     echo "$HTML_CANCELLED" | grep -F "/organizer/events/$E1/publish" && echo "ERRO: form de publicação visível!" || echo "OK: form de publicação ausente"
     echo "$HTML_CANCELLED" | grep -F "/organizer/events/$E1/cancel" && echo "ERRO: form de cancelamento visível!" || echo "OK: form de cancelamento ausente"

     # Duplo cancelamento -> 409 event_cancelled
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E1/cancel" -H "Accept: application/json"

     # Edição direta via PATCH -> 409 event_cancelled
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X PATCH "$BASE/organizer/events/$E1" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Tentativa Editada\",\"startsAt\":\"$FUTURE_DATE_2\",\"location\":\"Outro Local\",\"capacity\":10,\"priceCents\":9900}"

     # Edição direta via POST /edit (form HTML) -> 409
     curl -sS -o /dev/null -w "POST_EDIT_HTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E1/edit" \
       -H "Content-Type: application/x-www-form-urlencoded" \
       --data-urlencode "name=Tentativa Editada" \
       --data-urlencode "startsAt=2027-06-01T21:00" \
       --data-urlencode "location=Outro Local" \
       --data-urlencode "capacity=10" \
       --data-urlencode "price=99,00"

     # Republicação direta via POST /publish -> 409 event_cancelled
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E1/publish" -H "Accept: application/json"

     # Conferir que o evento permanece intacto em 'cancelled' com nome original
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT id, name, status, capacity, price_cents FROM events WHERE id = '$E1';"
     ```
- **Critério de aprovação:**
  1. Cancelar em `draft` retorna HTTP **`409`** com `"error":"invalid_status_transition"`.
  2. Página de gestão do evento `published` exibe o formulário `action="/organizer/events/$E1/cancel"`; o `POST` HTML responde **`303 See Other`** com `Location: /organizer/events/$E1`.
  3. No PostgreSQL, `status = 'cancelled'` e `occupied_seats = 0`.
  4. Página de gestão após cancelamento exibe `Cancelado` e **não** contém formulários de edição, publicação ou cancelamento.
  5. Duplo cancelamento, `PATCH`, `POST /edit` e `POST /publish` retornam todos HTTP **`409`** (`"error":"event_cancelled"` em JSON), e os dados do evento no PostgreSQL permanecem inalterados (`name = 'Show Cancelamento V01'`, `status = 'cancelled'`).

---

### `F6-V02` — Controle de acesso e isolamento de organizador no cancelamento (`F6-CA01`, `R13`)

- **Procedimento:**
  1. Criar e publicar `E_ACL` como Organizador A:
     ```bash
     E_ACL=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Evento Isolamento V02\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Sala A\",\"capacity\":3,\"priceCents\":4000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_ACL/publish" \
       -H "Accept: application/json" >/dev/null
     ```
  2. Tentar cancelar `E_ACL` como Visitante (sem cookie), como Participante (`$COOKIE_PART`) e como Organizador B (`$COOKIE_ORGB`):
     ```bash
     echo "visitor=$(curl -sS -w ' HTTP:%{http_code}' -X POST "$BASE/organizer/events/$E_ACL/cancel" -H 'Accept: application/json')"
     echo "participant=$(curl -sS -w ' HTTP:%{http_code}' -b "$COOKIE_PART" -X POST "$BASE/organizer/events/$E_ACL/cancel" -H 'Accept: application/json')"
     echo "orgb=$(curl -sS -w ' HTTP:%{http_code}' -b "$COOKIE_ORGB" -X POST "$BASE/organizer/events/$E_ACL/cancel" -H 'Accept: application/json')"

     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT id, status FROM events WHERE id = '$E_ACL';"
     ```
- **Critério de aprovação:**
  1. Visitante recebe HTTP **`401`**, Participante recebe HTTP **`403`** e Organizador B recebe HTTP **`403`**, sem exposição de dados de `E_ACL` na resposta.
  2. No PostgreSQL, `E_ACL` permanece com `status = 'published'`.

---

### `F6-V03` — Saída imediata da vitrine/listagem e recusa de novas compras (`404 event_not_available`) (`F6-CA02`, `CF-05`)

- **Procedimento:**
  1. Criar e publicar `E2` (lotação `5`, preço `5000`), confirmar que aparece na vitrine (`GET /`) antes do cancelamento e cancelar via JSON (`POST /organizer/events/$E2/cancel`):
     ```bash
     E2=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Jazz Saida Vitrine V03\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Porão\",\"capacity\":5,\"priceCents\":5000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E2/publish" -H "Accept: application/json" >/dev/null

     echo "--- Antes do cancelamento (deve aparecer em GET /) ---"
     curl -fsS -H "Accept: application/json" "$BASE/" \
       | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log('visible_before=', d.events.some(e => e.id === '$E2'));"

     echo "--- Cancelamento JSON ---"
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E2/cancel" -H "Accept: application/json"
     ```
  2. Imediatamente após cancelar, verificar ausência na vitrine HTML/JSON e em `listPublishedEvents()` (contrato consumido por `F8`), e recusa de compra na vitrine (`POST /events/$E2/purchase`) e no canal `partner_api`:
     ```bash
     # 1) Vitrine JSON e HTML não contêm E2
     curl -fsS -H "Accept: application/json" "$BASE/" \
       | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log('visible_after_json=', d.events.some(e => e.id === '$E2'));"
     curl -fsS "$BASE/" | grep -F "Jazz Saida Vitrine V03" && echo "ERRO: apareceu na vitrine HTML!" || echo "OK: fora da vitrine HTML"

     # 2) Compra via vitrine -> 404 {"error":"event_not_available",...}
     curl -sS -w "\nHTTP:%{http_code}\n" -b "$COOKIE_PART" \
       -X POST "$BASE/events/$E2/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}'

     # 3) Contrato consumido pela API de parceiros (listPublishedEvents + purchaseTicket canal partner_api)
     docker compose exec -T app node -e '
       const db = require("./dist/db/pool");
       const { listPublishedEvents } = require("./dist/services/events");
       const { purchaseTicket } = require("./dist/services/tickets");
       const { createSimulatedPaymentGateway } = require("./dist/services/gateway");
       (async () => {
         const eventId = process.argv[1];
         const published = await listPublishedEvents();
         console.log("in_listPublishedEvents=", published.some(e => e.id === eventId));
         const gw = createSimulatedPaymentGateway(db.pool);
         try {
           await purchaseTicket({ channel: "partner_api", eventId, buyerEmail: "api@example.com", cardNumber: "4000000000000001" }, gw);
           console.log("ERRO: compra partner_api nao foi recusada!");
           process.exit(1);
         } catch (err) {
           console.log("partner_purchase_error=", JSON.stringify({ code: err.code, statusCode: err.statusCode }));
         }
         await db.closePool();
       })().catch((e) => { console.error(e); process.exit(1); });
     ' "$E2"

     # 4) Se a rota HTTP de F8 (/api/partner/events) já estiver montada na main, validar também via HTTP
     PARTNER_STATUS=$(curl -sS -o /dev/null -w "%{http_code}" -H "X-Api-Key: $KEY" "$BASE/api/partner/events")
     if [ "$PARTNER_STATUS" = "200" ]; then
       echo "--- F8 ativa: validando GET /api/partner/events e POST /api/partner/events/$E2/purchases ---"
       curl -fsS -H "X-Api-Key: $KEY" "$BASE/api/partner/events" \
         | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log('in_partner_api_list=', d.some(e => e.id === '$E2'));"
       curl -sS -w "\nHTTP:%{http_code}\n" -X POST "$BASE/api/partner/events/$E2/purchases" \
         -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
         -d '{"buyerEmail":"api@example.com","cardNumber":"4000000000000001"}'
     else
       echo "F8 ainda não integrada nesta branch (HTTP=$PARTNER_STATUS); contratos F1/F3 para API verificados no passo 3."
     fi

     # 5) Confirmar 0 ingressos criados para E2
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT count(*) AS tickets_after_cancel FROM tickets WHERE event_id = '$E2';"
     ```
- **Critério de aprovação:**
  1. Antes do cancelamento: `visible_before= true`.
  2. Cancelamento JSON responde HTTP **`200`** com `event.status: "cancelled"`, `event.occupiedSeats: 0`, `event.availableSeats: 0`.
  3. Imediatamente após cancelar: `visible_after_json= false`, `OK: fora da vitrine HTML` e `in_listPublishedEvents= false`.
  4. Compra pela vitrine retorna HTTP **`404`** com `"error":"event_not_available"`; serviço `purchaseTicket` no canal `partner_api` retorna `{"code":"event_not_available","statusCode":404}` (e, se `F8` estiver integrada, `in_partner_api_list= false` e `POST /api/partner/events/$E2/purchases` retorna HTTP **`404`** `{"error":"event_not_available"}`).
  5. `tickets_after_cancel = 0`.

---

### `F6-V04` — Zeramento de vagas e transição em até 10s (`confirmed → refunded`, `pending → cancelled`, `declined` preservado) para ambos os canais (`F6-CA03`, `CF-06`)

- **Procedimento:**
  1. Criar e publicar `E3` (lotação `6`, preço `5000` = R$ 50,00) e criar 5 ingressos cobrindo **ambos os canais** (`web` e `partner_api`) e os três status pré-cancelamento (`confirmed`, `pending`, `declined`):
     ```bash
     E3=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Festival Transicao V04\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Galpão\",\"capacity\":6,\"priceCents\":5000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E3/publish" -H "Accept: application/json" >/dev/null

     # 1) Web confirmado (0001) e Web recusado (0002)
     T_WEB_CONF=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E3/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')

     T_WEB_DECL=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E3/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000002"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')

     # 2) Partner API confirmado (0001)
     T_API_CONF=$(docker compose exec -T app node -e '
       const db = require("./dist/db/pool");
       const { purchaseTicket } = require("./dist/services/tickets");
       const { createSimulatedPaymentGateway } = require("./dist/services/gateway");
       (async () => {
         const gw = createSimulatedPaymentGateway(db.pool);
         const res = await purchaseTicket({ channel: "partner_api", eventId: process.argv[1], buyerEmail: "conf@example.com", cardNumber: "4000000000000001" }, gw);
         console.log(res.ticket.id);
         await db.closePool();
       })().catch((e) => { console.error(e); process.exit(1); });
     ' "$E3")

     # Aguardar 6s para 0001 -> confirmed e 0002 -> declined
     sleep 6

     # 3) Agora criar 2 pendentes lentos: Web pending (0003) e Partner API pending (0004)
     T_WEB_PEND=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E3/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000003"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')

     T_API_PEND=$(docker compose exec -T app node -e '
       const db = require("./dist/db/pool");
       const { purchaseTicket } = require("./dist/services/tickets");
       const { createSimulatedPaymentGateway } = require("./dist/services/gateway");
       (async () => {
         const gw = createSimulatedPaymentGateway(db.pool);
         const res = await purchaseTicket({ channel: "partner_api", eventId: process.argv[1], buyerEmail: "pend@example.com", cardNumber: "4000000000000004" }, gw);
         console.log(res.ticket.id);
         await db.closePool();
       })().catch((e) => { console.error(e); process.exit(1); });
     ' "$E3")

     echo "--- Estado pré-cancelamento (2 confirmed, 2 pending, 1 declined; occupied_seats=4) ---"
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT id, channel, status FROM tickets WHERE event_id = '$E3' ORDER BY created_at ASC;"
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT status, occupied_seats, capacity FROM events WHERE id = '$E3';"
     ```
  2. Cancelar `E3` medindo o tempo e conferir em até 10 segundos o estado no PostgreSQL e em `GET /my-tickets`:
     ```bash
     T_START=$(node -e 'console.log(Date.now())')
     CANCEL_RES=$(curl -sS -w "\nHTTP:%{http_code}" -b "$COOKIE_ORGA" \
       -X POST "$BASE/organizer/events/$E3/cancel" -H "Accept: application/json")
     T_END=$(node -e 'console.log(Date.now())')
     echo "$CANCEL_RES"
     echo "CANCEL_ELAPSED_MS=$((T_END - T_START))"

     echo "--- Estado pós-cancelamento no PostgreSQL ---"
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT id, channel, status FROM tickets WHERE event_id = '$E3' ORDER BY created_at ASC;"
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT status, occupied_seats, capacity FROM events WHERE id = '$E3';"

     echo "--- Vagas disponíveis via GET /organizer/events/$E3 (JSON) ---"
     curl -fsS -b "$COOKIE_ORGA" -H "Accept: application/json" "$BASE/organizer/events/$E3" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log({ status: d.event.status, occupiedSeats: d.event.occupiedSeats, availableSeats: d.event.availableSeats });'

     echo "--- Rótulos em português em GET /my-tickets ---"
     curl -fsS -b "$COOKIE_PART" -H "Accept: application/json" "$BASE/my-tickets" \
       | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.tickets.filter(t => t.eventId === '$E3').map(t => ({ id: t.ticketId, status: t.status, label: t.statusLabel })));"
     ```
- **Critério de aprovação:**
  1. Antes do cancelamento: `T_WEB_CONF` e `T_API_CONF` estão `confirmed`; `T_WEB_PEND` e `T_API_PEND` estão `pending`; `T_WEB_DECL` está `declined`; `occupied_seats = 4`.
  2. `POST /organizer/events/$E3/cancel` retorna HTTP **`200`** com `cancelledTickets: 2`, `refundedTickets: 2`, `event.availableSeats: 0`, `event.occupiedSeats: 0`, e `CANCEL_ELAPSED_MS < 10000` (em até 10 segundos).
  3. No PostgreSQL:
     - `T_WEB_CONF` (`web`) → **`refunded`**
     - `T_API_CONF` (`partner_api`) → **`refunded`**
     - `T_WEB_PEND` (`web`) → **`cancelled`**
     - `T_API_PEND` (`partner_api`) → **`cancelled`**
     - `T_WEB_DECL` (`web`) → permanece **`declined`**
     - `events.occupied_seats = 0` e `GET /organizer/events/$E3` reporta `availableSeats: 0`.
  4. `GET /my-tickets` exibe os rótulos exatos em português para os 3 ingressos web do participante: `estornado` (`refunded`), `cancelado` (`cancelled`) e `recusado` (`declined`).

---

### `F6-V05` — PROVA OBRIGATÓRIA DE RESPOSTA TARDIA DO GATEWAY (MODO PADRÃO REAL, 45+ SEGUNDOS): cartões lentos `0003` e `0004` permanecem `cancelled` (`F6-CA04`, `CF-06`)

- **Objetivo:** provar no **modo simulado padrão real** (sem acelerar relógio nem mockar gateway) que, quando o gateway devolve uma aprovação tardia (`0003`, 30–40s) ou uma recusa tardia (`0004`, 30–40s) após o cancelamento do evento, o status dos ingressos **não** muda e `occupied_seats` permanece `0`.
- **Procedimento:**
  1. Criar e publicar `E4` (lotação `5`, preço `5000`), comprar `T_SLOW_0003` (cartão lento aprovado `4000000000000003` via vitrine), `T_SLOW_0004` (cartão lento recusado `4000000000000004` via canal `partner_api`) e `T_FAST_0001` (cartão rápido aprovado `4000000000000001` via vitrine):
     ```bash
     E4=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Show Resposta Tardia V05\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Palco Principal\",\"capacity\":5,\"priceCents\":5000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E4/publish" -H "Accept: application/json" >/dev/null

     T_BUY_EPOCH=$(date +%s)

     # 1) Cartão lento aprovado 0003 (30-40s) pela vitrine
     T_SLOW_0003=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E4/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000003"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')

     # 2) Cartão lento recusado 0004 (30-40s) pelo canal partner_api
     T_SLOW_0004=$(docker compose exec -T app node -e '
       const db = require("./dist/db/pool");
       const { purchaseTicket } = require("./dist/services/tickets");
       const { createSimulatedPaymentGateway } = require("./dist/services/gateway");
       (async () => {
         const gw = createSimulatedPaymentGateway(db.pool);
         const res = await purchaseTicket({ channel: "partner_api", eventId: process.argv[1], buyerEmail: "lento0004@example.com", cardNumber: "4000000000000004" }, gw);
         console.log(res.ticket.id);
         await db.closePool();
       })().catch((e) => { console.error(e); process.exit(1); });
     ' "$E4")

     # 3) Cartão rápido aprovado 0001 (2-5s) pela vitrine (esperar confirmar antes de cancelar, reproduzindo Passo 12 do Fluxo do avaliador)
     T_FAST_0001=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E4/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')

     sleep 6
     echo "--- Em t=~6s (0001=confirmed; 0003 e 0004 ainda pending antes dos 30s) ---"
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT t.id, t.status AS ticket_status, pc.card_last4, pc.status AS charge_status FROM tickets t JOIN payment_charges pc ON pc.reference_id = t.id WHERE t.event_id = '$E4' ORDER BY t.created_at ASC;"
     ```
  2. **Antes de completar 30 segundos da compra**, cancelar `E4`, verificar imediatamente (`≤ 10s`) que `0003` e `0004` viraram `cancelled` e `0001` virou `refunded`:
     ```bash
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E4/cancel" \
       -H "Accept: application/json"
     echo ""

     echo "--- Imediatamente após cancelar (t < 30s) ---"
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT t.id, t.status AS ticket_status, t.resolved_at IS NOT NULL AS ticket_has_resolved_at, pc.card_last4, pc.status AS charge_status, e.occupied_seats FROM tickets t JOIN payment_charges pc ON pc.reference_id = t.id JOIN events e ON e.id = t.event_id WHERE t.event_id = '$E4' ORDER BY t.created_at ASC;"
     ```
  3. **Aguardar até completar 45+ segundos** a partir de `T_BUY_EPOCH` (tempo real para o `GatewayWorker` resolver e entregar `approved` do `0003` e `declined` do `0004`), recarregar `GET /my-tickets` e inspecionar o banco:
     ```bash
     NOW_EPOCH=$(date +%s)
     WAIT_SEC=$((47 - (NOW_EPOCH - T_BUY_EPOCH)))
     if [ "$WAIT_SEC" -gt 0 ]; then
       echo "Aguardando ${WAIT_SEC}s para completar 47s reais da compra..."
       sleep "$WAIT_SEC"
     fi

     echo "--- Em t >= 47s (após resposta tardia real do gateway) ---"
     curl -fsS -b "$COOKIE_PART" -H "Accept: application/json" "$BASE/my-tickets" \
       | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.tickets.filter(t => t.eventId === '$E4').map(t => ({ id: t.ticketId, status: t.status, label: t.statusLabel })));"

     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT t.id, t.status AS ticket_status, t.resolved_at IS NOT NULL AS ticket_has_resolved_at, pc.card_last4, pc.status AS charge_status, pc.callback_delivered_at IS NOT NULL AS callback_delivered, e.status AS event_status, e.occupied_seats FROM tickets t JOIN payment_charges pc ON pc.reference_id = t.id JOIN events e ON e.id = t.event_id WHERE t.event_id = '$E4' ORDER BY t.created_at ASC;"
     ```
- **Critério de aprovação:**
  1. Em `t ≈ 6s` (pré-cancelamento): `T_FAST_0001` está `confirmed`; `T_SLOW_0003` e `T_SLOW_0004` ainda estão `pending` (com `charge_status = 'pending'`).
  2. Logo após cancelar (`t < 30s`, em menos de 10s): `T_FAST_0001` está `refunded`; `T_SLOW_0003` e `T_SLOW_0004` estão **`cancelled`**; `occupied_seats = 0`.
  3. Após **45+ segundos** da compra (resposta tardia real do gateway já entregue):
     - Em `payment_charges`: `T_SLOW_0003` tem `charge_status = 'approved'` e `callback_delivered = t`; `T_SLOW_0004` tem `charge_status = 'declined'` e `callback_delivered = t`.
     - Em `tickets`: **`T_SLOW_0003` permanece `cancelled`** (`ticket_has_resolved_at = f`), **`T_SLOW_0004` permanece `cancelled`** (`ticket_has_resolved_at = f`) e **`T_FAST_0001` permanece `refunded`**.
     - Em `events`: `event_status = 'cancelled'` e `occupied_seats = 0`.
     - Em `GET /my-tickets` (HTML/JSON): `T_SLOW_0003` continua aparecendo como **`cancelado`** (`cancelled`) e `T_FAST_0001` como **`estornado`** (`refunded`).

---

### `F6-V06` — Consistência pós-cancelamento nas fronteiras de Check-in (`CF-13`) e Painel/Receita (`CF-14`)

- **Procedimento:**
  1. Criar e publicar `E5` (lotação `5`, preço `5000` = R$ 50,00), comprar 1 ingresso rápido `T_C6` (`4000000000000001`, esperar confirmar, anotar código `C6`) e 1 ingresso lento `T_P5` (`4000000000000003`, fica `pending`), e cancelar `E5` antes de 30s (espelhando os passos 12–14 do Fluxo do avaliador):
     ```bash
     E5=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Show Fronteiras V06\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Auditório\",\"capacity\":5,\"priceCents\":5000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E5/publish" -H "Accept: application/json" >/dev/null

     BUY_C6=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E5/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}')
     T_C6=$(echo "$BUY_C6" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')
     C6=$(echo "$BUY_C6" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).code);')

     sleep 6

     # Segundo ingresso (pending de cartão lento 0003)
     curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E5/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000003"}' >/dev/null

     # Cancelar E5 antes de 30s
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E5/cancel" -H "Accept: application/json"
     echo ""
     ```
  2. Verificar fronteira de **Check-in (`CF-13`)** e fronteira de **Painel/Receita (`CF-14`)**:
     ```bash
     # 1) Página de gestão exibe literalmente "Evento cancelado" na seção de check-in e "Vagas disponíveis: 0"
     MANAGE_E5=$(curl -fsS -b "$COOKIE_ORGA" "$BASE/organizer/events/$E5")
     echo "$MANAGE_E5" | grep -A 4 'id="event-checkin"'
     echo "$MANAGE_E5" | grep -A 5 'id="event-panel"'

     # 2) Contratos de F3 consumidos por F5 (check-in) e F7 (painel)
     docker compose exec -T app node -e '
       const db = require("./dist/db/pool");
       const {
         findTicketByCodeWithEvent,
         markTicketCheckedIn,
         getEventTicketStats,
         getEventSeatAvailability
       } = require("./dist/services/tickets");
       (async () => {
         const eventId = process.argv[1];
         const ticketId = process.argv[2];
         const code = process.argv[3];

         const found = await findTicketByCodeWithEvent(code);
         const checkinAttempt = await markTicketCheckedIn(ticketId, eventId);
         const stats = await getEventTicketStats(eventId);
         const seats = await getEventSeatAvailability(eventId);

         console.log("CF13_ticket=", JSON.stringify({
           code: found?.code,
           status: found?.status,
           eventCancelled: found?.eventCancelled,
           checkedIn: found?.checkedIn,
           markTicketCheckedInResult: checkinAttempt
         }));
         console.log("CF14_panel=", JSON.stringify({
           confirmedCount: stats.confirmedCount,
           pendingCount: stats.pendingCount,
           checkedInCount: stats.checkedInCount,
           availableSeats: seats?.availableSeats,
           revenueCents: stats.revenueCents,
           refundedCount: stats.refundedCount,
           cancelledCount: stats.cancelledCount
         }));
         await db.closePool();
       })().catch((e) => { console.error(e); process.exit(1); });
     ' "$E5" "$T_C6" "$C6"
     ```
- **Critério de aprovação:**
  1. **Fronteira Check-in (`CF-13`):**
     - `#event-checkin` na página de gestão exibe literalmente **`Evento cancelado`** (sem permitir liberar entrada).
     - `findTicketByCodeWithEvent(C6)` retorna `status: "refunded"`, `eventCancelled: true`, `checkedIn: false`.
     - `markTicketCheckedIn(T_C6, E5)` retorna **`null`** (bloqueado no SQL pela guarda `e.status <> 'cancelled' AND t.status = 'confirmed'`).
  2. **Fronteira Painel/Receita (`CF-14`):**
     - `#event-panel` exibe `Vagas disponíveis: 0`.
     - `CF14_panel` retorna exatamente: `confirmedCount: 0`, `pendingCount: 0`, `checkedInCount: 0`, `availableSeats: 0`, **`revenueCents: 0`** (`R$ 0,00`), **`refundedCount: 1`** e `cancelledCount: 1` (estorno nunca somado como receita).

---

### `F6-V07` — Gates automatizados do projeto (typecheck, lint e testes sem regressões)

- **Procedimento:**
  ```bash
  ./scripts/gates.sh
  ```
- **Critério de aprovação:**
  1. Exit code `0`, passando integralmente `npm run typecheck`, `npm run lint` e `npm test` (`vitest run`).
  2. A suíte `tests/cancellation.test.ts` executa e aprova todos os cenários da `F6`, e todas as suítes anteriores (`health`, `events`, `f2-auth`, `gateway`, `tickets.*`) continuam passando sem regressões.

---

## 3. Mapeamento PRD → Itens do Contrato

### 3.1 Critérios de Aceite da Feature `F6` (`F6-CA01` a `F6-CA04`)

Todos os critérios exatos da seção **"F6 — Cancelamento"** de [prd/PRD.md](file:///home/hermes/catraca/prd/PRD.md) estão mapeados abaixo:

| Critério do PRD | Regra(s) | Descrição (exata do PRD) | Itens verificáveis no contrato |
|---|---|---|---|
| **`F6-CA01`** | `R11` | O organizador consegue cancelar um evento `published` pela sua página de gestão; o cancelamento é irreversível — após cancelado, o evento não pode ser editado nem republicado (nem pela interface nem por requisição direta ao backend). | `F6-V01`, `F6-V02`, `F6-V07` |
| **`F6-CA02`** | `R02`, `R11` | Imediatamente após o cancelamento, o evento deixa de aparecer na vitrine pública e na listagem da API de parceiros, e qualquer tentativa de compra é recusada (na API, `404` com `{"error":"event_not_available"}`). | `F6-V03`, `F6-V07` |
| **`F6-CA03`** | `R05`, `R11` | Após o cancelamento, as vagas disponíveis do evento passam a ser `0` e, em até **10 segundos**, todos os ingressos `confirmed` (de ambos os canais, vitrine e API) passam para `estornado` (`refunded`) e todos os ingressos `pending` passam para `cancelado` (`cancelled`), enquanto ingressos já `declined` permanecem `declined`. | `F6-V04`, `F6-V07` |
| **`F6-CA04`** | `R11` | Se existir ingresso `pending` de cartão lento (ex.: final `0003` ou `0004`, com atraso de 30–40s) quando o evento for cancelado, o ingresso passa para `cancelled` em até 10 segundos e **permanece `cancelled`** mesmo após decorridos 45+ segundos (depois que o gateway devolve aprovação ou recusa tardia). | `F6-V05`, `F6-V07` |

### 3.2 Critérios Cross-Feature sob Responsabilidade da `F6` (`prd/PRD.md` §6)

| Critério Cross-Feature | Dependência / Fronteira | Regra(s) | Resumo (PRD) | Itens verificáveis no contrato |
|---|---|---|---|---|
| **`CF-05`** | `D4: F1 → F6` | `R02`, `R04`, `R11` | Cancelar um evento publicado de `F1` através de `F6` (na página de gestão) remove imediatamente o evento da vitrine de `F1` e bloqueia em `F1` qualquer tentativa posterior de edição ou republicação do evento. | `F6-V01`, `F6-V03` |
| **`CF-06`** | `D5: F3 → F6` | `R05`, `R08`, `R11` | Ao cancelar via `F6` um evento que possui ingressos `confirmed` e `pending` criados em `F3` (incluindo um `pending` de cartão lento final `0003` ou `0004`), em até 10 segundos `F3` reflete os confirmados como `refunded`, os pendentes como `cancelled` e as vagas disponíveis como `0`; após 45 segundos (resposta tardia do gateway), o `cancelled` permanece inalterado em `F3` e em "Meus ingressos". | `F6-V04`, `F6-V05` |
| **`CF-13`** | `F6 + F5 + F3` | `R10`, `R11` | Após cancelar um evento em `F6` que possuía um ingresso confirmado `C6` (agora `refunded` em `F3`), submeter `C6` no check-in de `F5` exibe exatamente `Evento cancelado` (ou a página de gestão exibe `Evento cancelado` no lugar do campo), jamais `Entrada liberada` nem `Ingresso não confirmado`. | `F6-V06` |
| **`CF-14`** | `F6 + F7 + F3` | `R05`, `R11`, `R12` | Após o cancelamento de um evento em `F6` que tinha 1 ingresso `confirmed` e 1 ingresso `pending`, em até 10 segundos o painel de `F7` exibe `Confirmados: 0`, `Pendentes: 0`, `Check-ins: 0`, `Vagas disponíveis: 0`, `Receita: R$ 0,00` e `Estornados: 1`, comprovando que estorno nunca é somado como receita. | `F6-V06` |

---

## 4. Diretrizes para o Relatório de Avaliação

- A avaliação deve ser executada por um **agente independente** em contexto separado de quem escreveu a spec ou o código da `F6`.
- Cada rodada gera um **novo arquivo imutável** em `features/f6-cancelamento/relatorios/` (ex.: `features/f6-cancelamento/relatorios/avaliacao-01.md`), commitado exatamente uma vez (`git log -- <arquivo>` com 1 commit).
- O relatório deve registrar: data, hash do commit avaliado, ferramenta e modelo utilizados, e veredito (`APROVADO` ou `REPROVADO`) com evidência concreta (comandos, respostas HTTP, saídas SQL e prova em tempo real de 45+ segundos de `F6-V05`) para **todos os itens `F6-V01` a `F6-V07`** e todos os critérios `F6-CA01`–`F6-CA04`, `CF-05`, `CF-06`, `CF-13` e `CF-14`.
- A feature `F6` só é considerada concluída quando o relatório mais recente aprovar **100% dos itens** (`F6-V01` a `F6-V07`).

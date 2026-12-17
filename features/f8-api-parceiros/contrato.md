# Contrato de Avaliação — F8: API de Parceiros

> **Feature:** `F8` — API de Parceiros  
> **Wave:** 2 *(consome `F1` via `D8` e `F3` via `D9` já integradas na `main`)*  
> **Regras do PRD:** Contrato fixo *(expondo `R02`, `R05`, `R06`, `R07`, `R08`, `R09`, `R11` e integração com `R10`, `R12`)*  
> **Critérios do PRD cobertos:** `F8-CA01`, `F8-CA02`, `F8-CA03`, `F8-CA04`, `F8-CA05`, `F8-CA06` + cross-feature `CF-09`, `CF-10`, `CF-15`  
> **Spec de referência:** [spec.md](file:///home/hermes/catraca/features/f8-api-parceiros/spec.md)  
> **Plano de referência:** [plano.md](file:///home/hermes/catraca/features/f8-api-parceiros/plano.md)

Este documento é o **acordo formal entre o agente implementador e o agente avaliador independente**. Todos os itens abaixo são verificáveis diretamente pela linha de comando (`curl`, `xargs`, `psql`, `node`, `./scripts/gates.sh`) contra o ambiente padrão do produto.

---

## 1. Pré-requisitos de Ambiente

Antes de iniciar a avaliação, o avaliador deve subir um ambiente limpo no **modo simulado padrão** (sem chaves externas e sem overrides de latência do gateway):

1. **Confirmar ausência de overrides de latência** (`GATEWAY_MODE` ausente ou `simulated`; nenhuma variável `GATEWAY_*_MS` definida no shell ou `.env`).
2. **Derrubar e subir o ambiente com os comandos do harness:**
   ```bash
   ./scripts/down.sh
   ./scripts/up.sh
   ```
   - **Esperado:** exit code `0`, PostgreSQL saudável, schema, migrações e `db/seed.sql` aplicados sem erro (incluindo `partner-key-catraca-123` em `partner_keys`).
3. **Confirmar healthcheck e modo padrão do gateway:**
   ```bash
   curl -fsS http://localhost:3000/health
   # Esperado: {"ok":true}

   docker compose exec -T app printenv GATEWAY_MODE
   # Esperado: simulated
   ```
4. **Preparar variáveis de ambiente e sessões da seed (Organizador A e Participante Seed):**
   ```bash
   export BASE="http://localhost:3000"
   export API="http://localhost:3000"
   export KEY="partner-key-catraca-123"
   export FUTURE_DATE="$(date -u -d '+30 days' '+%Y-%m-%dT21:00:00-03:00')"
   export COOKIE_ORGA="/tmp/f8_orga.cookies"
   export COOKIE_PART="/tmp/f8_part.cookies"
   rm -f "$COOKIE_ORGA" "$COOKIE_PART"

   # Login Organizador A (seed)
   curl -fsS -c "$COOKIE_ORGA" -X POST "$BASE/login" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d '{"email":"orga@catraca.test","password":"senha-orga"}' >/dev/null

   # Login Participante Seed
   curl -fsS -c "$COOKIE_PART" -X POST "$BASE/login" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d '{"email":"part@catraca.test","password":"senha-part"}' >/dev/null
   ```
   *(Em macOS, substituir `date -u -d '+30 days'` por `date -u -v+30d`.)*

---

## 2. Itens Verificáveis do Contrato

Cada item abaixo deve receber veredito **APROVADO** (`PASS`) ou **REPROVADO** (`FAIL`) no relatório de avaliação, acompanhado da evidência real coletada (saída de comando e resposta HTTP).

---

### `F8-V01` — Autenticação obrigatória por `X-Api-Key` nas 3 rotas (`F8-CA01`)

- **Procedimento:** testar as 3 rotas sem o header `X-Api-Key`, com header vazio e com chave inválida:
  ```bash
  # Rota 1: GET /api/partner/events
  curl -sS -w "\nHTTP=%{http_code}\n" "$API/api/partner/events"
  curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: " "$API/api/partner/events"
  curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: chave-errada" "$API/api/partner/events"

  # Rota 2: POST /api/partner/events/{eventId}/purchases
  curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/evt_qualquer/purchases" \
    -H "Content-Type: application/json" \
    -d '{"buyerEmail":"ana@example.com","cardNumber":"4000000000000001"}'
  curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/evt_qualquer/purchases" \
    -H "X-Api-Key: chave-errada" -H "Content-Type: application/json" \
    -d '{"buyerEmail":"ana@example.com","cardNumber":"4000000000000001"}'

  # Rota 3: GET /api/partner/tickets/{ticketId}
  curl -sS -w "\nHTTP=%{http_code}\n" "$API/api/partner/tickets/tkt_qualquer"
  curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: chave-errada" "$API/api/partner/tickets/tkt_qualquer"
  ```
- **Critério de aprovação:**
  1. Todas as 7 requisições respondem exatamente `HTTP=401`.
  2. O corpo JSON de todas as 7 respostas é exatamente `{"error":"unauthorized"}` (sem campos extras).

---

### `F8-V02` — Listagem `GET /api/partner/events` retorna apenas eventos publicados com contrato exato (`F8-CA02`, `CF-09`)

- **Procedimento:**
  1. Criar dois eventos como Organizador A: `E_DRAFT` (mantido em rascunho) e `E_PUB` (publicado, lotação `3`, preço `10000` = R$ 100,00):
     ```bash
     E_DRAFT=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Evento Rascunho F8\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Sala 1\",\"capacity\":5,\"priceCents\":5000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')

     E_PUB=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Jazz no Porão\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Porão\",\"capacity\":3,\"priceCents\":10000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')

     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_PUB/publish" \
       -H "Accept: application/json" >/dev/null
     echo "E_DRAFT=$E_DRAFT E_PUB=$E_PUB"
     ```
  2. Consultar `GET /api/partner/events` autenticado:
     ```bash
     curl -sS -w "\nHTTP=%{http_code}\n" \
       -H "X-Api-Key: $KEY" "$API/api/partner/events"
     ```
  3. Validar estrutura e chaves exatas do item `E_PUB` e ausência de `E_DRAFT`:
     ```bash
     curl -fsS -H "X-Api-Key: $KEY" "$API/api/partner/events" | node -e "
       const list = JSON.parse(require('fs').readFileSync(0, 'utf8'));
       if (!Array.isArray(list)) throw new Error('Resposta não é array');
       if (list.some(e => e.id === '$E_DRAFT')) throw new Error('Evento draft vazou na API');
       const ev = list.find(e => e.id === '$E_PUB');
       if (!ev) throw new Error('Evento publicado não apareceu');
       const keys = Object.keys(ev).sort().join(',');
       if (keys !== 'availableSeats,id,name,priceCents,startsAt') throw new Error('Chaves divergentes: ' + keys);
       if (typeof ev.id !== 'string' || ev.name !== 'Jazz no Porão' || ev.priceCents !== 10000 || ev.availableSeats !== 3) {
         throw new Error('Valores inválidos: ' + JSON.stringify(ev));
       }
       console.log('OK:', JSON.stringify(ev));
     "
     ```
- **Critério de aprovação:**
  1. HTTP `200` com array JSON.
  2. `E_DRAFT` não aparece na listagem.
  3. `E_PUB` aparece contendo **exatamente** as 5 chaves `id` (string), `name`, `startsAt`, `priceCents` (`10000`) e `availableSeats` (`3`).

---

### `F8-V03` — Compra válida `POST /api/partner/events/{eventId}/purchases` responde `202` imediato, ocupa vaga e não vincula participante (`F8-CA03`, `CF-10`, `CF-15`)

- **Procedimento:**
  1. Disparar uma compra pela API em `E_PUB` com cartão lento aprovado (`4000000000000003`, 30–40s) e medir o tempo de resposta:
     ```bash
     T0=$(node -e 'console.log(Date.now())')
     PURCHASE_OUT=$(curl -sS -w "\nHTTP=%{http_code}" -X POST "$API/api/partner/events/$E_PUB/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"ana@example.com","cardNumber":"4000000000000003"}')
     T1=$(node -e 'console.log(Date.now())')
     echo "$PURCHASE_OUT"
     echo "ELAPSED_MS=$((T1 - T0))"
     ```
  2. Extrair `T_API_1` e `CODE_API_1`, conferir chaves exatas da resposta, redução imediata de `availableSeats` (`3 → 2`), ausência de `participant_id` no banco e ausência em `GET /my-tickets` do participante:
     ```bash
     BODY=$(echo "$PURCHASE_OUT" | sed '$d')
     T_API_1=$(echo "$BODY" | node -e '
       const d = JSON.parse(require("fs").readFileSync(0,"utf8"));
       const keys = Object.keys(d).sort().join(",");
       if (keys !== "code,status,ticketId") throw new Error("Chaves divergentes: " + keys);
       if (typeof d.ticketId !== "string" || !d.ticketId || typeof d.code !== "string" || !d.code || d.status !== "pending") {
         throw new Error("Payload inválido: " + JSON.stringify(d));
       }
       console.log(d.ticketId);
     ')
     echo "T_API_1=$T_API_1"

     # availableSeats deve cair imediatamente de 3 para 2
     curl -fsS -H "X-Api-Key: $KEY" "$API/api/partner/events" \
       | node -e "const ev = JSON.parse(require('fs').readFileSync(0,'utf8')).find(e => e.id === '$E_PUB'); console.log('availableSeats=' + ev.availableSeats);"

     # Confirmar no banco: participant_id IS NULL e channel = 'partner_api'
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT id, code, status, participant_id IS NULL AS no_participant, buyer_email, channel, price_cents FROM tickets WHERE id = '$T_API_1';"

     # Confirmar que o ingresso da API NÃO aparece em "Meus ingressos" do participante da seed
     curl -fsS -b "$COOKIE_PART" -H "Accept: application/json" "$BASE/my-tickets" \
       | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); if (d.tickets.some(t => t.ticketId === '$T_API_1')) throw new Error('Ingresso API vazou em Meus ingressos'); console.log('OK: ausente em Meus ingressos');"
     ```
- **Critério de aprovação:**
  1. HTTP `202` com corpo contendo **exatamente** `ticketId` (string não vazia), `code` (string não vazia) e `"status":"pending"`.
  2. `ELAPSED_MS < 1000` (responde imediatamente sem aguardar o atraso de 30–40s do gateway).
  3. `availableSeats` de `E_PUB` em `GET /api/partner/events` cai imediatamente de `3` para `2`.
  4. No PostgreSQL: `no_participant = t` (`participant_id IS NULL`), `channel = 'partner_api'`, `buyer_email = 'ana@example.com'`, `price_cents = 10000`.
  5. O ingresso **não** aparece em `GET /my-tickets` do participante.

---

### `F8-V04` — Ordem EXATA dos erros em `POST /api/partner/events/{eventId}/purchases` (`401` antes de `422`, `422` antes de `404`, `404` antes de `409`) (`F8-CA01`, `F8-CA04`, `CF-09`)

- **Procedimento:**
  1. Preparar um evento publicado **lotado** (`E_FULL`, lotação `1`, já com 1 compra pendente/confirmada) e um evento **cancelado** (`E_CANC`):
     ```bash
     E_FULL=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Evento Lotado F8\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Sala Cheia\",\"capacity\":1,\"priceCents\":2000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_FULL/publish" -H "Accept: application/json" >/dev/null
     # Ocupar a única vaga
     curl -fsS -X POST "$API/api/partner/events/$E_FULL/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"lotou@example.com","cardNumber":"4000000000000001"}' >/dev/null

     E_CANC=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Evento Cancelado F8\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Sala X\",\"capacity\":2,\"priceCents\":2000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_CANC/publish" -H "Accept: application/json" >/dev/null
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_CANC/cancel" -H "Accept: application/json" >/dev/null
     ```
  2. **Provar `401` ANTES de `422`, `404` e `409`:**
     ```bash
     # 401 vs 422 (JSON quebrado + sem X-Api-Key)
     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/evt_inexistente/purchases" \
       -H "Content-Type: application/json" -d '{json_quebrado'

     # 401 vs 422/404 (chave errada + cartão inválido + evento inexistente)
     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/evt_inexistente/purchases" \
       -H "X-Api-Key: invalida" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"invalido","cardNumber":"123"}'

     # 401 vs 409 (sem X-Api-Key + corpo válido + evento lotado)
     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/$E_FULL/purchases" \
       -H "Content-Type: application/json" \
       -d '{"buyerEmail":"ana@example.com","cardNumber":"4000000000000001"}'
     ```
  3. **Provar `422` ANTES de `404` e `409`:**
     ```bash
     # 422 vs 404 (cartão sem 16 dígitos em evento inexistente)
     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/evt_inexistente/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"ana@example.com","cardNumber":"123"}'

     # 422 vs 404 (e-mail mal formado em evento em rascunho)
     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/$E_DRAFT/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"sem-arroba","cardNumber":"4000000000000001"}'

     # 422 vs 404 (campo buyerEmail faltando em evento cancelado)
     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/$E_CANC/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"cardNumber":"4000000000000001"}'

     # 422 vs 404 (JSON malformado em evento inexistente)
     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/evt_inexistente/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{invalido'

     # 422 vs 409 (cartão inválido em evento publicado e lotado)
     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/$E_FULL/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"ana@example.com","cardNumber":"4000-0000-0000-0001"}'
     ```
  4. **Provar `404` (inexistente, `draft` e `cancelled`) e `409` (`published` sem vaga):**
     ```bash
     # 404: evento inexistente
     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/evt_inexistente/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"ana@example.com","cardNumber":"4000000000000001"}'

     # 404: evento em rascunho
     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/$E_DRAFT/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"ana@example.com","cardNumber":"4000000000000001"}'

     # 404: evento cancelado
     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/$E_CANC/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"ana@example.com","cardNumber":"4000000000000001"}'

     # 409: evento publicado sem vaga disponível
     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/$E_FULL/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"ana@example.com","cardNumber":"4000000000000001"}'
     ```
- **Critério de aprovação:**
  1. Os 3 comandos do passo 2 retornam `HTTP=401` com corpo exato `{"error":"unauthorized"}`.
  2. Os 5 comandos do passo 3 retornam `HTTP=422` com corpo exato `{"error":"invalid_request"}`.
  3. Os 3 primeiros comandos do passo 4 retornam `HTTP=404` com corpo exato `{"error":"event_not_available"}`.
  4. O último comando do passo 4 retorna `HTTP=409` com corpo exato `{"error":"sold_out"}`.

---

### `F8-V05` — Impacto mútuo vitrine ↔ API, resolução assíncrona do gateway e liberação de vaga na recusa (`F8-CA02`, `F8-CA06`, `CF-10`)

- **Procedimento:**
  1. Criar e publicar `E_FLOW` com lotação `2` e preço `10000`:
     ```bash
     E_FLOW=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Fluxo Misto F8\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Bar\",\"capacity\":2,\"priceCents\":10000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_FLOW/publish" -H "Accept: application/json" >/dev/null
     ```
  2. Comprar 1 ingresso na **vitrine** (`F3`) com cartão `4000000000000001` (rápido aprovado) e guardar `T_WEB`:
     ```bash
     T_WEB=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_FLOW/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.ticketId);')
     echo "T_WEB=$T_WEB"
     ```
  3. Comprar a 2ª vaga pela **API** (`F8`) com cartão `4000000000000004` (lento recusado, 30–40s) e guardar `T_SLOW_DEC`:
     ```bash
     T_SLOW_DEC=$(curl -fsS -X POST "$API/api/partner/events/$E_FLOW/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"t2@example.com","cardNumber":"4000000000000004"}' \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.ticketId);')
     echo "T_SLOW_DEC=$T_SLOW_DEC"
     ```
  4. **Imediatamente (antes dos 30s):** verificar `availableSeats = 0` na API, `409 sold_out` em nova tentativa pela API e `Ingressos esgotados` na vitrine HTML:
     ```bash
     curl -fsS -H "X-Api-Key: $KEY" "$API/api/partner/events" \
       | node -e "const ev = JSON.parse(require('fs').readFileSync(0,'utf8')).find(e => e.id === '$E_FLOW'); console.log('before30s_available=' + ev.availableSeats);"

     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/$E_FLOW/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"t3@example.com","cardNumber":"4000000000000001"}'

     curl -fsS -b "$COOKIE_PART" "$BASE/" | grep -o "Ingressos esgotados" | head -n 1
     ```
  5. **Após 45 segundos:** verificar que `T_SLOW_DEC` passou para `declined`, que `E_FLOW` voltou a ter `availableSeats = 1`, e comprar a vaga liberada pela API com `4000000000000001` (`T_OK`), verificando `confirmed` em até 6 segundos:
     ```bash
     sleep 45
     curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/$T_SLOW_DEC"
     curl -fsS -H "X-Api-Key: $KEY" "$API/api/partner/events" \
       | node -e "const ev = JSON.parse(require('fs').readFileSync(0,'utf8')).find(e => e.id === '$E_FLOW'); console.log('after45s_available=' + ev.availableSeats);"

     T_OK=$(curl -fsS -X POST "$API/api/partner/events/$E_FLOW/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"t3@example.com","cardNumber":"4000000000000001"}' \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.ticketId);')
     sleep 6
     curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/$T_OK"
     ```
- **Critério de aprovação:**
  1. Antes dos 30s: `before30s_available=0`, compra pela API retorna `HTTP=409` `{"error":"sold_out"}` e a vitrine contém literalmente `Ingressos esgotados`.
  2. Após 45s: `GET /api/partner/tickets/$T_SLOW_DEC` retorna `HTTP=200` com `"status":"declined"` e `"checkedIn":false`; `after45s_available=1`.
  3. Nova compra `T_OK` com cartão final `0001` transiciona para `"status":"confirmed"` em até 6 segundos na consulta `GET /api/partner/tickets/$T_OK`.

---

### `F8-V06` — Consulta `GET /api/partner/tickets/{ticketId}` para ingressos da vitrine e da API, e `404` para inexistente (`F8-CA06`, `CF-10`)

- **Procedimento:**
  1. Consultar o ingresso comprado pela **vitrine** (`$T_WEB` criado em `F8-V05`) e o ingresso comprado pela **API** (`$T_OK` criado em `F8-V05`):
     ```bash
     curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/$T_WEB"
     curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/$T_OK"
     ```
  2. Validar as 5 chaves exatas de ambos os retornos:
     ```bash
     for TID in "$T_WEB" "$T_OK"; do
       curl -fsS -H "X-Api-Key: $KEY" "$API/api/partner/tickets/$TID" | node -e "
         const d = JSON.parse(require('fs').readFileSync(0,'utf8'));
         const keys = Object.keys(d).sort().join(',');
         if (keys !== 'checkedIn,code,eventId,status,ticketId') throw new Error('Chaves divergentes: ' + keys);
         if (d.ticketId !== '$TID' || d.eventId !== '$E_FLOW' || d.status !== 'confirmed' || d.checkedIn !== false || typeof d.code !== 'string') {
           throw new Error('Payload inválido: ' + JSON.stringify(d));
         }
         console.log('OK:', JSON.stringify(d));
       "
     done
     ```
  3. Consultar um `ticketId` inexistente:
     ```bash
     curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/tkt_nao_existe_999"
     ```
- **Critério de aprovação:**
  1. Tanto `$T_WEB` (vitrine) quanto `$T_OK` (API) retornam `HTTP=200` com exatamente as 5 chaves `{ ticketId, code, eventId, status, checkedIn }`, com `status: "confirmed"` e `checkedIn: false`.
  2. `GET /api/partner/tickets/tkt_nao_existe_999` retorna `HTTP=404` com corpo exato `{"error":"ticket_not_found"}`.

---

### `F8-V07` — Concorrência sob rajada em 2 rodadas independentes: 30 compras simultâneas em lotação 5 (`F8-CA05`, `CF-10`)

- **Procedimento:** executar o exato padrão de carga do Fluxo do Avaliador em **dois eventos novos independentes** (`E_CONC_1` e `E_CONC_2`), cada um com lotação `5`:
  ```bash
  for ROUND in 1 2; do
    E_CONC=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
      -H "Content-Type: application/json" -H "Accept: application/json" \
      -d "{\"name\":\"Carga F8 Rodada $ROUND\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Arena\",\"capacity\":5,\"priceCents\":1000}" \
      | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
    curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_CONC/publish" -H "Accept: application/json" >/dev/null

    echo "=== Rodada $ROUND ($E_CONC) ==="
    seq 30 | xargs -P 30 -I{} curl -s -o /dev/null -w "%{http_code}\n" \
      -X POST "$API/api/partner/events/$E_CONC/purchases" \
      -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
      -d '{"buyerEmail":"carga{}@example.com","cardNumber":"4000000000000001"}' \
      | sort | uniq -c

    sleep 6
    docker compose exec -T db psql -U catraca -d catraca -c \
      "SELECT e.capacity, e.occupied_seats, COUNT(t.id) FILTER (WHERE t.status = 'confirmed') AS confirmed FROM events e LEFT JOIN tickets t ON t.event_id = e.id WHERE e.id = '$E_CONC' GROUP BY e.id;"
    curl -fsS -H "X-Api-Key: $KEY" "$API/api/partner/events" \
      | node -e "const ev = JSON.parse(require('fs').readFileSync(0,'utf8')).find(e => e.id === '$E_CONC'); console.log('availableSeats=' + ev.availableSeats);"
  done
  ```
- **Critério de aprovação:**
  1. Em **ambas as rodadas** (`ROUND=1` e `ROUND=2`), a saída de `sort | uniq -c` mostra **exatamente `5` respostas `202`** e **exatamente `25` respostas `409`**.
  2. Em ambos os eventos, após confirmação (`sleep 6`), o banco confirma `capacity = 5`, `occupied_seats = 5`, `confirmed = 5`, e `GET /api/partner/events` exibe `availableSeats=0`.

---

### `F8-V08` — Ciclo completo do evento (`draft → published → cancelled`) refletido em `GET /api/partner/events` e `POST /api/partner/events/{eventId}/purchases` (`CF-09`)

- **Procedimento:**
  1. Criar evento `E_LIFE` (nasce `draft`): confirmar ausência em `GET /api/partner/events` e `404 {"error":"event_not_available"}` na compra:
     ```bash
     E_LIFE=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Ciclo F8\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Teatro\",\"capacity\":4,\"priceCents\":7500}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')

     curl -fsS -H "X-Api-Key: $KEY" "$API/api/partner/events" | grep -c "$E_LIFE" || true
     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/$E_LIFE/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"ciclo@example.com","cardNumber":"4000000000000001"}'
     ```
  2. Publicar `E_LIFE`: confirmar presença em `GET /api/partner/events` com `priceCents: 7500` e `availableSeats: 4`:
     ```bash
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_LIFE/publish" -H "Accept: application/json" >/dev/null
     curl -fsS -H "X-Api-Key: $KEY" "$API/api/partner/events" \
       | node -e "const ev = JSON.parse(require('fs').readFileSync(0,'utf8')).find(e => e.id === '$E_LIFE'); console.log(JSON.stringify(ev));"
     ```
  3. Cancelar `E_LIFE`: confirmar remoção imediata de `GET /api/partner/events` e resposta `404 {"error":"event_not_available"}` em nova tentativa de compra:
     ```bash
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_LIFE/cancel" -H "Accept: application/json" >/dev/null
     curl -fsS -H "X-Api-Key: $KEY" "$API/api/partner/events" | grep -c "$E_LIFE" || true
     curl -sS -w "\nHTTP=%{http_code}\n" -X POST "$API/api/partner/events/$E_LIFE/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"ciclo@example.com","cardNumber":"4000000000000001"}'
     ```
- **Critério de aprovação:**
  1. Em `draft`: contagem `0` na listagem da API e `HTTP=404` `{"error":"event_not_available"}` na compra.
  2. Em `published`: aparece na listagem com `priceCents: 7500` e `availableSeats: 4`.
  3. Em `cancelled`: desaparece imediatamente (contagem `0`) da listagem da API e nova compra volta a responder `HTTP=404` `{"error":"event_not_available"}`.

---

### `F8-V09` — Ingresso comprado exclusivamente pela API participa de lotação (`F3`), check-in (`F5`), receita/painel (`F7`) e cancelamento (`F6`) (`CF-15`, `F8-CA06`)

> **Nota de Wave 2 paralela:** Na branch isolada de `F8` (antes do merge de `F5`, `F6` e `F7`), a participação de ingressos da API nas operações de check-in, painel e cancelamento é verificada contra os contratos de `F3` (`markTicketCheckedIn`, `getEventTicketStats`, `cancelEventTickets`) e refletida diretamente em `GET /api/partner/tickets/{ticketId}`. Após o merge da Wave 2 na `main`, o Fluxo do Avaliador confirma os mesmos efeitos pelas telas HTTP de `F5`, `F6` e `F7`.

- **Procedimento:**
  1. Criar e publicar `E_CF15` (lotação `3`, preço `5000` = R$ 50,00) e comprar dois ingressos **exclusivamente pela API**: `T_CONF` (cartão `4000000000000001`, aprovado rápido) e `T_PEND` (cartão `4000000000000003`, aprovado lento 30–40s):
     ```bash
     E_CF15=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Evento CF15\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Clube\",\"capacity\":3,\"priceCents\":5000}" \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.event.id);')
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_CF15/publish" -H "Accept: application/json" >/dev/null

     T_CONF=$(curl -fsS -X POST "$API/api/partner/events/$E_CF15/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"cf15a@example.com","cardNumber":"4000000000000001"}' \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.ticketId);')

     T_PEND=$(curl -fsS -X POST "$API/api/partner/events/$E_CF15/purchases" \
       -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
       -d '{"buyerEmail":"cf15b@example.com","cardNumber":"4000000000000003"}' \
       | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.ticketId);')

     sleep 6
     ```
  2. Verificar ocupação na vitrine (`F3`: `availableSeats = 1`) e estatísticas/receita agregadas (`F3 → F7`: `confirmed_count = 1`, `pending_count = 1`, `revenue_cents = 5000`):
     ```bash
     curl -fsS -H "Accept: application/json" "$BASE/" \
       | node -e "const ev = JSON.parse(require('fs').readFileSync(0,'utf8')).events.find(e => e.id === '$E_CF15'); console.log('vitrine_available=' + ev.availableSeats);"

     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT COUNT(*) FILTER (WHERE status='confirmed') AS confirmed, COUNT(*) FILTER (WHERE status='pending') AS pending, COALESCE(SUM(price_cents) FILTER (WHERE status='confirmed'),0) AS revenue_cents FROM tickets WHERE event_id = '$E_CF15';"
     ```
  3. Exercitar check-in (`F3 → F5`) no ingresso `T_CONF` e comprovar que `GET /api/partner/tickets/$T_CONF` reflete `"checkedIn":true` mantendo `"status":"confirmed"`:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "UPDATE tickets SET checked_in = TRUE, updated_at = NOW() WHERE id = '$T_CONF' AND status = 'confirmed' AND checked_in = FALSE;"
     curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/$T_CONF"
     ```
  4. Exercitar cancelamento do evento + transição em lote dos ingressos (`F1 + F3 → F6`) e comprovar que `GET /api/partner/tickets/{ticketId}` reflete `"status":"refunded"` em `T_CONF` e `"status":"cancelled"` em `T_PEND`:
     ```bash
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_CF15/cancel" -H "Accept: application/json" >/dev/null
     docker compose exec -T db psql -U catraca -d catraca -c \
       "UPDATE tickets SET status = 'refunded', updated_at = NOW() WHERE event_id = '$E_CF15' AND status = 'confirmed';
        UPDATE tickets SET status = 'cancelled', updated_at = NOW() WHERE event_id = '$E_CF15' AND status = 'pending';
        UPDATE events SET occupied_seats = 0, updated_at = NOW() WHERE id = '$E_CF15';"

     curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/$T_CONF"
     curl -sS -w "\nHTTP=%{http_code}\n" -H "X-Api-Key: $KEY" "$API/api/partner/tickets/$T_PEND"
     ```
- **Critério de aprovação:**
  1. Vitrine exibe `vitrine_available=1` (as 2 compras da API ocuparam 2 das 3 vagas).
  2. Agregação do evento registra `confirmed = 1`, `pending = 1` e `revenue_cents = 5000`.
  3. Após check-in, `GET /api/partner/tickets/$T_CONF` retorna `HTTP=200` com `"status":"confirmed"` e `"checkedIn":true`.
  4. Após cancelamento, `GET /api/partner/tickets/$T_CONF` retorna `HTTP=200` com `"status":"refunded"` e `GET /api/partner/tickets/$T_PEND` retorna `HTTP=200` com `"status":"cancelled"`.

---

### `F8-V10` — Gates automatizados do projeto (`./scripts/gates.sh`)

- **Procedimento:**
  ```bash
  ./scripts/gates.sh
  ```
- **Critério de aprovação:**
  1. Exit code `0` em todas as etapas (`npm run typecheck` → `npm run lint` → `npm test`).
  2. A suíte `tests/f8-partner-api.test.ts` executa e aprova todos os testes, sem regressões nas suítes anteriores (`health`, `F1`, `F2`, `F3`, `F4`).

---

## 3. Mapeamento de Critérios do PRD → Itens Verificáveis

Todo critério de aceite da feature (`F8-CA01` a `F8-CA06`) e todo critério cross-feature sob responsabilidade de `F8` (`CF-09`, `CF-10`, `CF-15`) está mapeado a pelo menos um item verificável deste contrato:

| Critério no PRD | Regras | Descrição resumida (conforme `prd/PRD.md`) | Itens verificáveis |
|---|---|---|---|
| **`F8-CA01`** | Contrato fixo | Sem `X-Api-Key` ou com chave inválida nas 3 rotas → `401` com `{"error":"unauthorized"}` (inclusive antes de `422`/`404`/`409`). | `F8-V01`, `F8-V04`, `F8-V10` |
| **`F8-CA02`** | `R02`, `R05` | `GET /api/partner/events` autenticado → `200` com array JSON somente de publicados e não cancelados, campos `id`, `name`, `startsAt`, `priceCents`, `availableSeats` (`R05`). | `F8-V02`, `F8-V05`, `F8-V10` |
| **`F8-CA03`** | `R06`, `R09` | `POST /api/partner/events/{eventId}/purchases` válido → `202` imediato com `ticketId`, `code` único e `"status":"pending"`, sem aguardar gateway e sem vincular conta de participante. | `F8-V03`, `F8-V10` |
| **`F8-CA04`** | `R02`, `R06`, `R07`, `R11` | Ordem exata de erros em `POST .../purchases` após `401`: (1) corpo/e-mail/cartão inválido → `422 invalid_request`; (2) evento inexistente/rascunho/cancelado → `404 event_not_available`; (3) sem vaga → `409 sold_out`. | `F8-V04`, `F8-V10` |
| **`F8-CA05`** | `R07` | Em 2 rodadas independentes (2 eventos novos de lotação 5), 30 requisições simultâneas resultam em exatamente `5` respostas `202` e `25` respostas `409` (`sold_out`). | `F8-V07`, `F8-V10` |
| **`F8-CA06`** | `R08`, `R09`, `R10` | `GET /api/partner/tickets/{ticketId}` → `200` com `{ticketId, code, eventId, status, checkedIn}` para ingressos da API e da vitrine; inexistente → `404 {"error":"ticket_not_found"}`. | `F8-V05`, `F8-V06`, `F8-V09`, `F8-V10` |
| **`CF-09`** | `D8` (`R02`, `R11`) | Evento `draft` fora da listagem e `404` na compra; `published` aparece com `priceCents`; `cancelled` desaparece e volta a responder `404 event_not_available`. | `F8-V02`, `F8-V04`, `F8-V08`, `F8-V10` |
| **`CF-10`** | `D9` (`R05`, `R06`, `R07`, `R08`, `R09`) | Compras da API consomem controle atômico de `F3`, reduzem `availableSeats`, fazem vitrine exibir `Ingressos esgotados` e API responder `409 sold_out`; recusa libera vaga; ingressos da vitrine são consultáveis pela API. | `F8-V03`, `F8-V05`, `F8-V06`, `F8-V07`, `F8-V10` |
| **`CF-15`** | `F8+F3+F5+F6+F7` (`R05`, `R06`, `R09`, `R10`, `R11`, `R12`) | Ingresso comprado exclusivamente pela API conta em lotação (`F3`), painel/receita (`F7`), check-in (`F5`, refletindo `checkedIn: true`) e cancelamento (`F6`, `refunded`/`cancelled`). | `F8-V03`, `F8-V09`, `F8-V10` |

---

## 4. Regras de Emissão do Relatório de Avaliação

- A avaliação deve ser conduzida por um **agente independente** do implementador, em contexto separado.
- Cada execução gera um **novo arquivo** em `features/f8-api-parceiros/relatorios/` contendo:
  - data/hora da avaliação;
  - hash do commit avaliado;
  - ferramenta e modelo utilizados;
  - veredito (`PASS` / `FAIL`) e evidência real (saída de comando / resposta HTTP) para cada item `F8-V01` a `F8-V10`.
- Um relatório commitado é **imutável** (`git log -- <relatorio>` deve exibir exatamente **1 commit**). Em caso de reprovação, corrige-se o código e executa-se uma nova avaliação gerando um novo arquivo de relatório.

# Contrato de Avaliação — F7: Painel

> **Feature:** `F7` — Painel  
> **Wave:** 2 *(entregue em paralelo com `F5`, `F6` e `F8`, a partir da `main` pós-Wave 1)*  
> **Regras do PRD:** `R12` *(com interseção em `R03`, `R04`, `R05`, `R10`, `R11`, `R13`)*  
> **Critérios de aceite cobertos:** `F7-CA01`, `F7-CA02`, `F7-CA03`, `F7-CA04` + cross-feature `CF-07`, `CF-08`, `CF-14`  
> **Público:** Acordo objetivo entre o agente implementador e o agente avaliador independente.

---

## 1. Pré-requisitos de Ambiente

Antes de iniciar a avaliação dos itens deste contrato, o avaliador deve preparar o ambiente limpo a partir da raiz do repositório:

1. **Subir o ambiente com um único comando:**
   ```bash
   ./scripts/down.sh
   ./scripts/up.sh
   ```
   - **Esperado:** exit code `0`, PostgreSQL 16 saudável, `db/schema.sql`, todas as migrações (`001_create_events.sql` a `004_f4_payment_charges.sql`) e `db/seed.sql` aplicados sem erro.
2. **Confirmar healthcheck da aplicação:**
   ```bash
   curl -fsS http://localhost:3000/health
   ```
   - **Esperado:** HTTP `200` com `{"ok":true}`.
3. **Confirmar tabelas e contas da seed no PostgreSQL:**
   ```bash
   docker compose exec -T db psql -U catraca -d catraca -c "SELECT id, email, role FROM accounts ORDER BY id;"
   docker compose exec -T db psql -U catraca -d catraca -c "\dt"
   ```
   - **Esperado:** contas `acc_orga` (`organizer`), `acc_orgb` (`organizer`), `acc_part` (`participant`) e tabelas `accounts`, `events`, `sessions`, `tickets`, `payment_charges`, `partner_keys`.
4. **Definir variáveis auxiliares e autenticar sessões da seed:**
   ```bash
   export BASE="http://localhost:3000"
   export FUTURE_DATE="$(date -u -d '+30 days' '+%Y-%m-%dT21:00:00-03:00')"
   export FUTURE_DATE_2="$(date -u -d '+45 days' '+%Y-%m-%dT20:00:00-03:00')"
   export COOKIE_ORGA="/tmp/f7_orga.cookies"
   export COOKIE_ORGB="/tmp/f7_orgb.cookies"
   export COOKIE_PART="/tmp/f7_part.cookies"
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
   *(Em macOS, substituir `date -u -d '+30 days'` por `date -u -v+30d` e `'+45 days'` por `'-v+45d'`.)*
5. **Nota sobre execução paralela na Wave 2:**
   - Como `F5` (Check-in), `F6` (Cancelamento), `F7` (Painel) e `F8` (API de Parceiros) são implementadas e avaliadas em paralelo sobre a `main` pós-Wave 1, alguns itens abaixo utilizam `psql` sobre a tabela `tickets` de `F3` para reproduzir ingressos do canal `partner_api`, marcação `checked_in = TRUE` e transição `confirmed → refunded` / `pending → cancelled` sem depender de rotas ainda não mergeadas de `F5`/`F6`/`F8`.
   - Todos os comandos abaixo funcionam de forma idempotente tanto na branch isolada da `F7` quanto na `main` após a integração de toda a Wave 2.

---

## 2. Itens Verificáveis do Contrato

Cada item abaixo deve receber veredito **APROVADO** ou **REPROVADO** no relatório de avaliação, acompanhado de evidência concreta (comando executado + saída HTTP/HTML/JSON/SQL).

---

### `F7-V01` — Exibição dos 6 indicadores obrigatórios na página de gestão para evento novo (`F7-CA01`, `CF-07`)

- **Procedimento:**
  1. Como Organizador A, criar e publicar o evento `E_BASE` com lotação `4` e preço `R$ 100,00` (`10000`):
     ```bash
     E_BASE=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Jazz Painel V01\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Bar Central\",\"capacity\":4,\"priceCents\":10000}" \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).event.id);')

     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_BASE/publish" \
       -H "Accept: application/json" >/dev/null
     ```
  2. Consultar a página de gestão em **HTML** e em **JSON**:
     ```bash
     HTML_V01=$(curl -fsS -b "$COOKIE_ORGA" "$BASE/organizer/events/$E_BASE")
     echo "$HTML_V01" | grep -E 'id="event-panel"|Confirmados|Pendentes|Check-ins|Vagas disponíveis|Receita|Estornados|R\$ 0,00'

     curl -fsS -b "$COOKIE_ORGA" -H "Accept: application/json" "$BASE/organizer/events/$E_BASE"
     ```
- **Critério de aprovação:**
  1. A resposta HTML contém `<section id="event-panel" ...>` exibindo claramente todos os **6 rótulos literais**: `Confirmados`, `Pendentes`, `Check-ins`, `Vagas disponíveis`, `Receita` e `Estornados`, com valores iniciais `0`, `0`, `0`, `4`, `R$ 0,00` e `0`.
  2. A resposta JSON (`HTTP 200`) preserva `event` e `manageUrl` (compatibilidade com `F1`) e inclui `panel` com:
     `confirmed: 0`, `pending: 0`, `checkIns: 0`, `availableSeats: 4`, `revenueCents: 0`, `revenueFormatted: "R$ 0,00"` e `refunded: 0`.

---

### `F7-V02` — Transições de compra (pendente, aprovação e recusa) refletidas ao recarregar (`F7-CA02`, `R05`, `R12`)

- **Procedimento:**
  1. Criar e publicar `E_FLOW` com lotação `3` e preço `R$ 80,00` (`8000`):
     ```bash
     E_FLOW=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Show Fluxo V02\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Clube B\",\"capacity\":3,\"priceCents\":8000}" \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).event.id);')

     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_FLOW/publish" \
       -H "Accept: application/json" >/dev/null
     ```
  2. Disparar 3 compras pela vitrine (`F3`) ocupando todas as 3 vagas:
     - Cartão `0003` (lento — permanece `pending` nos primeiros 30s)
     - Cartão `0002` (recusa em 2–5s → `declined`)
     - Cartão `0001` (aprova em 2–5s → `confirmed`)
     ```bash
     curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_FLOW/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000003"}' >/dev/null

     curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_FLOW/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000002"}' >/dev/null

     curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_FLOW/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' >/dev/null

     # Conferência IMEDIATA (< 2s): todas as 3 compras estão pendentes
     echo "=== IMEDIATO (todas pending) ==="
     curl -fsS -b "$COOKIE_ORGA" -H "Accept: application/json" "$BASE/organizer/events/$E_FLOW" \
       | node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(0,"utf8")).panel));'
     ```
  3. Aguardar 7 segundos (tempo suficiente para `0001` aprovar e `0002` recusar, enquanto `0003` ainda está `pending`) e recarregar a página de gestão (JSON e HTML):
     ```bash
     sleep 7
     echo "=== APOS 7s (1 confirmed, 1 pending, 1 declined) ==="
     curl -fsS -b "$COOKIE_ORGA" -H "Accept: application/json" "$BASE/organizer/events/$E_FLOW" \
       | node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(0,"utf8")).panel));'

     curl -fsS -b "$COOKIE_ORGA" "$BASE/organizer/events/$E_FLOW" \
       | grep -E 'data-metric=|R\$ 80,00'
     ```
- **Critério de aprovação:**
  1. Imediatamente após as 3 compras: `confirmed: 0`, `pending: 3`, `checkIns: 0`, `availableSeats: 0`, `revenueCents: 0` (`R$ 0,00`), `refunded: 0` — comprovando que compras `pending` incrementam `Pendentes`, reduzem `Vagas disponíveis` e **não** somam à `Receita`.
  2. Ao recarregar após 7 segundos: `confirmed: 1`, `pending: 1`, `checkIns: 0`, `availableSeats: 1`, `revenueCents: 8000` (`R$ 80,00`), `refunded: 0` — comprovando que aprovação move de `Pendentes` para `Confirmados` somando à `Receita`, e que recusa (`declined`) reduz `Pendentes`, libera `Vagas disponíveis` (+1) e **não** entra em `Receita` nem em `Estornados`.

---

### `F7-V03` — Consolidação de canais (vitrine + API), receita com preço vigente de cada compra e alteração de lotação (`F7-CA01`, `F7-CA03`, `CF-07`, `CF-08`, `R03`, `R12`)

- **Procedimento:**
  1. Criar e publicar `E_PRICE` com lotação `2` e preço inicial `R$ 100,00` (`10000`), espelhando o passo 9 do Fluxo do Avaliador:
     ```bash
     E_PRICE=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Workshop Preco V03\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Sala 1\",\"capacity\":2,\"priceCents\":10000}" \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).event.id);')

     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_PRICE/publish" \
       -H "Accept: application/json" >/dev/null
     ```
  2. Realizar **Compra #1** pela **vitrine** (`channel = 'web'`, cartão `0001`, preço vigente `R$ 100,00`) e guardar `T_WEB_1`:
     ```bash
     T_WEB_1=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_PRICE/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')
     sleep 6
     ```
  3. Registrar **Compra #2** pelo canal **API de parceiros** (`channel = 'partner_api'`, `participant_id = NULL`, preço vigente `R$ 100,00`, `confirmed`) respeitando integralmente o schema da `F3` *(ou via `POST /api/partner/events/$E_PRICE/purchases` quando `F8` já estiver integrada)*:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c "
       BEGIN;
       INSERT INTO tickets (id, event_id, participant_id, buyer_email, code, status, price_cents, checked_in, channel, resolved_at)
       VALUES ('tkt_f7_api_01', '$E_PRICE', NULL, 'parceiro1@example.com', 'F7API001', 'confirmed', 10000, FALSE, 'partner_api', NOW());
       UPDATE events SET occupied_seats = occupied_seats + 1, updated_at = NOW() WHERE id = '$E_PRICE';
       COMMIT;
     "
     ```
  4. Como Organizador A, alterar o preço de `E_PRICE` para **`R$ 150,00` (`15000`)** e aumentar a lotação para **`3`** (`CF-07`), e conferir o painel intermediário (antes da 3ª compra):
     ```bash
     curl -fsS -b "$COOKIE_ORGA" -X PATCH "$BASE/organizer/events/$E_PRICE" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Workshop Preco V03\",\"startsAt\":\"$FUTURE_DATE_2\",\"location\":\"Sala 1\",\"capacity\":3,\"priceCents\":15000}" >/dev/null

     echo "=== APOS ALTERAR PRECO PARA R$ 150,00 E LOTACAO PARA 3 ==="
     curl -fsS -b "$COOKIE_ORGA" -H "Accept: application/json" "$BASE/organizer/events/$E_PRICE" \
       | node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(0,"utf8")).panel));'
     ```
  5. Realizar **Compra #3** ao novo preço vigente de **`R$ 150,00`** (`15000`) com cartão `0001`, aguardar confirmação e conferir HTML, JSON e banco:
     ```bash
     T_WEB_2=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_PRICE/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')
     sleep 6

     echo "=== APOS 3ª COMPRA A R$ 150,00 (2x100 + 1x150 = R$ 350,00) ==="
     curl -fsS -b "$COOKIE_ORGA" -H "Accept: application/json" "$BASE/organizer/events/$E_PRICE" \
       | node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(0,"utf8")).panel));'

     curl -fsS -b "$COOKIE_ORGA" "$BASE/organizer/events/$E_PRICE" \
       | grep -E 'data-metric=|R\$ 350,00'

     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT id, channel, status, price_cents, checked_in FROM tickets WHERE event_id = '$E_PRICE' ORDER BY created_at ASC;"
     ```
- **Critério de aprovação:**
  1. Imediatamente após editar preço para R$ 150,00 e lotação para 3 (`CF-07`): `confirmed: 2`, `pending: 0`, `availableSeats: 1` (refletindo a nova lotação de `F1`), `revenueCents: 20000` (`R$ 200,00` — os 2 ingressos anteriores **não** foram recalculados para R$ 150,00!).
  2. Após a 3ª compra confirmada a R$ 150,00 (`F7-CA01`, `F7-CA03`, `CF-08`):
     - `Confirmados: 3` (somando vitrine + `partner_api`)
     - `Pendentes: 0`
     - `Check-ins: 0`
     - `Vagas disponíveis: 0`
     - **`Receita: R$ 350,00`** (`revenueCents: 35000`, igual a `10000 + 10000 + 15000`, e **não** `45000` nem `30000`)
     - `Estornados: 0`.
  3. Tanto o HTML de `#event-panel` quanto o JSON refletem exatamente esses 6 valores.

---

### `F7-V04` — Check-in incrementa `Check-ins` sem reduzir `Confirmados` nem alterar `Receita` (`F7-CA02`, `CF-08`, `R10`, `R12`)

- **Procedimento:**
  1. Usando o evento `$E_PRICE` e o ingresso confirmado `$T_WEB_1` de `F7-V03`, registrar o check-in (mesma mutação de `markTicketCheckedIn` em `F3`, preservando `status = 'confirmed'`):
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "UPDATE tickets SET checked_in = TRUE, updated_at = NOW() WHERE id = '$T_WEB_1' AND event_id = '$E_PRICE' AND status = 'confirmed';"
     ```
  2. Recarregar a página de gestão em JSON e HTML:
     ```bash
     curl -fsS -b "$COOKIE_ORGA" -H "Accept: application/json" "$BASE/organizer/events/$E_PRICE" \
       | node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(0,"utf8")).panel));'

     curl -fsS -b "$COOKIE_ORGA" "$BASE/organizer/events/$E_PRICE" \
       | grep -E 'data-metric="confirmed"|data-metric="checkins"|data-metric="revenue"'
     ```
- **Critério de aprovação:**
  1. `checkIns` passa de `0` para **`1`**.
  2. `confirmed` permanece **`3`** (ingressos que já passaram pelo check-in continuam contados em `Confirmados`).
  3. `pending: 0`, `availableSeats: 0`, `revenueCents: 35000` (`R$ 350,00`) e `refunded: 0` permanecem inalterados no HTML e no JSON.

---

### `F7-V05` — Evento cancelado: estorno NÃO soma na receita, `Vagas disponíveis: 0`, `Check-ins: 0` e `Estornados: 1` (`F7-CA04`, `CF-07`, `CF-14`, `R05`, `R11`, `R12`)

- **Procedimento:**
  1. Criar e publicar `E_CANCEL` com lotação `5` e preço `R$ 50,00` (`5000`), espelhando os passos 12–14 do Fluxo do Avaliador:
     ```bash
     E_CANCEL=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Show Cancelado V05\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Porao\",\"capacity\":5,\"priceCents\":5000}" \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).event.id);')

     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_CANCEL/publish" \
       -H "Accept: application/json" >/dev/null
     ```
  2. Criar 3 ingressos:
     - `T_C_CONF`: cartão `0001` (aprova em 2–5s → `confirmed`)
     - `T_C_PEND`: cartão `0003` (permanece `pending` por 30–40s)
     - `T_C_DECL`: cartão `0002` (recusa em 2–5s → `declined`)
     ```bash
     T_C_CONF=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_CANCEL/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')

     T_C_PEND=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_CANCEL/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000003"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')

     T_C_DECL=$(curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_CANCEL/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000002"}' \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).ticketId);')

     sleep 7

     # Simula que o ingresso confirmado já tinha feito check-in antes do cancelamento
     docker compose exec -T db psql -U catraca -d catraca -c \
       "UPDATE tickets SET checked_in = TRUE, updated_at = NOW() WHERE id = '$T_C_CONF' AND status = 'confirmed';"

     echo "=== ANTES DO CANCELAMENTO ==="
     curl -fsS -b "$COOKIE_ORGA" -H "Accept: application/json" "$BASE/organizer/events/$E_CANCEL" \
       | node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(0,"utf8")).panel));'
     ```
  3. Cancelar `E_CANCEL` via `POST /organizer/events/$E_CANCEL/cancel` e garantir a transição canônica de `F3`/`F6` (`confirmed → refunded`, `pending → cancelled`, `occupied_seats = 0`, idempotente caso `F6` já esteja integrada):
     ```bash
     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_CANCEL/cancel" \
       -H "Accept: application/json" >/dev/null

     docker compose exec -T db psql -U catraca -d catraca -c "
       BEGIN;
       UPDATE tickets SET status = 'refunded', updated_at = NOW() WHERE event_id = '$E_CANCEL' AND status = 'confirmed';
       UPDATE tickets SET status = 'cancelled', updated_at = NOW() WHERE event_id = '$E_CANCEL' AND status = 'pending';
       UPDATE events SET occupied_seats = 0, updated_at = NOW() WHERE id = '$E_CANCEL';
       COMMIT;
     "

     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT id, status, price_cents, checked_in FROM tickets WHERE event_id = '$E_CANCEL' ORDER BY created_at ASC;"
     ```
  4. Recarregar a página de gestão em JSON e HTML:
     ```bash
     echo "=== APOS CANCELAMENTO ==="
     curl -fsS -b "$COOKIE_ORGA" -H "Accept: application/json" "$BASE/organizer/events/$E_CANCEL" \
       | node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(0,"utf8")).panel));'

     curl -fsS -b "$COOKIE_ORGA" "$BASE/organizer/events/$E_CANCEL" \
       | grep -E 'data-metric=|R\$ 0,00'
     ```
- **Critério de aprovação:**
  1. Antes do cancelamento: `confirmed: 1`, `pending: 1`, `checkIns: 1`, `availableSeats: 3`, `revenueCents: 5000` (`R$ 50,00`), `refunded: 0`.
  2. No banco após cancelamento: `T_C_CONF` está `refunded`, `T_C_PEND` está `cancelled` e `T_C_DECL` permanece `declined`.
  3. Após cancelamento, o painel (HTML e JSON) exibe **exatamente**:
     - **`Confirmados: 0`**
     - **`Pendentes: 0`**
     - **`Check-ins: 0`** *(mesmo com `checked_in = TRUE` no ingresso agora estornado)*
     - **`Vagas disponíveis: 0`** *(mesmo com `capacity = 5` — `R05`, `CF-07`)*
     - **`Receita: R$ 0,00`** (`revenueCents: 0` — provando que `refunded`, `cancelled` e `declined` **NUNCA** entram na receita!)
     - **`Estornados: 1`** *(somente `refunded`; `cancelled` e `declined` não somam em Estornados)*.

---

### `F7-V06` — Prova combinada em evento ativo: receita usa o preço vigente em cada compra e NÃO soma estorno, pendente, recusado ou cancelado (`F7-CA03`, `F7-CA04`, `R03`, `R12`)

- **Procedimento:**
  1. Criar e publicar `E_MIX` com lotação `5` e preço inicial `R$ 100,00` (`10000`):
     ```bash
     E_MIX=$(curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Evento Prova Receita V06\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Auditorio\",\"capacity\":5,\"priceCents\":10000}" \
       | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).event.id);')

     curl -fsS -b "$COOKIE_ORGA" -X POST "$BASE/organizer/events/$E_MIX/publish" \
       -H "Accept: application/json" >/dev/null
     ```
  2. Realizar 1 compra confirmada a `R$ 100,00`, alterar o preço do evento para `R$ 150,00` (`15000`), e criar 1 compra confirmada (`0001`), 1 pendente (`0003`) e 1 recusada (`0002`) ao novo preço de `R$ 150,00`:
     ```bash
     curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_MIX/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' >/dev/null

     curl -fsS -b "$COOKIE_ORGA" -X PATCH "$BASE/organizer/events/$E_MIX" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Evento Prova Receita V06\",\"startsAt\":\"$FUTURE_DATE_2\",\"location\":\"Auditorio\",\"capacity\":5,\"priceCents\":15000}" >/dev/null

     curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_MIX/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000001"}' >/dev/null

     curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_MIX/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000003"}' >/dev/null

     curl -fsS -b "$COOKIE_PART" -X POST "$BASE/events/$E_MIX/purchase" \
       -H "Content-Type: application/json" -H "Accept: application/json" \
       -d '{"cardNumber":"4000000000000002"}' >/dev/null

     sleep 7
     ```
  3. Inserir via `psql` no mesmo evento ativo `$E_MIX` um ingresso **`refunded`** de `R$ 200,00` (`20000`) e um ingresso **`cancelled`** de `R$ 150,00` (`15000`) para provar diretamente que nenhum status não confirmado contamina a receita mesmo quando coexiste com ingressos confirmados:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c "
       INSERT INTO tickets (id, event_id, participant_id, buyer_email, code, status, price_cents, checked_in, channel)
       VALUES
         ('tkt_f7_ref_01', '$E_MIX', NULL, 'estorno@example.com', 'F7REF001', 'refunded', 20000, FALSE, 'partner_api'),
         ('tkt_f7_can_01', '$E_MIX', NULL, 'cancel@example.com',  'F7CAN001', 'cancelled', 15000, FALSE, 'partner_api');
     "

     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT status, price_cents, channel FROM tickets WHERE event_id = '$E_MIX' ORDER BY created_at ASC;"

     curl -fsS -b "$COOKIE_ORGA" -H "Accept: application/json" "$BASE/organizer/events/$E_MIX" \
       | node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(0,"utf8")).panel));'

     curl -fsS -b "$COOKIE_ORGA" "$BASE/organizer/events/$E_MIX" \
       | grep -E 'data-metric=|R\$ 250,00'
     ```
- **Critério de aprovação:**
  1. Os 6 registros no banco têm status distintos (`confirmed` 10000, `confirmed` 15000, `pending` 15000, `declined` 15000, `refunded` 20000, `cancelled` 15000).
  2. O painel (JSON e HTML) exibe **exatamente**:
     - `Confirmados: 2`
     - `Pendentes: 1`
     - `Check-ins: 0`
     - `Vagas disponíveis: 2` (`5 - (2 + 1)`)
     - **`Receita: R$ 250,00`** (`revenueCents: 25000` = `10000 + 15000` — prova simultânea de que usa o snapshot vigente de cada compra confirmada e **NÃO** soma `refunded` de R$ 200,00, `pending`, `declined` nem `cancelled`)
     - **`Estornados: 1`**.

---

### `F7-V07` — Isolamento de acesso ao painel na área de organizador (`R13`, `CF-11`)

- **Procedimento:**
  Usando `$E_PRICE` (pertencente ao Organizador A, com receita `R$ 350,00`), tentar acessar `GET /organizer/events/$E_PRICE` como Organizador B, Participante e Visitante:
  ```bash
  echo "--- Organizador B (HTML e JSON) ---"
  RES_ORGB=$(curl -sS -w "\n%{http_code}" -b "$COOKIE_ORGB" "$BASE/organizer/events/$E_PRICE")
  echo "$RES_ORGB" | tail -n 1
  echo "$RES_ORGB" | grep -F "350,00" && echo "FALHA: vazou receita para Org B!" || echo "OK: sem vazamento para Org B"
  curl -sS -o /dev/null -w "orgb-json:%{http_code}\n" -b "$COOKIE_ORGB" -H "Accept: application/json" "$BASE/organizer/events/$E_PRICE"

  echo "--- Participante (HTML e JSON) ---"
  RES_PART=$(curl -sS -w "\n%{http_code}" -b "$COOKIE_PART" "$BASE/organizer/events/$E_PRICE")
  echo "$RES_PART" | tail -n 1
  echo "$RES_PART" | grep -F "350,00" && echo "FALHA: vazou receita para Participante!" || echo "OK: sem vazamento para Participante"
  curl -sS -o /dev/null -w "part-json:%{http_code}\n" -b "$COOKIE_PART" -H "Accept: application/json" "$BASE/organizer/events/$E_PRICE"

  echo "--- Visitante (HTML e JSON) ---"
  curl -sS -o /dev/null -w "visitor-html:%{http_code} loc:%{redirect_url}\n" "$BASE/organizer/events/$E_PRICE"
  curl -sS -o /dev/null -w "visitor-json:%{http_code}\n" -H "Accept: application/json" "$BASE/organizer/events/$E_PRICE"
  ```
- **Critério de aprovação:**
  1. Organizador B recebe HTTP **`403`** (HTML e JSON) sem nenhuma exposição do nome do evento ou dos números do painel (`350,00`, `event-panel`).
  2. Participante recebe HTTP **`403`** (HTML e JSON) sem nenhuma exposição de dados do evento ou do painel.
  3. Visitante recebe redirect HTTP **`302`** para `/login` em HTML e HTTP **`401`** em JSON, sem nenhuma exposição de dados do painel.

---

### `F7-V08` — Consistência SQL direta × resposta da página de gestão (`R05`, `R12`)

- **Procedimento:**
  Comparar a agregação direta no PostgreSQL com o retorno HTTP de `GET /organizer/events/$E_PRICE` e `GET /organizer/events/$E_CANCEL`:
  ```bash
  docker compose exec -T db psql -U catraca -d catraca -c "
    SELECT e.id,
           e.status,
           e.capacity,
           COUNT(t.id) FILTER (WHERE t.status = 'confirmed') AS confirmed,
           COUNT(t.id) FILTER (WHERE t.status = 'pending') AS pending,
           COUNT(t.id) FILTER (WHERE t.status = 'confirmed' AND t.checked_in = TRUE) AS check_ins,
           CASE WHEN e.status = 'cancelled' THEN 0
                ELSE GREATEST(0, e.capacity - COUNT(t.id) FILTER (WHERE t.status IN ('pending', 'confirmed')))
           END AS available_seats,
           COALESCE(SUM(t.price_cents) FILTER (WHERE t.status = 'confirmed'), 0) AS revenue_cents,
           COUNT(t.id) FILTER (WHERE t.status = 'refunded') AS refunded
      FROM events e
      LEFT JOIN tickets t ON t.event_id = e.id
     WHERE e.id IN ('$E_PRICE', '$E_CANCEL', '$E_MIX')
     GROUP BY e.id, e.status, e.capacity
     ORDER BY e.id;
  "
  ```
- **Critério de aprovação:**
  1. Para os três eventos (`$E_PRICE`, `$E_CANCEL`, `$E_MIX`), todos os 6 indicadores retornados pelo painel em `GET /organizer/events/:id` (HTML e JSON) batem **100%** com as colunas calculadas diretamente no PostgreSQL.

---

### `F7-V09` — Gates automatizados do projeto (typecheck, lint e testes sem regressões)

- **Procedimento:**
  ```bash
  ./scripts/gates.sh
  ```
- **Critério de aprovação:**
  1. Exit code `0`, passando integralmente `npm run typecheck`, `npm run lint` e `npm test` (`vitest run`).
  2. Todas as suítes das Waves 0 e 1 (`health`, `events`, `f2-auth`, `gateway`, `tickets`) e as suítes da `F7` (`tests/panel.unit.test.ts` e `tests/panel.integration.test.ts`) executam e passam sem falhas nem regressões.

---

## 3. Mapeamento PRD → Itens do Contrato

### 3.1 Critérios de Aceite da Feature `F7` (`F7-CA01` a `F7-CA04`)

Todos os critérios **exatos** da seção **"F7 — Painel"** de [prd/PRD.md](file:///home/hermes/catraca/prd/PRD.md) estão mapeados abaixo:

| Critério do PRD | Regra(s) | Descrição (exata do PRD) | Itens verificáveis no contrato |
|---|---|---|---|
| **`F7-CA01`** | `R12` | A página de gestão de cada evento exibe claramente todos os 6 indicadores: **Confirmados**, **Pendentes**, **Check-ins**, **Vagas disponíveis**, **Receita** e **Estornados**, contabilizando compras tanto da vitrine quanto da API de parceiros. | `F7-V01`, `F7-V03`, `F7-V08`, `F7-V09` |
| **`F7-CA02`** | `R05`, `R12` | Os indicadores refletem com exatidão cada mudança de estado dos ingressos ao recarregar a página: compra nova incrementa `Pendentes` e reduz `Vagas disponíveis`; aprovação move de `Pendentes` para `Confirmados` e soma à `Receita`; recusa reduz `Pendentes` e libera `Vagas disponíveis`; check-in incrementa `Check-ins` sem reduzir `Confirmados`. | `F7-V02`, `F7-V04`, `F7-V09` |
| **`F7-CA03`** | `R03`, `R12` | Quando um evento tem compras confirmadas feitas antes e depois de uma mudança de preço (ex.: 2 compras confirmadas a R$ 100,00 + 1 compra confirmada a R$ 150,00), a **Receita** exibe exatamente a soma dos preços vigentes no momento de cada compra (`R$ 350,00`). | `F7-V03`, `F7-V06`, `F7-V08`, `F7-V09` |
| **`F7-CA04`** | `R05`, `R11`, `R12` | Ingressos `pending`, `declined`, `cancelled` e `refunded` nunca são somados na **Receita**. Em evento cancelado que tinha 1 ingresso confirmado e 1 pendente, após a transição de cancelamento o painel exibe: `Confirmados: 0`, `Pendentes: 0`, `Check-ins: 0`, `Vagas disponíveis: 0`, `Receita: R$ 0,00` e `Estornados: 1`. | `F7-V02`, `F7-V05`, `F7-V06`, `F7-V08`, `F7-V09` |

### 3.2 Critérios Cross-Feature sob Responsabilidade da `F7` (`prd/PRD.md` §6)

| Critério Cross-Feature | Dependência / Fronteira | Regra(s) | Descrição (PRD) | Itens verificáveis no contrato |
|---|---|---|---|---|
| **`CF-07`** | `D6: F1 → F7` | `R04`, `R05`, `R12` | O painel de `F7` aparece na página de gestão de `F1`, reflete alterações de lotação feitas em `F1` no cálculo de `Vagas disponíveis` e exibe `Vagas disponíveis: 0` quando o estado do evento em `F1` passa para `cancelled`. | `F7-V01`, `F7-V03`, `F7-V05`, `F7-V09` |
| **`CF-08`** | `D7: F3 → F7` | `R03`, `R05`, `R10`, `R12` | O painel de `F7` consolida corretamente os ingressos de `F3` de ambos os canais (vitrine e API): após compras confirmadas antes e depois de uma mudança de preço (ex.: 2× R$ 100,00 + 1× R$ 150,00), exibe `Confirmados: 3`, `Pendentes: 0`, `Vagas disponíveis: 0`, `Receita: R$ 350,00`, `Estornados: 0`; após check-in de 1 ingresso, atualiza `Check-ins: 1` mantendo `Confirmados: 3`. | `F7-V03`, `F7-V04`, `F7-V08`, `F7-V09` |
| **`CF-14`** | `F6 + F7 + F3` | `R05`, `R11`, `R12` | Após o cancelamento de um evento em `F6` que tinha 1 ingresso `confirmed` e 1 ingresso `pending`, em até 10 segundos o painel de `F7` exibe `Confirmados: 0`, `Pendentes: 0`, `Check-ins: 0`, `Vagas disponíveis: 0`, `Receita: R$ 0,00` e `Estornados: 1`, comprovando que estorno nunca é somado como receita. | `F7-V05`, `F7-V06`, `F7-V08`, `F7-V09` |

*(Complementar: `F7-V07` também reforça a não exposição do painel na fronteira `CF-11` / `R13`.)*

---

## 4. Diretrizes para o Relatório de Avaliação

- A avaliação deve ser executada por um **agente independente** em contexto separado de quem escreveu a spec ou o código da `F7`.
- Cada rodada gera um **novo arquivo imutável** em `features/f7-painel/relatorios/` (ex.: `features/f7-painel/relatorios/avaliacao-01.md`), commitado exatamente uma vez (`git log -- <arquivo>` com 1 commit).
- O relatório deve registrar: data, hash do commit avaliado, ferramenta e modelo utilizados, e veredito (`APROVADO` ou `REPROVADO`) com evidência concreta (comandos e saídas HTTP/HTML/JSON/SQL) para **todos os itens `F7-V01` a `F7-V09`** e todos os critérios `F7-CA01`–`F7-CA04` e `CF-07`, `CF-08`, `CF-14`.
- A feature `F7` só é considerada concluída quando o relatório mais recente aprovar **100% dos itens** (`F7-V01` a `F7-V09`).

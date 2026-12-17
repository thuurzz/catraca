# Contrato de Avaliação — F1: Eventos

> **Feature:** `F1` — Eventos  
> **Wave:** 0  
> **Regras do PRD:** `R01`, `R02`, `R03`, `R04` *(e parcela de propriedade de `R13` / `CF-11`)*  
> **Critérios de aceite cobertos:** `F1-CA01`, `F1-CA02`, `F1-CA03`, `F1-CA04`, `F1-CA05`, `F1-CA06`, `F1-CA07` *(+ parcela `F1` de `CF-11`)*  
> **Público:** Acordo objetivo entre o agente implementador e o agente avaliador independente.

---

## 1. Pré-requisitos de Ambiente

Antes de iniciar a avaliação dos itens deste contrato, o avaliador deve preparar o ambiente limpo a partir da raiz do repositório:

1. **Subir o ambiente com um único comando:**
   ```bash
   ./scripts/down.sh
   ./scripts/up.sh
   ```
   - **Esperado:** exit code `0`, PostgreSQL saudável, `db/schema.sql`, `db/migrations/001_create_events.sql` e `db/seed.sql` aplicados sem erro.
2. **Confirmar healthcheck da aplicação:**
   ```bash
   curl -fsS http://localhost:3000/health
   ```
   - **Esperado:** HTTP `200` com `{"ok":true}`.
3. **Confirmar contas da seed no banco:**
   ```bash
   docker compose exec -T db psql -U catraca -d catraca -c "SELECT id, email, role FROM accounts ORDER BY id;"
   ```
   - **Esperado:** presença de `acc_orga` (`organizer`), `acc_orgb` (`organizer`) e `acc_part` (`participant`).
4. **Definir variáveis auxiliares da sessão de avaliação:**
   ```bash
   export BASE="http://localhost:3000"
   export FUTURE_DATE="$(date -u -d '+30 days' '+%Y-%m-%dT21:00:00-03:00')"
   export FUTURE_DATE_2="$(date -u -d '+45 days' '+%Y-%m-%dT20:00:00-03:00')"
   export PAST_DATE="$(date -u -d '-1 day' '+%Y-%m-%dT21:00:00-03:00')"
   ```
   *(Em macOS, substituir `date -u -d '+30 days'` por `date -u -v+30d`, etc.)*
5. **Autenticação do organizador na avaliação:**
   - **Na Wave 0 (antes da integração de `F2`):** passar o cabeçalho `-H "X-Organizer-Id: acc_orga"` (Organizador A) ou `-H "X-Organizer-Id: acc_orgb"` (Organizador B), conforme definido em `features/f1-eventos/spec.md` §5.2.
   - **Após a integração de `F2` na `main`:** autenticar via login de `F2` (`orga@catraca.test` / `senha-orga` e `orgb@catraca.test` / `senha-orgb`) usando cookie jar (`-c /tmp/orga.cookies -b /tmp/orga.cookies`).

---

## 2. Itens Verificáveis do Contrato

Cada item abaixo deve receber veredito **PASS** ou **FAIL** no relatório de avaliação com evidência concreta (comando executado + saída HTTP/SQL/HTML).

### `F1-V01` — Migração idempotente e integridade da tabela `events` no PostgreSQL

- **Procedimento:**
  ```bash
  ./scripts/up.sh
  docker compose exec -T db psql -U catraca -d catraca -c "\d events"
  ```
- **Critério de aprovação:**
  1. Re-executar `./scripts/up.sh` termina com exit code `0` sem erro de tabela/índice já existente.
  2. `\d events` confirma as colunas `id`, `organizer_id`, `name`, `starts_at`, `location`, `capacity`, `price_cents`, `status`, `occupied_seats`, `created_at`, `updated_at`, chave estrangeira para `accounts(id)` e constraints `CHECK` para `capacity >= 1`, `price_cents > 0`, `status IN ('draft','published','cancelled')`, `occupied_seats >= 0` e `capacity >= occupied_seats`.

---

### `F1-V02` — Criação de evento válido preservando todos os campos (`F1-CA01`)

- **Procedimento:**
  ```bash
  CREATE_RES=$(curl -sS -w "\n%{http_code}" -X POST "$BASE/organizer/events" \
    -H "X-Organizer-Id: acc_orga" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json" \
    -d "{
      \"name\": \"Jazz no Porão\",
      \"startsAt\": \"$FUTURE_DATE\",
      \"location\": \"Rua Augusta, 120\",
      \"capacity\": 5,
      \"priceCents\": 10000
    }")
  echo "$CREATE_RES"
  ```
  Guardar o `id` retornado em `EVENT_ID` e conferir no banco:
  ```bash
  docker compose exec -T db psql -U catraca -d catraca -c \
    "SELECT id, organizer_id, name, location, capacity, price_cents, status, occupied_seats FROM events WHERE id = '$EVENT_ID';"
  ```
- **Critério de aprovação:**
  1. Resposta HTTP `201` com `event.id` (string não vazia), `event.name = "Jazz no Porão"`, `event.location = "Rua Augusta, 120"`, `event.capacity = 5`, `event.priceCents = 10000`, `event.status = "draft"`, `event.occupiedSeats = 0` e `manageUrl = "/organizer/events/<id>"`.
  2. A linha no PostgreSQL preserva exatamente todos os valores enviados (incluindo `organizer_id = 'acc_orga'` e `starts_at` correspondente a `$FUTURE_DATE`).

---

### `F1-V03` — Rejeição de campos inválidos na criação (`F1-CA02`)

- **Procedimento:** registrar `BEFORE_COUNT` (`SELECT count(*) FROM events;`) e disparar as tentativas inválidas abaixo com `-H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json"`:
  1. **Data no passado (ontem):**
     ```bash
     curl -sS -w "\n%{http_code}" -X POST "$BASE/organizer/events" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Passado\",\"startsAt\":\"$PAST_DATE\",\"location\":\"Bar\",\"capacity\":10,\"priceCents\":5000}"
     ```
  2. **Lotação menor que 1 (`0`) e lotação não inteira (`2.5`):**
     ```bash
     curl -sS -w "\n%{http_code}" -X POST "$BASE/organizer/events" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Zero\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Bar\",\"capacity\":0,\"priceCents\":5000}"

     curl -sS -w "\n%{http_code}" -X POST "$BASE/organizer/events" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Decimal\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Bar\",\"capacity\":2.5,\"priceCents\":5000}"
     ```
  3. **Preço `0` e preço negativo (`-100`):**
     ```bash
     curl -sS -w "\n%{http_code}" -X POST "$BASE/organizer/events" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Gratis\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Bar\",\"capacity\":10,\"priceCents\":0}"

     curl -sS -w "\n%{http_code}" -X POST "$BASE/organizer/events" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Negativo\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Bar\",\"capacity\":10,\"priceCents\":-100}"
     ```
  4. **Campos obrigatórios vazios (`name: "   "` ou `location: ""`):**
     ```bash
     curl -sS -w "\n%{http_code}" -X POST "$BASE/organizer/events" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"   \",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Bar\",\"capacity\":10,\"priceCents\":5000}"

     curl -sS -w "\n%{http_code}" -X POST "$BASE/organizer/events" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Sem local\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"\",\"capacity\":10,\"priceCents\":5000}"
     ```
  5. Conferir `SELECT count(*) FROM events;` após todas as tentativas.
- **Critério de aprovação:**
  1. Todas as 7 requisições respondem HTTP `422` com corpo JSON contendo `error: "validation_error"` e array não vazio `messages` explicando o motivo.
  2. A contagem de linhas na tabela `events` permanece idêntica a `BEFORE_COUNT` (nenhum evento criado).

---

### `F1-V04` — Rejeição de campos inválidos na edição (`F1-CA02`)

- **Procedimento:** usando o `$EVENT_ID` criado em `F1-V02`, tentar editar com:
  1. Data de início no passado (`$PAST_DATE`):
     ```bash
     curl -sS -w "\n%{http_code}" -X PATCH "$BASE/organizer/events/$EVENT_ID" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Jazz Editado\",\"startsAt\":\"$PAST_DATE\",\"location\":\"Rua Augusta, 120\",\"capacity\":5,\"priceCents\":10000}"
     ```
  2. Lotação inválida (`0` e `3.5`), preço `0` e nome vazio (`""`):
     ```bash
     curl -sS -w "\n%{http_code}" -X PATCH "$BASE/organizer/events/$EVENT_ID" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Jazz Editado\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Rua Augusta, 120\",\"capacity\":0,\"priceCents\":10000}"

     curl -sS -w "\n%{http_code}" -X PATCH "$BASE/organizer/events/$EVENT_ID" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Jazz Editado\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Rua Augusta, 120\",\"capacity\":5,\"priceCents\":0}"

     curl -sS -w "\n%{http_code}" -X PATCH "$BASE/organizer/events/$EVENT_ID" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Rua Augusta, 120\",\"capacity\":5,\"priceCents\":10000}"
     ```
  3. Consultar o evento no banco:
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT name, capacity, price_cents, starts_at FROM events WHERE id = '$EVENT_ID';"
     ```
- **Critério de aprovação:**
  1. Todas as 4 tentativas retornam HTTP `422` com mensagem de validação.
  2. O evento `$EVENT_ID` no PostgreSQL continua com os valores originais (`name = 'Jazz no Porão'`, `capacity = 5`, `price_cents = 10000`).

---

### `F1-V05` — Evento nasce em rascunho (`draft`), fora da vitrine pública e indisponível para venda (`F1-CA03`)

- **Procedimento:**
  1. Criar um evento tentando enviar `"status": "published"` explicitamente no payload e verificar que nasce `draft`:
     ```bash
     curl -sS -w "\n%{http_code}" -X POST "$BASE/organizer/events" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Rascunho Forcado\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Local X\",\"capacity\":10,\"priceCents\":4000,\"status\":\"published\"}"
     ```
  2. Consultar a vitrine pública como visitante (sem autenticação), em HTML e em JSON:
     ```bash
     curl -sS "$BASE/"
     curl -sS -H "Accept: application/json" "$BASE/"
     ```
- **Critério de aprovação:**
  1. Tanto o evento `$EVENT_ID` (`Jazz no Porão`) quanto `Rascunho Forcado` têm `status = "draft"` na resposta e no PostgreSQL.
  2. Nem `Jazz no Porão` nem `Rascunho Forcado` aparecem no HTML nem no array JSON `events` de `GET /`.

---

### `F1-V06` — Publicação do evento e aparição imediata na vitrine pública (`F1-CA04`)

- **Procedimento:**
  1. Publicar `$EVENT_ID`:
     ```bash
     curl -sS -w "\n%{http_code}" -X POST "$BASE/organizer/events/$EVENT_ID/publish" \
       -H "X-Organizer-Id: acc_orga" -H "Accept: application/json"
     ```
  2. Consultar a vitrine pública imediatamente (HTML e JSON, sem autenticação):
     ```bash
     curl -sS "$BASE/"
     curl -sS -H "Accept: application/json" "$BASE/"
     ```
- **Critério de aprovação:**
  1. `POST /organizer/events/$EVENT_ID/publish` retorna HTTP `200` com `event.status = "published"`.
  2. `GET /` (HTML) exibe `Jazz no Porão`, `Rua Augusta, 120`, `R$ 100,00` e `5` vagas disponíveis; `GET /` (JSON) contém o item de `$EVENT_ID` com `status = "published"`, `priceCents = 10000` e `availableSeats = 5` (e continua **não** listando `Rascunho Forcado`).

---

### `F1-V07` — Edição de lotação respeitando vagas ocupadas (`F1-CA05`)

- **Procedimento:**
  1. Simular 3 vagas ocupadas em `$EVENT_ID` (atualmente com `capacity = 5`) diretamente no banco (substituindo a reserva que será feita por `F3` na Wave 1):
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "UPDATE events SET occupied_seats = 3 WHERE id = '$EVENT_ID';"
     ```
  2. Tentar reduzir a lotação para `2` (`< 3`):
     ```bash
     curl -sS -w "\n%{http_code}" -X PATCH "$BASE/organizer/events/$EVENT_ID" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Jazz no Porão\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Rua Augusta, 120\",\"capacity\":2,\"priceCents\":10000}"
     ```
  3. Manter a lotação igual às vagas ocupadas (`3`):
     ```bash
     curl -sS -w "\n%{http_code}" -X PATCH "$BASE/organizer/events/$EVENT_ID" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Jazz no Porão\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Rua Augusta, 120\",\"capacity\":3,\"priceCents\":10000}"
     ```
  4. Aumentar a lotação para `8`:
     ```bash
     curl -sS -w "\n%{http_code}" -X PATCH "$BASE/organizer/events/$EVENT_ID" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Jazz no Porão\",\"startsAt\":\"$FUTURE_DATE\",\"location\":\"Rua Augusta, 120\",\"capacity\":8,\"priceCents\":10000}"
     ```
  5. Conferir no banco e na vitrine (`GET /` JSON):
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT capacity, occupied_seats FROM events WHERE id = '$EVENT_ID';"
     curl -sS -H "Accept: application/json" "$BASE/"
     ```
- **Critério de aprovação:**
  1. Passo 2 (`capacity: 2 < 3`) retorna HTTP `422` com `error: "capacity_below_occupied"` (ou mensagem clara de lotação abaixo das vagas ocupadas) e **não** altera `capacity` no banco.
  2. Passo 3 (`capacity: 3 == 3`) retorna HTTP `200` e salva `capacity = 3`.
  3. Passo 4 (`capacity: 8 > 3`) retorna HTTP `200`, salva `capacity = 8` no banco e `GET /` passa a exibir `availableSeats = 5` (`8 - 3`).

---

### `F1-V08` — Alteração de preço em evento não cancelado para compras futuras (`F1-CA06`)

- **Procedimento:**
  1. Editar o preço de `$EVENT_ID` (publicado) de `10000` (R$ 100,00) para `15000` (R$ 150,00) e a data para `$FUTURE_DATE_2`:
     ```bash
     curl -sS -w "\n%{http_code}" -X PATCH "$BASE/organizer/events/$EVENT_ID" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Jazz no Porão\",\"startsAt\":\"$FUTURE_DATE_2\",\"location\":\"Rua Augusta, 120\",\"capacity\":8,\"priceCents\":15000}"
     ```
  2. Verificar via `psql` e via vitrine (`GET /` HTML e JSON):
     ```bash
     docker compose exec -T db psql -U catraca -d catraca -c \
       "SELECT price_cents FROM events WHERE id = '$EVENT_ID';"
     curl -sS "$BASE/" | grep -E "R\$ 150,00|150,00"
     ```
- **Critério de aprovação:**
  1. Resposta HTTP `200` com `event.priceCents = 15000`.
  2. `events.price_cents` atualizado para `15000` no PostgreSQL e vitrine exibe `R$ 150,00`.
  3. A atualização altera exclusivamente o preço vigente na tabela `events` (a preservação do valor pago em compras anteriores via snapshot em `tickets.price_cents` é concluída e verificada ponta a ponta em `F3-CA08` e `CF-08`).

---

### `F1-V09` — Página de gestão com URL própria (`/organizer/events/:id`) e fluxos HTML (`F1-CA07`)

- **Procedimento:**
  1. Criar um novo evento via formulário HTML (`application/x-www-form-urlencoded`) e capturar o redirect `Location`:
     ```bash
     curl -sS -D - -o /dev/null -X POST "$BASE/organizer/events" \
       -H "X-Organizer-Id: acc_orga" \
       -H "Content-Type: application/x-www-form-urlencoded" \
       --data-urlencode "name=Workshop SDD" \
       --data-urlencode "startsAt=2027-06-15T19:00" \
       --data-urlencode "location=Auditório Central" \
       --data-urlencode "capacity=20" \
       --data-urlencode "price=75,50"
     ```
     Guardar o caminho retornado em `Location` (esperado `/organizer/events/<FORM_EVENT_ID>`).
  2. Acessar a página de gestão em HTML:
     ```bash
     curl -sS -w "\n%{http_code}" -H "X-Organizer-Id: acc_orga" "$BASE/organizer/events/$FORM_EVENT_ID"
     ```
  3. Publicar via formulário HTML (`POST /organizer/events/$FORM_EVENT_ID/publish`) e consultar novamente a página de gestão em HTML:
     ```bash
     curl -sS -D - -o /dev/null -X POST -H "X-Organizer-Id: acc_orga" "$BASE/organizer/events/$FORM_EVENT_ID/publish"
     curl -sS -H "X-Organizer-Id: acc_orga" "$BASE/organizer/events/$FORM_EVENT_ID"
     ```
- **Critério de aprovação:**
  1. O `POST` do formulário HTML responde `303 See Other` com `Location: /organizer/events/<FORM_EVENT_ID>` (URL própria contendo o identificador do evento) e salva `price_cents = 7550` no banco.
  2. No estado `draft`, o HTML de `GET /organizer/events/$FORM_EVENT_ID` retorna HTTP `200` e contém:
     - dados do evento (`Workshop SDD`, `Auditório Central`, `R$ 75,50`, `20`, `Rascunho`) em `#event-summary`;
     - formulário de edição (`#event-edit` com action `/organizer/events/$FORM_EVENT_ID/edit`);
     - ação de publicação (`#event-publish` com action `/organizer/events/$FORM_EVENT_ID/publish`);
     - seções estruturais de painel (`#event-panel`) e check-in (`#event-checkin`).
  3. Após publicar (`303` → `/organizer/events/$FORM_EVENT_ID`), o HTML passa a exibir estado `Publicado`, mantém o formulário de edição, exibe a ação de cancelamento (`#event-cancel` com action `/organizer/events/$FORM_EVENT_ID/cancel`), além das seções `#event-panel` e `#event-checkin`.

---

### `F1-V10` — Cancelamento irreversível do estado do evento e bloqueio de vitrine/edição/republicação (`R02`, handoff `D4`)

- **Procedimento:**
  1. Cancelar `$EVENT_ID` (publicado):
     ```bash
     curl -sS -w "\n%{http_code}" -X POST "$BASE/organizer/events/$EVENT_ID/cancel" \
       -H "X-Organizer-Id: acc_orga" -H "Accept: application/json"
     ```
  2. Verificar remoção da vitrine e `availableSeats = 0`:
     ```bash
     curl -sS -H "Accept: application/json" "$BASE/"
     curl -sS -H "X-Organizer-Id: acc_orga" -H "Accept: application/json" "$BASE/organizer/events/$EVENT_ID"
     ```
  3. Tentar editar e tentar republicar `$EVENT_ID`:
     ```bash
     curl -sS -w "\n%{http_code}" -X PATCH "$BASE/organizer/events/$EVENT_ID" \
       -H "X-Organizer-Id: acc_orga" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Tentativa Pos Cancelamento\",\"startsAt\":\"$FUTURE_DATE_2\",\"location\":\"Outro\",\"capacity\":10,\"priceCents\":20000}"

     curl -sS -w "\n%{http_code}" -X POST "$BASE/organizer/events/$EVENT_ID/publish" \
       -H "X-Organizer-Id: acc_orga" -H "Accept: application/json"
     ```
  4. Inspecionar HTML da página de gestão:
     ```bash
     curl -sS -H "X-Organizer-Id: acc_orga" "$BASE/organizer/events/$EVENT_ID"
     ```
- **Critério de aprovação:**
  1. Passo 1 retorna HTTP `200` com `event.status = "cancelled"`.
  2. `$EVENT_ID` não aparece mais em `GET /` (nem HTML nem JSON) e sua consulta na gestão indica `availableSeats: 0`.
  3. Edição e republicação pós-cancelamento retornam HTTP `409` (`event_cancelled`) e o registro no PostgreSQL permanece inalterado.
  4. O HTML de `GET /organizer/events/$EVENT_ID` exibe `Cancelado` / `Evento cancelado` e **não** apresenta formulário de edição nem botão de publicar.

---

### `F1-V11` — Isolamento de propriedade por organizador na área de gestão (parcela `F1` de `CF-11` / `R13`)

- **Procedimento:**
  1. Listar eventos como Organizador B (`acc_orgb`):
     ```bash
     curl -sS -w "\n%{http_code}" -H "X-Organizer-Id: acc_orgb" -H "Accept: application/json" "$BASE/organizer/events"
     ```
  2. Acessar diretamente a URL da página de gestão de `$FORM_EVENT_ID` (do Organizador A) como Organizador B (HTML e JSON) e tentar editar/publicar/cancelar:
     ```bash
     curl -sS -w "\n%{http_code}" -H "X-Organizer-Id: acc_orgb" "$BASE/organizer/events/$FORM_EVENT_ID"
     curl -sS -w "\n%{http_code}" -H "X-Organizer-Id: acc_orgb" -H "Accept: application/json" "$BASE/organizer/events/$FORM_EVENT_ID"
     curl -sS -w "\n%{http_code}" -X PATCH "$BASE/organizer/events/$FORM_EVENT_ID" \
       -H "X-Organizer-Id: acc_orgb" -H "Content-Type: application/json" -H "Accept: application/json" \
       -d "{\"name\":\"Hack\",\"startsAt\":\"$FUTURE_DATE_2\",\"location\":\"X\",\"capacity\":5,\"priceCents\":1000}"
     ```
  3. Acessar `GET /organizer/events/$FORM_EVENT_ID` sem credencial (visitante) e com participante (`acc_part`):
     ```bash
     curl -sS -w "\n%{http_code}" "$BASE/organizer/events/$FORM_EVENT_ID"
     curl -sS -w "\n%{http_code}" -H "X-Organizer-Id: acc_part" "$BASE/organizer/events/$FORM_EVENT_ID"
     ```
- **Critério de aprovação:**
  1. `GET /organizer/events` de `acc_orgb` retorna HTTP `200` sem nenhum evento de `acc_orga`.
  2. Acessos e mutações de `acc_orgb` sobre `$FORM_EVENT_ID` retornam HTTP `403`, e o corpo da resposta **não** contém `Workshop SDD`, `Auditório Central` nem valores do evento.
  3. Acesso sem credencial retorna HTTP `401` (ou redirect para `/login` quando `F2` estiver integrada) e com `acc_part` retorna HTTP `403`, ambos sem expor nenhum dado do evento.

---

### `F1-V12` — Gates automatizados do projeto

- **Procedimento:**
  ```bash
  ./scripts/gates.sh
  ```
- **Critério de aprovação:**
  1. Exit code `0`, passando integralmente `npm run typecheck`, `npm run lint` e `npm test` (`vitest run`), incluindo a suíte de testes de `F1`.

---

## 3. Mapeamento PRD → Contrato

Todos os critérios de aceite da feature **F1** definidos em `prd/PRD.md` (`F1-CA01` a `F1-CA07`) e a parcela de `F1` no critério cross-feature `CF-11` estão rastreados abaixo:

| Critério do PRD | Regra | Descrição (exata do PRD) | Itens verificáveis no contrato |
|---|---|---|---|
| **`F1-CA01`** | `R01` | Ao criar um evento com nome, data e hora de início no futuro, local, lotação inteira ≥ 1 e preço em reais > 0, o evento é salvo com sucesso e seus dados são preservados corretamente. | `F1-V01`, `F1-V02`, `F1-V09` |
| **`F1-CA02`** | `R01` | Ao tentar criar ou editar um evento com data/hora de início no passado (ex.: ontem), lotação menor que 1 ou não inteira, preço menor ou igual a zero, ou campo obrigatório vazio, a operação é rejeitada com mensagem de validação e o evento não é criado nem alterado. | `F1-V03`, `F1-V04` |
| **`F1-CA03`** | `R02` | Todo evento recém-criado nasce no estado **rascunho** (`draft`), não aparece na vitrine pública (para visitantes ou participantes) e não aceita compras. | `F1-V02`, `F1-V05` |
| **`F1-CA04`** | `R02` | Ao publicar um evento em rascunho na página de gestão, seu estado muda para **publicado** (`published`) e ele passa imediatamente a aparecer na vitrine pública. | `F1-V06`, `F1-V09` |
| **`F1-CA05`** | `R03` | Na edição de um evento, tentar reduzir a lotação para um valor menor que as vagas ocupadas atuais é rejeitado; manter igual ou aumentar a lotação é aceito e salvo. | `F1-V01`, `F1-V07` |
| **`F1-CA06`** | `R03` | Na edição de um evento não cancelado, alterar o preço para outro valor > 0 é aceito e passa a vigorar exclusivamente para compras realizadas após a alteração (sem alterar o valor pago em compras anteriores). | `F1-V08` *(ponta de compras coberta em `F3-CA08` / `CF-08`)* |
| **`F1-CA07`** | `R04` | Cada evento possui uma página de gestão acessível por URL própria contendo seu identificador, a partir da qual o organizador dono consegue visualizar os dados do evento, editar, publicar e acessar as seções de cancelamento, check-in e painel. | `F1-V09`, `F1-V10` |
| **`CF-11`** *(parcela `F1`)* | `R04`, `R13` | O Organizador B, um Participante e um Visitante não conseguem visualizar nenhum dado (nome, indicadores do painel ou ingressos) nem executar ações (editar, publicar, cancelar, check-in) ao acessar diretamente a URL da página de gestão de um evento pertencente ao Organizador A. | `F1-V11` *(fluxo completo de sessão/login web coberto em conjunto no contrato de `F2`)* |

> **Verificações transversais de qualidade:** `F1-V01` (migração/constraints) e `F1-V12` (`./scripts/gates.sh`) são obrigatórios para aprovação da feature.

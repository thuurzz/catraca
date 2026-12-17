# Spec — F3: Compras e Vagas

> **Feature:** `F3` — Compras e Vagas  
> **Wave:** 1 *(núcleo transacional — depende da Wave 0 integrada na `main`: `F1`, `F2`, `F4`)*  
> **Regras do PRD cobertas:** `R05`, `R06`, `R07`, `R08`, `R09` *(com suporte direto a `R02`, `R03` e guarda para `R11`)*  
> **Critérios de aceite do PRD:** `F3-CA01` a `F3-CA08` + cross-feature `CF-01`, `CF-02`, `CF-03`, `CF-12`  
> **Dependências consumidas:** `D1: F1 → F3` (evento), `D2: F4 → F3` (gateway), transversal `F2` (sessão de participante)  
> **Dependências providas (Wave 2):** `D3: F3 → F5`, `D5: F3 → F6`, `D7: F3 → F7`, `D9: F3 → F8`  
> **Referências:** `prd/PRD.md`, `docs/enunciado.md`, `AGENTS.md`, `features/f1-eventos/spec.md`, `features/f2-contas/spec.md`, `features/f4-gateway/spec.md`

---

## 1. Objetivo e Escopo

A feature **F3 (Compras e Vagas)** é o núcleo transacional do **Catraca**. Ela conecta os eventos publicados pela **F1**, a autenticação de participantes da **F2** e o gateway de pagamento assíncrono da **F4** para implementar:

1. **Compra transacional de exatamente 1 ingresso** (pela vitrine web e pelo serviço compartilhado que a `F8` consumirá), com validação prévia de cartão (`F4`), verificação de elegibilidade do evento (`F1`), snapshot imutável do preço (`R03`) e resposta imediata em status `pending` sem aguardar o gateway (`R06`).
2. **Controle atômico de vagas sob concorrência (`R07`)**, garantindo via *row-level lock* no PostgreSQL que `occupied_seats` nunca exceda `capacity`, mesmo sob dezenas de requisições simultâneas, exibindo `Ingressos esgotados` na vitrine e retornando `sold_out` (`409`) no serviço.
3. **Cálculo canônico de vagas (`R05`)**, mantendo `events.occupied_seats` estritamente sincronizado com `COUNT(tickets WHERE status IN ('pending', 'confirmed'))` e retornando `0` vagas disponíveis para eventos cancelados.
4. **Reconciliação assíncrona das decisões do gateway (`R08`)**, transicionando `pending → confirmed` (mantendo a vaga) na aprovação e `pending → declined` (liberando a vaga) na recusa, sempre com guarda condicionada a `status = 'pending'` e evento não cancelado (blindando a `F6` contra respostas tardias conforme `R11`).
5. **Código único por ingresso e página "Meus ingressos" (`R09`)**, exibindo exclusivamente os ingressos do participante autenticado com nome do evento, status em português e código único.
6. **Contratos internos de leitura e mutação** prontos para consumo em paralelo pelas features da Wave 2 (`F5` Check-in, `F6` Cancelamento, `F7` Painel e `F8` API de Parceiros) sem quebra de handoff.

### Fora de escopo da F3

- Compra de mais de 1 ingresso por transação, carrinho, cupons ou mapa de assentos.
- Rotas HTTP `/api/partner/*` e validação de `X-Api-Key` (`F8` — a F3 provê o serviço transacional `purchaseTicket` e a consulta `getTicketById` consumidos pela F8).
- Interface e validação das 5 mensagens de check-in (`F5` — a F3 provê a consulta por código com contexto do evento e a mutação atômica de `checked_in`).
- Ação completa de cancelamento em lote disparada pela página de gestão (`F6` — a F3 provê a função transacional `cancelEventTickets` e a guarda contra respostas tardias do gateway).
- Painel visual dos 6 indicadores (`F7` — a F3 provê a agregação consolidada `getEventTicketStats`).
- Cancelamento ou transferência de ingresso pelo participante e atualizações via WebSocket/SSE (recarregar a página basta).

---

## 2. Modelo de Dados (PostgreSQL)

A tabela `tickets` é criada na migração idempotente **`db/migrations/003_f3_tickets.sql`**, aplicada automaticamente por `./scripts/up.sh` em ordem lexicográfica após `db/schema.sql` (`accounts`), `001_create_events.sql` (`events`) e `002_f2_sessions.sql` (`sessions`), e antes de `004_f4_payment_charges.sql` (`payment_charges`, que não possui FK para `tickets`).

### 2.1 Definição SQL (`db/migrations/003_f3_tickets.sql`)

```sql
-- Migração F3: Criação da tabela de ingressos (tickets) e índices (idempotente)
CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE RESTRICT,
  participant_id TEXT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  buyer_email TEXT NULL,
  code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'confirmed', 'declined', 'cancelled', 'refunded')),
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  checked_in BOOLEAN NOT NULL DEFAULT FALSE,
  channel TEXT NOT NULL CHECK (channel IN ('web', 'partner_api')),
  decide_at TIMESTAMPTZ NULL,
  resolved_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_tickets_channel_owner CHECK (
    (channel = 'web' AND participant_id IS NOT NULL)
    OR (channel = 'partner_api' AND participant_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_tickets_event_id_status
  ON tickets (event_id, status);

CREATE INDEX IF NOT EXISTS idx_tickets_participant_id_created_at
  ON tickets (participant_id, created_at DESC)
  WHERE participant_id IS NOT NULL;
```

### 2.2 Semântica das Colunas e Constraints

| Coluna | Tipo | Nulo? | Default / Constraint | Propósito |
|---|---|---|---|---|
| `id` | `TEXT` | Não | `PRIMARY KEY` | Identificador único do ingresso (`ticketId`): prefixo `tkt_` + 12 hex aleatórios (`crypto.randomBytes(6).toString('hex')`, ex.: `tkt_51xq9a0b2c3d`). Usado como `referenceId` na `F4` (`payment_charges.reference_id`). |
| `event_id` | `TEXT` | Não | `REFERENCES events(id) ON DELETE RESTRICT` | Vincula o ingresso ao evento de `F1`. Impede remoção acidental de evento com vendas registradas. |
| `participant_id` | `TEXT` | Sim | `REFERENCES accounts(id) ON DELETE RESTRICT` | Preenchido com `request.auth.user.id` nas compras pela vitrine (`channel = 'web'`); obrigatoriamente `NULL` nas compras pela API de parceiros (`channel = 'partner_api'`). |
| `buyer_email` | `TEXT` | Sim | — | E-mail do comprador informado na API de parceiros (`channel = 'partner_api'`, normalizado com `trim().toLowerCase()`); `NULL` na vitrine web (onde o participante já é identificado por `participant_id`). |
| `code` | `TEXT` | Não | `UNIQUE` | Código único global do ingresso (`R09`), usado em "Meus ingressos", API de parceiros e check-in (`F5`). Formato: 8 caracteres alfanuméricos maiúsculos sem caracteres ambíguos (ex.: `K7Q2M9XA`). |
| `status` | `TEXT` | Não | `'pending'`, `IN ('pending','confirmed','declined','cancelled','refunded')` | Estado canônico do ingresso (`prd/PRD.md` §2.3). Nasce sempre em `'pending'` (`R06`). |
| `price_cents` | `INTEGER` | Não | `CHECK (price_cents > 0)` | **Snapshot imutável** de `events.price_cents` capturado no instante exato da transação de compra (`R03`, `F3-CA08`). Nunca é alterado por edições posteriores de preço no evento e alimenta diretamente a receita em `F7` (`R12`). |
| `checked_in` | `BOOLEAN` | Não | `FALSE` | Atributo booleano independente do status (`R10`); só pode ser alterado para `TRUE` por `F5` quando o ingresso está `confirmed` e o evento não está cancelado. |
| `channel` | `TEXT` | Não | `IN ('web', 'partner_api')` | Canal de origem da venda. A constraint `chk_tickets_channel_owner` garante no banco que vendas `web` têm `participant_id` e vendas `partner_api` **nunca** ficam vinculadas a uma conta de participante (`CF-12`, `F8-CA03`). |
| `decide_at` | `TIMESTAMPTZ` | Sim | — | Timestamp previsto para a resolução do gateway, preenchido na criação a partir de `ChargeSubmission.decideAt` retornado por `F4` (`submitCharge`). |
| `resolved_at` | `TIMESTAMPTZ` | Sim | — | Timestamp efetivo em que o ingresso saiu de `pending` ao receber a decisão do gateway (`PaymentDecisionEvent.resolvedAt`). Permanece `NULL` enquanto `pending` ou se cancelado antes da resposta do gateway. |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | Não | `NOW()` | Auditoria temporal e ordenação em "Meus ingressos" (`created_at DESC`). `updated_at` é atualizado em toda transição de status ou check-in. |

### 2.3 Rótulos Canônicos de Status (UI pt-BR vs. Banco/API)

| Valor persistido / API (`TicketStatus`) | Rótulo literal na UI (`TICKET_STATUS_LABELS`) | Ocupa vaga (`R05`)? | Terminal? |
|---|---|---|---|
| `pending` | `pendente` | Sim | Não |
| `confirmed` | `confirmado` | Sim | Não (pode ir para `refunded` em `F6`) |
| `declined` | `recusado` | Não | Sim |
| `cancelled` | `cancelado` | Não | Sim |
| `refunded` | `estornado` | Não | Sim |

---

## 3. Fluxo Transacional de Compra (`R06`, `R02`, `R03`)

O serviço único **`purchaseTicket(input, gateway)`** (em `src/services/tickets.ts`) atende tanto o canal web (`POST /events/:eventId/purchase`) quanto o canal parceiro (`F8`, `POST /api/partner/events/:eventId/purchases`).

### 3.1 Ordem Estrita de Execução e Precedência de Erros

A sequência abaixo satisfaz simultaneamente `F3-CA01`–`F3-CA08` e a ordem obrigatória de erros da API de parceiros (`F8-CA04`):

1. **Validação de entrada ANTES de abrir transação ou tocar no banco (`F3-CA02`, `R06`):**
   - Valida o cartão chamando `gateway.validateCard(input.cardNumber)` (que delega a `validateCardNumber` de `F4`: `string` com exatos 16 dígitos `/^\d{16}$/`).
   - Se `channel === 'partner_api'`, valida também `buyerEmail` (string obrigatória em formato `^[^\s@]+@[^\s@]+\.[^\s@]+$`, normalizada com `trim().toLowerCase()`).
   - Se `channel === 'web'`, exige `participantId` string não vazia (proveniente de `request.auth.user.id`).
   - Qualquer falha nesta etapa lança **`PurchaseDomainError("invalid_request", 422, message, reason)`** (com `reason: "invalid_card_number"` ou `"invalid_buyer_email"`), **sem criar ingresso, sem criar cobrança em `payment_charges` e sem alterar `events.occupied_seats`**.

2. **Transação ACID única no PostgreSQL (`db.withTransaction(async (client) => { ... })`):**
   - **Passo 2.1 — Reserva atômica de vaga + verificação de evento publicado e não cancelado + captura do snapshot de preço (`R02`, `R03`, `R07`):**
     Executa o `UPDATE` atômico condicional descrito na Seção 4:
     ```sql
     UPDATE events
        SET occupied_seats = occupied_seats + 1,
            updated_at = NOW()
      WHERE id = $1
        AND status = 'published'
        AND occupied_seats < capacity
     RETURNING id, name, price_cents, capacity, occupied_seats;
     ```
     - Se `rowCount === 0`, desambigua na mesma conexão com:
       ```sql
       SELECT id, status, capacity, occupied_seats
         FROM events
        WHERE id = $1;
       ```
       - Se o evento não existir **ou** `status !== 'published'` (`'draft'` ou `'cancelled'`) → lança **`PurchaseDomainError("event_not_available", 404, "Evento indisponível para compra.")`** (`F3-CA03`).
       - Se o evento existir e `status === 'published'` (portanto `occupied_seats >= capacity`) → lança **`PurchaseDomainError("sold_out", 409, "Ingressos esgotados")`** (`F3-CA05`, `F3-CA06`).
     - Se `rowCount === 1`: o `events` row lock está ativo, `occupied_seats` foi incrementado atomicamente em `+1` e `eventRow.price_cents` é o **preço vigente exato no momento da compra** (serializado contra qualquer `updateEvent` concorrente de `F1`).

   - **Passo 2.2 — Geração de `ticketId` e agendamento não bloqueante no gateway (`F4`, `R06`):**
     - Gera `ticketId = generateTicketId()` (`tkt_` + 12 hex aleatórios).
     - Invoca `const charge = await gateway.submitCharge({ referenceId: ticketId, cardNumber }, client)` passando o **mesmo `PoolClient` da transação**.
     - `F4` grava a linha `pending` em `payment_charges` (com `decide_at` calculado no relógio do PostgreSQL) e retorna imediatamente `{ chargeId, referenceId, cardLast4, status: 'pending', decideAt, createdAt }`.
     - Por estar na mesma transação, a linha em `payment_charges` só se torna visível ao `GatewayWorker` **após o `COMMIT`** — eliminando qualquer possibilidade de o worker tentar reconciliar um `ticketId` antes de a linha em `tickets` estar persistida.

   - **Passo 2.3 — Criação do ingresso `pending` com código único e snapshot de preço (`R03`, `R06`, `R09`):**
     - Insere em `tickets` com `status = 'pending'`, `price_cents = eventRow.price_cents`, `checked_in = FALSE`, `participant_id` (`participantId` em `web`, `null` em `partner_api`), `buyer_email` (`null` em `web`, e-mail normalizado em `partner_api`), `channel`, `decide_at = charge.decideAt` e `code` gerado unicamente (com proteção de `SAVEPOINT` para retry em colisão `23505`, Seção 7.1).

   - **Passo 2.4 — `COMMIT` e resposta imediata (`R06`):**
     - Comita a transação (liberando o row lock em poucos milissegundos) e retorna imediatamente `{ ticket, event }` ao chamador **sem aguardar o atraso de 2–5s ou 30–40s do gateway**.
     - Caso qualquer erro inesperado ocorra dentro da transação, o `ROLLBACK` automático desfaz o incremento de `occupied_seats`, a inserção em `payment_charges` e a inserção em `tickets` (zero vaga vazada, zero ingresso órfão).

> **Quantidade fixa de 1 ingresso por operação (`R06`):** `purchaseTicket` não aceita parâmetro de quantidade; cada chamada cria estruturalmente exatamente 1 ingresso e incrementa `occupied_seats` em exatamente `1`.

---

## 4. Garantia de Lotação sob Concorrência (`R07` — Ponto Crítico)

### 4.1 Por que "ler → verificar → escrever" (TOCTOU) falha

Uma implementação ingênua que faz:
1. `SELECT capacity, occupied_seats FROM events WHERE id = $1`
2. No Node.js: `if (occupiedSeats >= capacity) throw sold_out`
3. `UPDATE events SET occupied_seats = occupied_seats + 1 WHERE id = $1`

sofre de condição de corrida **TOCTOU (*Time-of-Check to Time-of-Use*)**. Se 30 requisições simultâneas chegarem para um evento com `capacity = 5` e `occupied_seats = 0`, todas as 30 podem executar o passo 1 antes de qualquer uma completar o passo 3, ler `0 < 5`, passar pela verificação em memória e executar 30 incrementos — vendendo 30 ingressos para 5 vagas (exatamente a falha relatada no enunciado: 112 ingressos vendidos em um show de 100 lugares).

### 4.2 A Solução Correta: `UPDATE` Atômico com Guarda no PostgreSQL

A reserva de vaga na F3 **nunca** separa leitura e verificação em memória da escrita. Ela utiliza um **único comando `UPDATE` condicional atômico** no PostgreSQL sobre a linha do evento.

#### Adaptação exata ao schema real da `F1` (`db/migrations/001_create_events.sql`)

Na tabela `events` já entregue pela `F1` na Wave 0, o estado do evento é modelado em uma única coluna com três valores mutuamente exclusivos:
`status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'cancelled'))` *(não existe coluna booleana `cancelled` separada)*.  
Portanto, a cláusula `status = 'published'` já garante atomicamente tanto "publicado" quanto "não cancelado" (`status <> 'cancelled'`), sendo logicamente equivalente a `status = 'published' AND cancelled = false` sem alterar o contrato de schema da Wave 0.

**SQL exato da reserva atômica:**

```sql
UPDATE events
   SET occupied_seats = occupied_seats + 1,
       updated_at = NOW()
 WHERE id = $1
   AND status = 'published'
   AND occupied_seats < capacity
RETURNING id, name, price_cents, capacity, occupied_seats;
```

- Se `result.rowCount === 1`: a vaga está reservada atomicamente e o preço vigente (`price_cents`) foi capturado da mesma linha bloqueada.
- Se `result.rowCount === 0`: nenhuma vaga foi reservada; consulta-se `SELECT id, status FROM events WHERE id = $1` para distinguir:
  - evento inexistente, `draft` ou `cancelled` → `404 event_not_available`;
  - evento `published` (logo `occupied_seats >= capacity`) → `409 sold_out`.

### 4.3 Por que este `UPDATE` é matematicamente seguro sob concorrência no PostgreSQL

1. **Bloqueio exclusivo na linha (*Row-Level Lock*):** no PostgreSQL, qualquer comando `UPDATE` adquire um bloqueio exclusivo na tupla alvo (`events.id = $1`) antes de modificá-la e mantém esse lock até o `COMMIT` ou `ROLLBACK` da transação. Quando 30 compras simultâneas atingem o mesmo evento, apenas **uma transação por vez** pode modificar a linha `id = $1`; as demais ficam enfileiradas no lock da própria tupla no PostgreSQL.
2. **Reavaliação do predicado após liberação do lock (*EvalPlanQual / EPQ* em `READ COMMITTED`):** no nível de isolamento padrão do PostgreSQL (`READ COMMITTED`), quando a transação `T1` comita (`occupied_seats: 0 → 1`) e libera o lock, a transação `T2` acorda e o PostgreSQL **não usa o snapshot antigo** para decidir se aplica o `UPDATE`: ele **reavalia a cláusula `WHERE` contra a versão recém-comitada da linha**.
   - `T1` vê `occupied_seats = 0 < 5` → atualiza para `1` → `rowCount = 1` (aceita).
   - `T2` acorda após `T1`, reavalia `1 < 5` → atualiza para `2` → `rowCount = 1` (aceita).
   - `T3` → `2 → 3`; `T4` → `3 → 4`; `T5` → `4 → 5` (5 aceitas).
   - `T6` a `T30` acordam após `T5`, reavaliam `status = 'published' AND occupied_seats < capacity` contra a tupla comitada (`occupied_seats = 5`, `capacity = 5`). Como `5 < 5` é **falso**, o PostgreSQL não modifica nenhuma linha e retorna `rowCount = 0` → todas as 25 recebem `sold_out` (`409`).
3. **Defesa em profundidade no banco (`F1`):** a tabela `events` já possui `CONSTRAINT chk_events_capacity_ge_occupied CHECK (capacity >= occupied_seats)`. Mesmo diante de um bug futuro em outro serviço, o PostgreSQL recusaria qualquer tentativa de gravar `occupied_seats > capacity`.
4. **Serialização com edição de evento (`F1`, `R03`) e cancelamento (`F6`, `R11`):**
   - `updateEvent` (`F1`) e `cancelEvent` (`F1`/`F6`) executam `SELECT * FROM events WHERE id = $1 FOR UPDATE`, disputando o **mesmo row lock** da linha `events(id = $1)`.
   - Logo, compras simultâneas nunca colidem de forma inconsistente com redução de lotação, mudança de preço ou cancelamento do evento.
5. **Ausência de deadlocks por ordenação canônica de locks:** todas as transações do sistema que tocam `events` e `tickets` (`purchaseTicket`, `applyGatewayDecision`, `updateEvent`, `cancelEvent` + `cancelEventTickets`) adquirem o lock da linha de **`events` sempre antes** de modificar `tickets`. Como a ordem de aquisição é estritamente acíclica (`events → tickets`), deadlocks entre compras, reconciliação do gateway, edições e cancelamentos são eliminados por construção.
6. **Curta duração do lock e comportamento do pool `pg`:** dentro da transação da compra há apenas 3 operações locais no PostgreSQL (1 `UPDATE` por PK + 2 `INSERT`s) e **zero chamadas de rede ou sleeps**. Cada transação dura poucos milissegundos, permitindo que o `pg.Pool` atenda rajadas de 30+ requisições simultâneas rapidamente e sem timeout.

---

## 5. Função Canônica de Vagas (`R05`) e Sincronização com `F1`

A regra `R05` define:
- **Vagas ocupadas:** ingressos `pending` + ingressos `confirmed`.
- **Vagas disponíveis:** `capacity - occupiedSeats`; em evento `cancelled`, exatamente **`0`**.

### 5.1 Funções Canônicas Expostas por `F3` (`src/services/tickets.ts`)

1. **Cálculo puro (`computeSeatSummary`):**
   ```ts
   export interface SeatSummary {
     capacity: number;
     occupiedSeats: number;
     availableSeats: number;
     pendingCount: number;
     confirmedCount: number;
   }

   export function computeSeatSummary(input: {
     status: EventStatus;
     capacity: number;
     pendingCount: number;
     confirmedCount: number;
   }): SeatSummary {
     const occupiedSeats = input.pendingCount + input.confirmedCount;
     const availableSeats =
       input.status === "cancelled"
         ? 0
         : Math.max(0, input.capacity - occupiedSeats);
     return {
       capacity: input.capacity,
       occupiedSeats,
       availableSeats,
       pendingCount: input.pendingCount,
       confirmedCount: input.confirmedCount,
     };
   }
   ```
   Esta função é 100% consistente com `computeAvailableSeats` de `F1` (`src/services/events.ts`), que já calcula `status === 'cancelled' ? 0 : Math.max(0, capacity - occupiedSeats)`.

2. **Consulta canônica no banco (`getEventSeatAvailability(eventId, client?)`):**
   Executa consulta agregada diretamente sobre `events` e `tickets` (`COUNT(*) FILTER (WHERE status = 'pending')`, `COUNT(*) FILTER (WHERE status = 'confirmed')`) e aplica `computeSeatSummary`. Usada em testes de invariante, verificações de contrato e integrações da Wave 2 (`F7`, `F8`).

### 5.2 Invariante de Sincronização de `events.occupied_seats`

Para que a validação de lotação na edição da `F1` (`capacity >= occupied_seats` em `updateEvent`, `R03`, `CF-02`), a vitrine (`GET /`) e a reserva atômica (`R07`) permaneçam sempre exatas sem consultas pesadas extras:

> **Invariante:** em todo evento com `status <> 'cancelled'`, o valor de `events.occupied_seats` é **sempre igual** a `SELECT COUNT(*) FROM tickets WHERE event_id = events.id AND status IN ('pending', 'confirmed')`.

| Transição de ingresso | Variação em `events.occupied_seats` | Onde ocorre (na mesma transação) |
|---|---|---|
| `∅ → pending` (compra criada) | **`+1`** | `purchaseTicket` (`F3`) |
| `pending → confirmed` (gateway aprovou) | **`0`** (vaga mantida) | `applyGatewayDecision` (`F3`) |
| `pending → declined` (gateway recusou) | **`-1`** (vaga liberada, somente se a transição realmente ocorreu) | `applyGatewayDecision` (`F3`) |
| `pending → cancelled` / `confirmed → refunded` (cancelamento do evento) | **zerado (`0`)** | `cancelEventTickets` (provido por `F3`, acionado por `F6`) |
| Check-in (`checked_in: false → true`) | **`0`** (mantém `status = 'confirmed'`) | `markTicketCheckedIn` (provido por `F3`, acionado por `F5`) |

---

## 6. Resolução Assíncrona do Gateway (`R08` e Guarda para `F6` / `R11`)

### 6.1 Integração com `F4` (`D2: F4 → F3`)

A `F4` (Wave 0) já expõe em `app.gateway`:
- `validateCard(cardNumber)`
- `submitCharge({ referenceId, cardNumber }, dbClient)`
- `registerDecisionHandler(handler)`
- `resolveDueCharges(now?)`
- `GatewayWorker` (polling automático a cada `500 ms` no hook `onReady`, sobrevivendo a restart via tabela `payment_charges`)

Na inicialização da aplicação (`src/app.ts`), antes de `onReady`, a `F3` registra o handler único de reconciliação:

```ts
app.gateway.registerDecisionHandler(async (decisionEvent) => {
  await applyGatewayDecision(decisionEvent);
});
```

### 6.2 Algoritmo Transacional de `applyGatewayDecision(event: PaymentDecisionEvent)`

Recebendo `{ referenceId: ticketId, decision: "approved" | "declined", resolvedAt }`:

1. Abre transação `db.withTransaction(async (client) => { ... })`.
2. Localiza `event_id` do ingresso:
   ```sql
   SELECT event_id FROM tickets WHERE id = $1;
   ```
   Se não encontrar o ingresso (ex.: teste isolado da `F4` sem ticket correspondente), retorna silenciosamente (*no-op* idempotente) para que `F4` marque `callback_delivered_at` sem erro.
3. **Adquire lock na linha do evento primeiro** (preservando a ordem canônica `events → tickets`):
   ```sql
   SELECT id, status, occupied_seats
     FROM events
    WHERE id = $1
      FOR UPDATE;
   ```
   - **Guarda de evento cancelado (`R11`):** se `event.status === 'cancelled'`, **ignora a decisão** e retorna imediatamente sem alterar o ingresso nem `occupied_seats`.
4. **Transição condicional estritamente limitada a `status = 'pending'` (`R08`, `R11`):**
   - **Se `decision === 'approved'`:**
     ```sql
     UPDATE tickets
        SET status = 'confirmed',
            resolved_at = $2,
            updated_at = NOW()
      WHERE id = $1
        AND status = 'pending'
     RETURNING id, event_id, status;
     ```
     - Se `rowCount === 1`: ingresso confirmado; `events.occupied_seats` permanece inalterado (vaga mantida).
     - Se `rowCount === 0`: ingresso já não estava `pending` (ex.: já `cancelled`, `refunded`, `confirmed` ou `declined`) → **ignorado** (*no-op* idempotente).
   - **Se `decision === 'declined'`:**
     ```sql
     UPDATE tickets
        SET status = 'declined',
            resolved_at = $2,
            updated_at = NOW()
      WHERE id = $1
        AND status = 'pending'
     RETURNING id, event_id, status;
     ```
     - **Somente se `rowCount === 1`** (garantindo que a vaga só é liberada exatamente uma vez quando a transição `pending → declined` de fato ocorreu):
       ```sql
       UPDATE events
          SET occupied_seats = GREATEST(0, occupied_seats - 1),
              updated_at = NOW()
        WHERE id = $1;
       ```
     - Se `rowCount === 0`: decisão duplicada ou tardia → **nenhum decremento em `occupied_seats`**, nenhum efeito colateral.
5. Faz `COMMIT`. Como o handler conclui sem lançar erro, `F4` grava `payment_charges.callback_delivered_at = NOW()`.

### 6.3 Gatilhos de Resolução (Background + Preguiçosa)

- **Em segundo plano (`GatewayWorker` de `F4`):** resolve automaticamente cobranças vencidas a cada `500 ms` e entrega ao `applyGatewayDecision`, liberando vagas de cartões recusados (`0002`, `0004`, outros) mesmo sem nenhuma requisição HTTP.
- **Resolução preguiçosa (*lazy resolution*) em leituras críticas:** nas rotas de leitura sensíveis ao estado de ingressos/vagas (`GET /my-tickets`, `GET /` na vitrine e `GET /organizer/events/:id`), a aplicação chama um helper seguro `tryResolveDueCharges(app)` antes de consultar o banco.
  - Em produção/Docker com PostgreSQL ativo, `app.gateway.resolveDueCharges()` drena imediatamente qualquer cobrança cujo `decide_at <= NOW()` no instante exato do reload da página (zero atraso residual de tick).
  - Em testes unitários offline sem PostgreSQL (como o fallback *in-memory* das suítes de `F1`/`F2`), o helper trata graciosamente a indisponibilidade de conexão sem quebrar testes de regressão da Wave 0.

---

## 7. Código Único e Página "Meus ingressos" (`R09`)

### 7.1 Geração de Código Único (`generateTicketCode`)

- **Alfabeto:** `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` (32 caracteres maiúsculos sem `0`, `O`, `1` e `I`, evitando erro humano no check-in).
- **Tamanho:** 8 caracteres (ex.: `K7Q2M9XA`), produzindo $32^8 = 2^{40} \approx 1{,}1 \times 10^{12}$ combinações via `crypto.randomBytes(8)`.
- **Garantia absoluta contra colisão:** a coluna `tickets.code` possui índice `UNIQUE` no PostgreSQL. A inserção na transação de compra usa `SAVEPOINT insert_ticket_attempt`: se o banco retornar código `23505` (violação de unicidade) em `tickets_code_key`, faz `ROLLBACK TO SAVEPOINT insert_ticket_attempt` e tenta novamente com novo código (até 5 tentativas) sem abortar a reserva de vaga.

### 7.2 Página "Meus ingressos" (`GET /my-tickets` — `R09`, `F3-CA07`, `CF-12`)

- **URL canônica:** `/my-tickets` (já referenciada na barra de navegação de participantes em `src/views/layout.ts` da `F2`).
- **Controle de acesso:** `preHandler: requireParticipant` (`src/middleware/auth.ts` da `F2`):
  - Visitante (deslogado) → **`401 Unauthorized`** (HTML com link para `/login`, ou JSON `{"error":"unauthorized"}`).
  - Organizador → **`403 Forbidden`** (HTML ou JSON `{"error":"forbidden"}`).
  - Participante autenticado → **`200 OK`**.
- **Consulta estritamente escopada à sessão:**
  ```sql
  SELECT t.id, t.event_id, t.participant_id, t.buyer_email, t.code,
         t.status, t.price_cents, t.checked_in, t.channel,
         t.decide_at, t.resolved_at, t.created_at, t.updated_at,
         e.name AS event_name, e.starts_at AS event_starts_at,
         e.location AS event_location, e.status AS event_status
    FROM tickets t
    JOIN events e ON e.id = t.event_id
   WHERE t.participant_id = $1
   ORDER BY t.created_at DESC, t.id DESC;
  ```
  - Garante `CF-12`: o filtro usa exclusivamente `request.auth.user.id`. Ingressos de outros participantes (`participant_id <> $1`) e ingressos da API de parceiros (`participant_id IS NULL`) **nunca** aparecem.
- **Renderização HTML (`src/views/tickets.ts`):**
  - Reutiliza `renderLayout({ title: "Meus ingressos", auth: request.auth, body })` com `escapeHtml` em todos os campos.
  - Se não houver ingressos: exibe mensagem clara (`Você ainda não comprou nenhum ingresso.`) com link para a vitrine (`/`).
  - Para cada ingresso, exibe claramente:
    - **Evento:** `eventName` (escapado)
    - **Status:** rótulo literal em português (`pendente`, `confirmado`, `recusado`, `cancelado` ou `estornado`) com badge visual
    - **Código:** `<code>${escapeHtml(ticket.code)}</code>`
    - *(Informação complementar útil)*: preço pago formatado (`formatPriceCents(ticket.priceCents)`).
  - Ao recarregar a página (`GET /my-tickets`) após a resposta do gateway, o novo status (`confirmado` ou `recusado`) é exibido imediatamente.
- **Negociação JSON (`Accept: application/json`):**
  - Retorna `200` com `{ "tickets": [ { ticketId, eventId, eventName, code, status, statusLabel, priceCents, checkedIn, channel, createdAt } ] }`.

---

## 8. Encaixe no Fastify + `pg` e Rotas HTTP

### 8.1 Rotas da F3 e Integração na Vitrine

| Método e Rota | Acesso | Propósito | Resposta HTML | Resposta JSON (`Accept` / `Content-Type: application/json`) |
|---|---|---|---|---|
| `GET /` *(já em `src/routes/events.ts`, estendida pela `F3`)* | Público | **Vitrine pública**: drena decisões vencidas (`tryResolveDueCharges`), lista eventos `published` e exibe ação de compra ou `Ingressos esgotados`. | `200` HTML: se `availableSeats === 0`, exibe literalmente **`Ingressos esgotados`** (sem botão de compra); se `availableSeats > 0` e participante logado, exibe formulário `POST /events/:id/purchase` (campo `cardNumber` + botão "Comprar ingresso"); se visitante, exibe link para `/login` e `/register`. | `200` `{ "events": [...] }` *(contrato `F1` preservado intacto)* |
| `POST /events/:eventId/purchase` *(novo em `src/routes/tickets.ts`)* | Participante (`requireParticipant`) | **Compra de 1 ingresso na vitrine** (`R06`, `R07`). | Sucesso: **`303 See Other`** → `/my-tickets`. Cartão inválido: **`422`** HTML na vitrine com erro de cartão. Evento indisponível: **`404`** HTML. Sem vaga: **`409`** HTML contendo literalmente **`Ingressos esgotados`**. | Sucesso: **`202 Accepted`** `{ ticketId, code, eventId, status: "pending", priceCents, checkedIn: false }`. Cartão inválido: **`422`** `{ error: "invalid_request", reason: "invalid_card_number", message }`. Evento indisponível: **`404`** `{ error: "event_not_available", message }`. Sem vaga: **`409`** `{ error: "sold_out", message: "Ingressos esgotados" }`. |
| `GET /my-tickets` *(novo em `src/routes/tickets.ts`)* | Participante (`requireParticipant`) | **Meus ingressos** (`R09`): drena decisões vencidas e lista apenas os ingressos do participante autenticado. | `200` HTML com evento, status em português e código único de cada ingresso. Visitante: `401`. Organizador: `403`. | `200` `{ "tickets": [...] }`. Visitante: `401` `{"error":"unauthorized"}`. Organizador: `403` `{"error":"forbidden"}`. |

> **Nota sobre `requireParticipant` + `Content-Type: application/json`:** em `src/middleware/auth.ts`, `acceptsJson` verifica `Accept: application/json`. Nas rotas de `F3`, para consistência com `F1` (`wantsJson`), respostas de domínio da compra também aceitam `Content-Type: application/json` ou `Accept: application/json`. Recomenda-se passar `-H "Accept: application/json"` nas chamadas JSON via `curl` para receber JSON também nos erros `401`/`403` do middleware `F2`.

### 8.2 Interfaces Providas pela `F3` para a Wave 2 (`D3`, `D5`, `D7`, `D9`)

Arquivo: `src/services/tickets.ts` (exportações estáveis para as 4 branches paralelas da Wave 2):

```ts
export type TicketStatus = "pending" | "confirmed" | "declined" | "cancelled" | "refunded";
export type TicketChannel = "web" | "partner_api";

export interface TicketRecord {
  id: string;
  ticketId: string; // alias de id para ergonomia com F8
  eventId: string;
  participantId: string | null;
  buyerEmail: string | null;
  code: string;
  status: TicketStatus;
  priceCents: number;
  checkedIn: boolean;
  channel: TicketChannel;
  decideAt: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TicketWithEventContext extends TicketRecord {
  eventName: string;
  eventStartsAt: string;
  eventLocation: string;
  eventStatus: EventStatus;
  eventCancelled: boolean;
}

export interface EventTicketStats {
  confirmedCount: number;
  pendingCount: number;
  checkedInCount: number;
  declinedCount: number;
  cancelledCount: number;
  refundedCount: number;
  revenueCents: number;
}

// Núcleo F3 + D9 (F8)
export function purchaseTicket(
  input: PurchaseTicketInput,
  gateway: PaymentGateway
): Promise<PurchaseTicketResult>;
export function applyGatewayDecision(event: PaymentDecisionEvent): Promise<boolean>;
export function computeSeatSummary(input: SeatSummaryInput): SeatSummary;
export function getEventSeatAvailability(eventId: string, client?: PoolClient): Promise<SeatSummary | null>;
export function getTicketById(ticketId: string, client?: PoolClient): Promise<TicketRecord | null>;
export function listParticipantTickets(participantId: string): Promise<TicketWithEventContext[]>;

// D3 (F5 — Check-in)
export function findTicketByCodeWithEvent(code: string, client?: PoolClient): Promise<TicketWithEventContext | null>;
export function markTicketCheckedIn(ticketId: string, eventId: string, client?: PoolClient): Promise<TicketRecord | null>;

// D5 (F6 — Cancelamento)
export function cancelEventTickets(
  eventId: string,
  client: PoolClient
): Promise<{ cancelledCount: number; refundedCount: number }>;

// D7 (F7 — Painel) e D5 (F6)
export function listTicketsByEventId(eventId: string, client?: PoolClient): Promise<TicketRecord[]>;
export function getEventTicketStats(eventId: string, client?: PoolClient): Promise<EventTicketStats>;
```

- **Semântica de `markTicketCheckedIn` (`D3`):** executa `UPDATE tickets t SET checked_in = TRUE, updated_at = NOW() FROM events e WHERE t.id = $1 AND t.event_id = $2 AND t.event_id = e.id AND e.status <> 'cancelled' AND t.status = 'confirmed' AND t.checked_in = FALSE RETURNING t.*`. Garante atomicidade no check-in sem alterar `status`.
- **Semântica de `cancelEventTickets` (`D5`):** chamada por `F6` dentro da mesma transação de `cancelEvent` (que já segura `FOR UPDATE` na linha do evento): atualiza em lote `confirmed → refunded` e `pending → cancelled`, preserva `declined` intacto e zera `events.occupied_seats = 0` atomicamente.

### 8.3 Organização dos Arquivos da F3

```text
db/migrations/
  003_f3_tickets.sql                # Tabela tickets, constraints e índices (idempotente)

src/
  services/
    tickets.ts                      # Serviço transacional de compra, R05, R07, R08, R09 e contratos para F5–F8
  views/
    events.ts                       # Estende renderPublicShowcase (form de compra e literal "Ingressos esgotados")
    tickets.ts                      # View SSR de "Meus ingressos" (GET /my-tickets) e rótulos pt-BR
  routes/
    events.ts                       # Aciona tryResolveDueCharges na vitrine/gestão preservando contrato F1
    tickets.ts                      # Plugin ticketRoutes (POST /events/:eventId/purchase, GET /my-tickets)
  app.ts                            # Registra decisionHandler da F3 no app.gateway e registra ticketRoutes

tests/
  tickets.unit.test.ts              # Testes puros: computeSeatSummary, códigos, rótulos pt-BR, validação de erro
  tickets.integration.test.ts       # Fluxo completo HTTP + F1 + F2 + F4 + snapshot de preço + guarda R11 + Meus ingressos
  tickets.concurrency.test.ts       # Prova automatizada de R07 (30 compras simultâneas x 5 vagas em múltiplas rodadas)
```

> **Preservação dos contratos da Wave 0:** `src/services/events.ts`, `src/services/authService.ts`, `src/middleware/auth.ts` e `src/services/gateway/*` **não** precisam de alterações destrutivas; a `F3` apenas consome suas interfaces públicas e registra seu handler no `app.gateway`.

---

## 9. Rastreabilidade com o PRD

| Critério do PRD | Regra(s) | Como esta spec atende |
|---|---|---|
| **`F3-CA01`** | `R05`, `R06` | `purchaseTicket` cria exatamente 1 ingresso `pending`, incrementa `events.occupied_seats` em `+1` atomicamente e retorna imediatamente (`202` JSON / `303 → /my-tickets` HTML) sem aguardar o gateway. |
| **`F3-CA02`** | `R06` | `gateway.validateCard(cardNumber)` é executado antes da transação SQL; cartões inválidos retornam `422 invalid_request` sem inserir em `tickets`/`payment_charges` e sem tocar em `occupied_seats`. |
| **`F3-CA03`** | `R02`, `R06` | O `UPDATE` exige `status = 'published'`; eventos inexistentes, `draft` ou `cancelled` resultam em `404 event_not_available` sem criar ingresso nem alterar vagas. |
| **`F3-CA04`** | `R05`, `R08` | `applyGatewayDecision` (via `GatewayWorker` + resolução preguiçosa) transiciona `pending → confirmed` mantendo `occupied_seats` (cartão `0001`/`0003`) e `pending → declined` decrementando `occupied_seats` em `1` (cartão `0002`/`0004`/outros). |
| **`F3-CA05`** | `R07` | Quando `availableSeats === 0` (inclusive por ingressos `pending`), a vitrine renderiza literalmente `Ingressos esgotados` no lugar da compra e `POST /events/:eventId/purchase` retorna `409` (`sold_out` em JSON e `Ingressos esgotados` em HTML). |
| **`F3-CA06`** | `R07` | `UPDATE events SET occupied_seats = occupied_seats + 1 WHERE id = $1 AND status = 'published' AND occupied_seats < capacity` sob row lock + `EvalPlanQual` do PostgreSQL e constraint `capacity >= occupied_seats` garantem exatamente 5 aceitas e 25 `sold_out` em 30 requisições simultâneas (lotação 5). |
| **`F3-CA07`** | `R09` | `generateTicketCode` + `UNIQUE(code)` + retry com `SAVEPOINT` garantem código único por ingresso; `GET /my-tickets` (com `requireParticipant` e filtro `WHERE participant_id = $1`) exibe nome do evento, status em português (`pendente`, `confirmado`, `recusado`, `cancelado`, `estornado`) e código único, atualizando no recarregamento. |
| **`F3-CA08`** | `R03` | `tickets.price_cents` grava snapshot imutável de `events.price_cents` obtido no `RETURNING` do `UPDATE` atômico; edições posteriores do preço em `events` nunca modificam ingressos anteriores. |
| **`CF-01`** | `R02`, `R06` | `draft` da `F1` é recusado com `404 event_not_available` em `F3`; após `publishEvent` da `F1`, `F3` aceita compras usando `capacity` e `priceCents`. |
| **`CF-02`** | `R03`, `R05` | `F3` mantém `events.occupied_seats` sincronizado com `pending + confirmed`; `updateEvent` da `F1` rejeita `capacity < occupied_seats` (`422`) e aceita aumento, liberando novas vagas imediatamente para `F3`. |
| **`CF-03`** | `R06`, `R08`, `R09` | Integração ponta a ponta `F4 → F3` no modo padrão: `0001` confirma em 2–5s e aparece `confirmado` em `/my-tickets`; `0004` fica `pending` ocupando vaga nos primeiros 30s e passa a `declined` liberando vaga até 45s. |
| **`CF-12`** | `R06`, `R09`, `R13` | Novo participante cadastrado em `F2` compra na vitrine (`participant_id` preenchido) e vê apenas seus ingressos em `/my-tickets`; ingressos de outros participantes ou `channel = 'partner_api'` (`participant_id IS NULL`) nunca aparecem. |

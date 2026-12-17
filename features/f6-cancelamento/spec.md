# Spec — F6: Cancelamento

> **Feature:** `F6` — Cancelamento  
> **Wave:** 2 *(entregue em paralelo com `F5`, `F7` e `F8`, a partir da `main` pós-Wave 1)*  
> **Regras do PRD cobertas:** `R11` *(com efeitos diretos sobre `R02`, `R04`, `R05` e preservação de `R13`)*  
> **Critérios de aceite do PRD:** `F6-CA01`, `F6-CA02`, `F6-CA03`, `F6-CA04` + cross-feature `CF-05`, `CF-06`, `CF-13`, `CF-14`  
> **Dependências consumidas:** `D4: F1 → F6` (evento), `D5: F3 → F6` (ingressos), transversal `F2` (guarda de organizador/propriedade `R13`) e interação passiva com `F4` (gateway assíncrono)  
> **Referências:** `prd/PRD.md`, `docs/enunciado.md`, `AGENTS.md`, `src/services/events.ts`, `src/services/tickets.ts`, `src/routes/events.ts`, `src/views/events.ts`, `src/services/gateway/paymentGateway.ts`

---

## 1. Objetivo e Escopo

A feature **F6 (Cancelamento)** implementa o fluxo completo e irreversível de cancelamento de um evento publicado pelo seu organizador dono na página de gestão (`R04`, `R11`, `R13`).

Diferentemente do gancho inicial entregue pela `F1` na Wave 0 (onde `POST /organizer/events/:id/cancel` apenas alterava `events.status = 'cancelled'` porque a tabela `tickets` ainda não existia), a `F6` orquestra atomicamente **F1 (evento)** e **F3 (ingressos)** — respeitando a fronteira com **F4 (gateway)** — para garantir todas as invariantes de `R11`:

1. **Cancelamento irreversível exclusivamente para eventos `published` (`R11`, `F6-CA01`):**
   - Apenas o organizador dono do evento (`event.organizerId === session.userId`, `R13`) pode cancelar.
   - Eventos em `draft` são rejeitados (`409 invalid_status_transition`) e eventos já `cancelled` são rejeitados (`409 event_cancelled`).
   - Após cancelado, o evento entra em estado terminal irreversível: não pode ser editado (`POST /edit`, `PATCH /:id` → `409 event_cancelled`) nem republicado (`POST /publish` → `409 event_cancelled`), nem pela interface web nem por requisição direta ao backend.
2. **Remoção imediata de venda e listagem (`R02`, `R11`, `F6-CA02`):**
   - Imediatamente após o `COMMIT`, o evento desaparece da vitrine pública (`GET /`) e da listagem de eventos à venda (`listPublishedEvents()`, consumida também pela `F8` em `GET /api/partner/events`).
   - Qualquer tentativa de compra posterior — tanto pela vitrine (`POST /events/:eventId/purchase`) quanto pelo serviço do canal parceiro (`purchaseTicket` / `F8`) — é recusada com **`404`** `{"error":"event_not_available"}`.
3. **Zeramento de vagas e transição dos ingressos em até 10 segundos (`R05`, `R11`, `F6-CA03`):**
   - `events.occupied_seats` é zerado para `0` e `availableSeats` passa imediatamente a ser `0`.
   - Todos os ingressos do evento, de **ambos os canais** (`web` e `partner_api`), são transicionados atomicamente:
     - `confirmed → refunded` (rótulo UI: `estornado`);
     - `pending → cancelled` (rótulo UI: `cancelado`);
     - `declined` permanece **`declined`** (rótulo UI: `recusado`).
   - Como a transição ocorre na mesma transação ACID do cancelamento, o SLA de **até 10 segundos** da `R11` é cumprido com folga (tipicamente `< 100 ms`).
4. **Imunidade absoluta a respostas tardias do gateway (`R11`, `F6-CA04`):**
   - Se existirem ingressos `pending` aguardando decisão de cartões lentos (`0003` aprovado em 30–40s ou `0004` recusado em 30–40s), eles viram `cancelled` imediatamente no cancelamento e **permanecem `cancelled`** quando a resposta do gateway chega depois (45+ segundos), sem alterar status de nenhum ingresso nem `occupied_seats`.

### Fora de escopo da F6

- Cancelamento de ingresso individual pelo participante ou transferência de titularidade (fora do escopo do MVP).
- Estorno financeiro real em adquirente/gateway externo ou envio de e-mails/notificações.
- Implementação das rotas HTTP `/api/partner/*` (`F8`), do formulário completo de check-in (`F5`) ou do componente visual completo dos 6 indicadores do painel (`F7`) — cada uma dessas features é construída em sua própria branch da Wave 2; a `F6` garante os efeitos de estado/dados consumidos por todas elas.
- Alteração destrutiva de contratos entregues nas Waves 0 e 1 (`src/services/events.ts`, `src/services/tickets.ts`, `src/services/gateway/*`).

---

## 2. Decisões Técnicas e Arquitetura de Coordenação (`F1` + `F3` + `F4`)

### 2.1 Coordenação entre Features sem Violação de Fronteira

O grafo de dependências do PRD estabelece `D4: F1 → F6` e `D5: F3 → F6` (e **não** existe aresta direta `F4 → F6`). A arquitetura da `F6` preserva estritamente essas fronteiras:

```mermaid
sequenceDiagram
    participant Org as Organizador (POST /organizer/events/:id/cancel)
    participant Route as src/routes/events.ts
    participant F4 as F4 Gateway (app.gateway)
    participant F6 as F6 src/services/cancellation.ts
    participant F1 as F1 src/services/events.ts
    participant F3 as F3 src/services/tickets.ts
    participant DB as PostgreSQL

    Org->>Route: POST /organizer/events/:id/cancel (cookie sessão)
    Route->>Route: requireOrganizerContext (F2 / R13)
    Route->>F4: tryResolveDueCharges(app) [drena cobranças já vencidas]
    Route->>F6: cancelPublishedEvent(eventId, organizerId)
    F6->>DB: BEGIN (db.withTransaction)
    F6->>F1: cancelEvent(eventId, organizerId, client)
    F1->>DB: SELECT * FROM events WHERE id=$1 FOR UPDATE
    F1->>F1: Valida 404 / 403 (R13) / 409 cancelled / 409 draft
    F1->>DB: UPDATE events SET status='cancelled', updated_at=NOW() WHERE id=$1 RETURNING *
    F6->>F3: cancelEventTickets(eventId, client)
    F3->>DB: UPDATE tickets SET status='refunded', updated_at=NOW() WHERE event_id=$1 AND status='confirmed'
    F3->>DB: UPDATE tickets SET status='cancelled', updated_at=NOW() WHERE event_id=$1 AND status='pending'
    F3->>DB: UPDATE events SET occupied_seats=0, updated_at=NOW() WHERE id=$1
    F6->>DB: COMMIT
    F6-->>Route: { event (status:'cancelled', occupiedSeats:0, availableSeats:0), cancelledTickets, refundedTickets }
    Route-->>Org: 200 JSON ou 303 Redirect -> /organizer/events/:id

    Note over F4,DB: 30–40s depois (resposta tardia de cartão 0003/0004)
    F4->>DB: UPDATE payment_charges SET status=planned_decision WHERE decide_at <= NOW()
    F4->>F3: applyGatewayDecision(decisionEvent)
    F3->>DB: SELECT id, status, occupied_seats FROM events WHERE id=$1 FOR UPDATE
    F3->>F3: Guarda 1: event.status === 'cancelled' -> retorna false (no-op)
    Note right of F3: Guarda 2 (defesa em profundidade): UPDATE tickets ... WHERE id=$1 AND status='pending'
    F4->>DB: UPDATE payment_charges SET callback_delivered_at=NOW()
```

#### Papel exato de cada feature na coordenação

| Feature | Contrato consumido pela `F6` | Responsabilidade na fronteira |
|---|---|---|
| **F2 (Transversal)** | `organizerPrefixGuard` + `requireOrganizerContext` | Garante que visitante recebe `401` e participante recebe `403` antes de alcançar qualquer handler `/organizer/*`. |
| **F1 (`D4: F1 → F6`)** | `cancelEvent(eventId, organizerId, client)` em `src/services/events.ts`; bloqueios em `updateEvent`, `publishEvent`, `listPublishedEvents`, `computeAvailableSeats`; página de gestão em `src/views/events.ts` | Adquire o lock exclusivo na linha do evento (`FOR UPDATE`), valida existência (`404`), propriedade do organizador (`403`, `R13`) e estado atual `published` (`409` se `draft` ou `cancelled`), e executa `published → cancelled`. Depois de `cancelled`, `F1` já bloqueia automaticamente vitrine, edição e republicação. |
| **F3 (`D5: F3 → F6`)** | `cancelEventTickets(eventId, client)` e guarda de `applyGatewayDecision(decisionEvent)` em `src/services/tickets.ts`; bloqueio `status = 'published'` em `purchaseTicket` | Transiciona em lote os ingressos `confirmed → refunded` e `pending → cancelled` (ambos os canais `web` e `partner_api`), preserva `declined`, zera `events.occupied_seats = 0`, recusa novas compras com `404 event_not_available` e ignora respostas tardias do gateway. |
| **F4 (Passiva via `F3`)** | `tryResolveDueCharges(app)` (helper da `F3`) + fluxo natural do `GatewayWorker` | **A `F6` não modifica nem deleta linhas em `payment_charges`.** Cobranças já vencidas (`decide_at <= NOW()`) são drenadas antes da transação de cancelamento via `tryResolveDueCharges(app)`; cobranças ainda futuras (`decide_at > NOW()`, ex.: `0003`/`0004`) seguem o ciclo normal da `F4` e, ao vencerem 30–40s depois, são descartadas de forma idempotente por `applyGatewayDecision` (`F3`), permitindo que a `F4` grave `callback_delivered_at = NOW()` sem erro nem loop de retentativa. |

### 2.2 Decisão Crítica: Transição Síncrona na Mesma Transação ACID (Cumprindo SLA ≤ 10s sem Janela de Inconsistência)

A regra `R11` exige que a transição dos ingressos ocorra **em até 10 segundos** após o cancelamento. Em vez de criar uma fila/job assíncrono separado para cancelar ingressos — o que abriria uma janela temporal em que o evento já estaria `cancelled` enquanto ingressos ainda apareceriam como `confirmed` ou `pending` (e exigiria retries adicionais) — a `F6` executa **`cancelEvent` (`F1`) + `cancelEventTickets` (`F3`) dentro da mesma transação ACID (`db.withTransaction`)**:

- **Atomicidade total:** ou o evento passa a `cancelled`, os ingressos são transicionados (`confirmed → refunded`, `pending → cancelled`) e `occupied_seats` vai a `0` juntos no mesmo `COMMIT`, ou nada muda em caso de erro (rollback integral).
- **Latência determinística muito abaixo de 10s:** todas as operações usam índices dedicados já existentes (`events` PK e `idx_tickets_event_id_status` em `(event_id, status)`), completando em poucos milissegundos.
- **Consistência imediata para F5, F7 e F8:** no instante em que `POST /organizer/events/:id/cancel` responde, qualquer consulta subsequente a `GET /`, `GET /my-tickets`, `GET /organizer/events/:id`, check-in (`F5`), painel (`F7`) ou API de parceiros (`F8`) já enxerga o estado final coerente.

---

## 3. SQL Exato e Guardas de Estado (Blindagem contra Resposta Tardia e Concorrência)

Esta seção documenta o SQL exato e as guardas condicionais que tornam o cancelamento imune a respostas tardias do gateway e a condições de corrida com compras simultâneas.

### 3.1 Transição do Evento e dos Ingressos na Transação da `F6`

Dentro de `db.withTransaction(async (client) => { ... })`:

**Passo 1 — Lock exclusivo no evento + validação + transição `published → cancelled` (`src/services/events.ts :: cancelEvent`):**

```sql
SELECT *
  FROM events
 WHERE id = $1
   FOR UPDATE;
```

*(Valida `not_found` → 404, `organizer_id !== organizerId` → 403 `forbidden`, `status === 'cancelled'` → 409 `event_cancelled`, `status !== 'published'` → 409 `invalid_status_transition`.)*

```sql
UPDATE events
   SET status = 'cancelled',
       updated_at = NOW()
 WHERE id = $1
RETURNING *;
```

**Passo 2 — Transição condicional dos ingressos `confirmed → refunded` e `pending → cancelled` + zeramento de vagas (`src/services/tickets.ts :: cancelEventTickets`):**

```sql
-- 2a. Apenas ingressos ainda em 'confirmed' passam para 'refunded'
UPDATE tickets
   SET status = 'refunded',
       updated_at = NOW()
 WHERE event_id = $1
   AND status = 'confirmed'
RETURNING id;

-- 2b. Apenas ingressos ainda em 'pending' passam para 'cancelled'
UPDATE tickets
   SET status = 'cancelled',
       updated_at = NOW()
 WHERE event_id = $1
   AND status = 'pending'
RETURNING id;

-- 2c. Zera contador materializado de vagas ocupadas (R05)
UPDATE events
   SET occupied_seats = 0,
       updated_at = NOW()
 WHERE id = $1;
```

**Invariantes garantidas por esses comandos:**
1. **Ordem `confirmed → refunded` antes de `pending → cancelled`:** garante estruturalmente que um ingresso `pending` jamais sofre transição em cascata para `refunded`.
2. **Condição explícita no status original (`AND status = 'confirmed'` / `AND status = 'pending'`):**
   - Ingressos já `declined` **não** satisfazem nenhuma das cláusulas `WHERE` → permanecem `declined`.
   - Ingressos de ambos os canais (`channel = 'web'` e `channel = 'partner_api'`) pertencentes a `event_id = $1` são abrangidos igualmente (sem filtro de `channel` ou `participant_id`).
   - `resolved_at` dos ingressos `pending → cancelled` permanece `NULL` (pois o gateway não resolveu antes do cancelamento).
3. **Normalização do retorno em memória:** como `cancelEvent` retorna o `EventRecord` antes do passo 2c (`occupied_seats = 0`), o serviço orquestrador da `F6` retorna o `EventRecord` com `occupiedSeats: 0` e `availableSeats: 0`, espelhando exatamente o estado comitado no PostgreSQL.

### 3.2 Guarda contra Resposta Tardia do Gateway (`R11`, `F6-CA04`)

Quando uma cobrança de cartão lento (`0003` ou `0004`, atraso de 30–40s) vence após o cancelamento, a `F4` executa `applyGatewayDecision(decisionEvent)` em `src/services/tickets.ts`. A proteção opera em **duas camadas complementares** dentro da mesma transação ACID:

**Camada 1 — Lock no evento e guarda de cancelamento (`events.status = 'cancelled'`):**

```sql
SELECT id, status, occupied_seats
  FROM events
 WHERE id = $1
   FOR UPDATE;
```

Se `event.status === 'cancelled'`, `applyGatewayDecision` retorna `false` imediatamente (*no-op*), sem executar nenhum `UPDATE` em `tickets` nem em `events`.

**Camada 2 — `UPDATE` condicional no status original do ingresso (`AND status = 'pending'`):**

```sql
-- Aprovação (0001 / 0003)
UPDATE tickets
   SET status = 'confirmed',
       resolved_at = $2,
       updated_at = NOW()
 WHERE id = $1
   AND status = 'pending'
RETURNING id, event_id, status;

-- Recusa (0002 / 0004 / outros)
UPDATE tickets
   SET status = 'declined',
       resolved_at = $2,
       updated_at = NOW()
 WHERE id = $1
   AND status = 'pending'
RETURNING id, event_id, status;
```

- Somente ingressos cujo status no banco **ainda é `'pending'`** podem transicionar para `'confirmed'` ou `'declined'`.
- Para qualquer ingresso que já esteja em `'cancelled'`, `'refunded'` ou `'declined'`, o `UPDATE` afeta **`0` linhas** (`rowCount = 0`).
- Na recusa, o decremento `UPDATE events SET occupied_seats = GREATEST(0, occupied_seats - 1)` só é executado quando `rowCount === 1`, impedindo qualquer efeito colateral em `occupied_seats`.
- Ao retornar `false` sem lançar exceção, a `F4` registra `payment_charges.callback_delivered_at = NOW()` e encerra a entrega de forma limpa e idempotente.

### 3.3 Matriz de Serialização e Ausência de Deadlocks sob Concorrência

Todas as operações que tocam `events` e `tickets` adquirem o *row-level lock* de **`events(id = $1)` antes** de tocar `tickets` (ordenação canônica acíclica `events → tickets`):

| Operação concorrente com `cancelPublishedEvent` | Se a operação concorrente adquire o lock primeiro | Se `cancelPublishedEvent` adquire o lock primeiro |
|---|---|---|
| **Nova compra (`purchaseTicket` — `F3`/`F8`)** | A compra cria o ingresso `pending` e faz `COMMIT`; logo em seguida `cancelPublishedEvent` bloqueia o evento, cancela-o e `cancelEventTickets` transiciona esse ingresso recém-criado para `cancelled` e zera `occupied_seats = 0`. Zero ingresso `pending` órfão. | `cancelPublishedEvent` comita `status = 'cancelled'`; `purchaseTicket` reavalia `WHERE status = 'published'` (*EvalPlanQual* do PostgreSQL) → `rowCount = 0` → retorna `404 event_not_available`. Zero ingresso criado. |
| **Resposta do gateway (`applyGatewayDecision` — `F3`/`F4`)** | A decisão comita (`pending → confirmed` ou `pending → declined`); em seguida `cancelPublishedEvent` transiciona `confirmed → refunded` ou preserva `declined`. | `cancelPublishedEvent` comita `events.status = 'cancelled'` e `tickets.status = 'cancelled'`; `applyGatewayDecision` lê `status = 'cancelled'` (Camada 1) e ignora a decisão (`no-op`). |
| **Edição / Publicação (`updateEvent` / `publishEvent` — `F1`)** | A edição/publicação comita antes; em seguida `cancelPublishedEvent` cancela o evento publicado. | `cancelPublishedEvent` comita `status = 'cancelled'`; `updateEvent` / `publishEvent` lê `status = 'cancelled'` e lança `409 event_cancelled`. |
| **Segundo cancelamento simultâneo (`cancelPublishedEvent`)** | O primeiro cancela e transiciona os ingressos (`200` / `303`). | O segundo lê `status = 'cancelled'` sob `FOR UPDATE` e lança `409 event_cancelled`. |

---

## 4. Contrato Interno da F6, Rota HTTP e Comportamento de Interface

### 4.1 Novo Serviço Orquestrador: `src/services/cancellation.ts`

Para manter o acoplamento baixo e **minimizar conflitos de merge na Wave 2** (em paralelo com `F5`, `F7` e `F8`), a lógica de orquestração da `F6` reside em um módulo dedicado:

```ts
import * as db from "../db/pool";
import { cancelEvent, EventRecord } from "./events";
import { cancelEventTickets } from "./tickets";

export interface CancelEventResult {
  event: EventRecord;
  cancelledTickets: number;
  refundedTickets: number;
}

export async function cancelPublishedEvent(
  eventId: string,
  organizerId: string
): Promise<CancelEventResult> {
  return db.withTransaction(async (client) => {
    const cancelledEvent = await cancelEvent(eventId, organizerId, client);
    const { cancelledCount, refundedCount } = await cancelEventTickets(
      eventId,
      client
    );

    return {
      event: {
        ...cancelledEvent,
        occupiedSeats: 0,
        availableSeats: 0,
      },
      cancelledTickets: cancelledCount,
      refundedTickets: refundedCount,
    };
  });
}
```

### 4.2 Rota HTTP: `POST /organizer/events/:id/cancel` (`src/routes/events.ts`)

Alteração cirúrgica no handler já existente em `src/routes/events.ts`:

- **Middleware:** `{ preHandler: requireOrganizerContext }` (além do `organizerPrefixGuard` global da `F2`).
- **Pré-drenagem de cobranças vencidas:** executa `await tryResolveDueCharges(app)` antes de chamar `cancelPublishedEvent(id, organizer.id)` para que cobranças cujo `decide_at` já expirou sejam reconciliadas antes do cancelamento.
- **Execução:** chama `const result = await cancelPublishedEvent(id, organizer.id)`.
- **Respostas:**

| Situação | Resposta JSON (`Accept` / `Content-Type: application/json`) | Resposta HTML |
|---|---|---|
| Sucesso (`published → cancelled`) | **`200 OK`** `{ "event": { ..., "status": "cancelled", "occupiedSeats": 0, "availableSeats": 0 }, "cancelledTickets": N, "refundedTickets": M }` | **`303 See Other`** `Location: /organizer/events/:id` |
| Visitante (sem sessão) | **`401 Unauthorized`** `{"error":"unauthorized"}` | **`401 Unauthorized`** (página de erro / login) |
| Participante autenticado | **`403 Forbidden`** `{"error":"forbidden"}` | **`403 Forbidden`** (sem dados do evento) |
| Organizador não dono (`R13`) | **`403 Forbidden`** `{"error":"forbidden","message":"Acesso negado."}` | **`403 Forbidden`** (sem dados do evento) |
| Evento inexistente | **`404 Not Found`** `{"error":"not_found","message":"Evento não encontrado."}` | **`404 Not Found`** |
| Evento em `draft` | **`409 Conflict`** `{"error":"invalid_status_transition","message":"Apenas eventos publicados podem ser cancelados."}` | **`409 Conflict`** (página de gestão com `actionError`) |
| Evento já `cancelled` | **`409 Conflict`** `{"error":"event_cancelled","message":"O evento já está cancelado."}` | **`409 Conflict`** (página de gestão com `actionError`) |

> **Compatibilidade retroativa com `F1`:** o campo raiz `event` no JSON `200` mantém exatamente o formato `EventRecord` já testado pela `F1` (`status: "cancelled"`, `availableSeats: 0`), agora com `occupiedSeats: 0` fiel ao banco e acompanhado dos campos aditivos `cancelledTickets` e `refundedTickets`.

### 4.3 Comportamento da Interface Web (`src/views/events.ts` e `src/views/tickets.ts`)

1. **Página de gestão (`GET /organizer/events/:id` — `renderEventManagePage`):**
   - Quando `event.status === 'published'`: exibe a seção `#event-cancel` com aviso claro de irreversibilidade e efeito sobre os ingressos (confirmados serão estornados e pendentes cancelados) e formulário `<form method="POST" action="/organizer/events/${safeId}/cancel"><button type="submit" class="danger">Cancelar evento</button></form>`.
   - Quando `event.status === 'draft'`: `#event-cancel` não exibe botão de cancelamento (`Apenas eventos publicados podem ser cancelados.`).
   - Quando `event.status === 'cancelled'`:
     - `#event-summary` exibe badge `Cancelado`, `Vagas ocupadas: 0` e `Vagas disponíveis: 0`;
     - `#event-publish` é omitida (sem ação de republicar);
     - `#event-edit` **não** renderiza `<form>` de edição e exibe `Evento cancelado não pode ser editado nem republicado.`;
     - `#event-cancel` **não** renderiza botão de cancelar e exibe `Evento cancelado — esta ação é irreversível.`;
     - `#event-checkin` exibe literalmente `Evento cancelado` (atendendo `R10` / `CF-13`, preservando fronteira com `F5`);
     - `#event-panel` exibe `Vagas disponíveis: 0` (preservando fronteira com `F7`).
   - **Isolamento de merge na Wave 2:** a `F6` **não** altera `#event-panel` (propriedade da `F7`) nem `#event-checkin` (propriedade da `F5`), evitando conflitos desnecessários nos PRs paralelos.
2. **Vitrine pública (`GET /`):**
   - Usa `listPublishedEvents()` (`WHERE status = 'published'`), portanto o evento cancelado some imediatamente da vitrine HTML e JSON.
3. **Página "Meus ingressos" (`GET /my-tickets`):**
   - Já renderiza `TICKET_STATUS_LABELS` (`src/services/tickets.ts`): `refunded → estornado`, `cancelled → cancelado`, `declined → recusado`. Ao recarregar `/my-tickets` após o cancelamento (e novamente após 45+ segundos), o participante vê os rótulos corretos.

### 4.4 Compatibilidade com Testes Existentes da `F1` (`tests/events.test.ts`)

A suíte `tests/events.test.ts` (Wave 0) inclui um mock *in-memory* de banco (`createInMemoryDbMock`) utilizado como fallback caso o PostgreSQL não esteja acessível. Como `POST /organizer/events/:id/cancel` agora executa `cancelEventTickets` dentro da transação, o mock *in-memory* em `tests/events.test.ts` deve reconhecer os 3 comandos SQL adicionais (`UPDATE tickets SET status = 'refunded'`, `UPDATE tickets SET status = 'cancelled'` e `UPDATE events SET occupied_seats = 0`) para continuar 100% verde em qualquer modo de execução.

---

## 5. Impacto nas Fronteiras da Wave 2 (`F5`, `F7`, `F8`)

| Fronteira | Como a `F6` garante o contrato |
|---|---|
| **`F6 + F5 + F3` (`CF-13`)** | Com `events.status = 'cancelled'` e `confirmed → refunded`: `findTicketByCodeWithEvent(code)` retorna `eventCancelled: true` e `status: "refunded"`; `markTicketCheckedIn(ticketId, eventId)` exige `e.status <> 'cancelled' AND t.status = 'confirmed'` (retornando `null` e preservando `checked_in = false`); e `#event-checkin` na página de gestão já exibe literalmente `Evento cancelado`. |
| **`F6 + F7 + F3` (`CF-14`)** | Com `confirmed → refunded`, `pending → cancelled` e `occupied_seats = 0`: `getEventTicketStats(eventId)` (`src/services/tickets.ts`) retorna exatamente `confirmedCount: 0`, `pendingCount: 0`, `checkedInCount: 0`, `revenueCents: 0` (`R$ 0,00`) e `refundedCount: <qtd confirmados anteriores>` (com `availableSeats: 0` em `events` / `getEventSeatAvailability`), garantindo que estornos nunca sejam somados à receita nem à contagem de check-ins. |
| **`F6 + F8 + F1/F3` (`F6-CA02`, `CF-09`, `CF-15`)** | `listPublishedEvents()` exclui automaticamente `status = 'cancelled'`; `purchaseTicket({ channel: "partner_api", ... })` retorna `PurchaseDomainError("event_not_available", 404)`; e `cancelEventTickets` transiciona ingressos `channel = 'partner_api'` exatamente como ingressos `channel = 'web'`. |

---

## 6. Organização dos Arquivos da F6

```text
src/
  services/
    cancellation.ts             # Novo: orquestrador transacional cancelPublishedEvent (F1 + F3)
  routes/
    events.ts                   # Alteração cirúrgica em POST /organizer/events/:id/cancel
  views/
    events.ts                   # Ajuste opcional mínimo apenas no texto informativo de #event-cancel

tests/
  events.test.ts                # Ajuste mínimo no mock in-memory para aceitar SQL de cancelEventTickets
  cancellation.test.ts          # Novo: suíte unitária + integração + concorrência + resposta tardia (F6-CA01..CA04, CF-05, CF-06, CF-13, CF-14)
```

> **Nenhuma nova migração SQL é necessária:** o schema existente (`events.status`, `events.occupied_seats`, `tickets.status`, `idx_tickets_event_id_status`, `payment_charges`) já suporta integralmente todas as operações da `F6`.

---

## 7. Rastreabilidade com o PRD

| Critério do PRD | Regra(s) | Como esta spec atende |
|---|---|---|
| **`F6-CA01`** | `R11` *(+ `R13`)* | `POST /organizer/events/:id/cancel` (protegido por `requireOrganizerContext` + propriedade em `cancelEvent`) cancela apenas evento `published` via `cancelPublishedEvent`; após `cancelled`, `updateEvent` (`POST /edit`, `PATCH /:id`) e `publishEvent` (`POST /publish`) retornam `409 event_cancelled`, e a página de gestão oculta os formulários de edição, publicação e cancelamento. |
| **`F6-CA02`** | `R02`, `R11` | Imediatamente após o `COMMIT`, `events.status = 'cancelled'` remove o evento de `listPublishedEvents()` (vitrine `GET /` e listagem da API `F8`) e faz `purchaseTicket` (vitrine e canal `partner_api`) retornar `404` com `{"error":"event_not_available"}`. |
| **`F6-CA03`** | `R05`, `R11` | Na mesma transação ACID (`< 100 ms`, muito abaixo de 10s), `cancelEventTickets` transiciona todos os ingressos `confirmed → refunded` (`estornado`) e `pending → cancelled` (`cancelado`) de ambos os canais (`web` e `partner_api`), preserva `declined` intacto e zera `events.occupied_seats = 0` (`availableSeats = 0`). |
| **`F6-CA04`** | `R11` | Ingressos `pending` de cartões lentos (`0003` ou `0004`, 30–40s) passam a `cancelled` imediatamente no cancelamento; quando o gateway entrega a decisão tardia após 30–40s (verificado em 45+ segundos), `applyGatewayDecision` bloqueia a mutação em duas camadas (`events.status === 'cancelled'` e `WHERE id = $1 AND status = 'pending'`), mantendo o ingresso permanentemente `cancelled`. |
| **`CF-05`** | `R02`, `R04`, `R11` | Cancelar evento publicado de `F1` via `F6` na página de gestão remove imediatamente o evento da vitrine de `F1` e bloqueia edição e republicação em `F1`. |
| **`CF-06`** | `R05`, `R08`, `R11` | Cancelar via `F6` um evento com ingressos `confirmed` e `pending` (inclusive `0003`/`0004`) de `F3` transiciona em `< 10s` para `refunded`/`cancelled` com `availableSeats = 0` e mantém `cancelled` após 45s no banco e em `GET /my-tickets`. |
| **`CF-13`** | `R10`, `R11` | Após cancelar evento com ingresso confirmado `C6` (agora `refunded`), a página de gestão exibe literalmente `Evento cancelado` na seção de check-in e `markTicketCheckedIn` (`F3`) impede qualquer check-in (`checked_in` permanece `false`). |
| **`CF-14`** | `R05`, `R11`, `R12` | Após cancelar evento com 1 ingresso `confirmed` e 1 `pending`, `getEventTicketStats` + `getEventSeatAvailability` refletem imediatamente `Confirmados: 0`, `Pendentes: 0`, `Check-ins: 0`, `Vagas disponíveis: 0`, `Receita: R$ 0,00` (`revenueCents: 0`) e `Estornados: 1`. |

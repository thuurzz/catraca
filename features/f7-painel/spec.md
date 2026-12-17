# Spec — F7: Painel

> **Feature:** `F7` — Painel  
> **Wave:** 2 *(entregue em paralelo com `F5`, `F6` e `F8`, sobre a `main` pós-Wave 1)*  
> **Regras do PRD cobertas:** `R12` *(com interseção direta em `R03`, `R04`, `R05`, `R10`, `R11` e `R13`)*  
> **Critérios de aceite do PRD:** `F7-CA01`, `F7-CA02`, `F7-CA03`, `F7-CA04` + cross-feature `CF-07`, `CF-08`, `CF-14`  
> **Dependências consumidas:** `D6: F1 → F7` (evento e página de gestão), `D7: F3 → F7` (ingressos consolidados com `status`, `checked_in` e snapshot `price_cents`), transversal `F2` (autenticação e isolamento `R13`)  
> **Dependências providas:** *(nenhuma — feature folha terminal da Wave 2)*  
> **Referências:** [prd/PRD.md](file:///home/hermes/catraca/prd/PRD.md), [docs/enunciado.md](file:///home/hermes/catraca/docs/enunciado.md), [AGENTS.md](file:///home/hermes/catraca/AGENTS.md), [src/services/events.ts](file:///home/hermes/catraca/src/services/events.ts), [src/services/tickets.ts](file:///home/hermes/catraca/src/services/tickets.ts)

---

## 1. Objetivo e Escopo

A feature **F7 (Painel)** implementa o cálculo consolidado e a exibição dos **6 indicadores oficiais** na página de gestão de cada evento (`GET /organizer/events/:id`, provida por `F1` conforme `R04`), contabilizando com total paridade as compras efetuadas pela **vitrine web** (`channel = 'web'`) e pela **API de parceiros** (`channel = 'partner_api'`), sempre sob a proteção de acesso e isolamento entre organizadores da `F2` (`R13`).

O foco central de correção da `F7` — motivado diretamente pela falha histórica descrita no brief ([docs/enunciado.md](file:///home/hermes/catraca/docs/enunciado.md)) — é garantir dois invariantes financeiros e operacionais que costumam quebrar na fronteira entre features:

1. **Estorno nunca é receita:** apenas ingressos com `status = 'confirmed'` entram na soma de **Receita**. Ingressos `pending`, `declined`, `cancelled` e **`refunded`** nunca são somados à receita (`F7-CA04`, `CF-14`, `R12`).
2. **Receita baseada no preço vigente em cada compra (snapshot):** a soma usa exclusivamente o valor inteiro `tickets.price_cents` gravado por `F3` no momento de cada compra (`R03`, `F3-CA08`), nunca multiplicando `events.price_cents` pela quantidade de confirmados (`F7-CA03`, `CF-08`, `R12`).

### Fora de escopo da F7

- Atualização em tempo real na interface (WebSockets, SSE ou *polling* no cliente) — recarregar a página de gestão é suficiente (`prd/PRD.md` §9).
- Alterações de schema SQL ou novas migrações (as tabelas `events` e `tickets` e o índice `idx_tickets_event_id_status` já existem em `001_create_events.sql` e `003_f3_tickets.sql`).
- Ações de check-in (`F5`), execução do cancelamento em lote de ingressos (`F6`) ou rotas `/api/partner/*` (`F8`).
- Gráficos interativos, exportação CSV, filtros por período/canal ou relatórios consolidados multi-evento.
- Modificação unilateral dos contratos providos por `F1`, `F2` ou `F3` (*regra de ouro do handoff*).

---

## 2. Contratos Consumidos (`D6`, `D7` e transversal `F2`)

A `F7` **consome** exclusivamente artefatos já implementados na Wave 0 (`F1`, `F2`) e na Wave 1 (`F3`):

| Origem | Artefato / Contrato consumido | Uso na `F7` |
|---|---|---|
| **`D6: F1 → F7`** | `EventRecord` (`id`, `organizerId`, `capacity`, `status`, `priceCents`, `occupiedSeats`, `availableSeats`) e `getOrganizerEventById(eventId, organizerId, client?)` em [src/services/events.ts](file:///home/hermes/catraca/src/services/events.ts) | Obtém `capacity` e `status` do evento (incluindo detecção de `status === 'cancelled'` para zerar vagas disponíveis conforme `R05`) e valida existência (`404`) e propriedade (`403`). |
| **`D6: F1 → F7`** | `formatPriceCents(priceCents: number): string` em [src/services/events.ts](file:///home/hermes/catraca/src/services/events.ts) | Formata a receita em centavos no padrão brasileiro com aritmética inteira (`R$ 0,00`, `R$ 350,00`, `R$ 1.250,00`), sem erros de ponto flutuante. |
| **`D6: F1 → F7`** | Rota `GET /organizer/events/:id` ([src/routes/events.ts](file:///home/hermes/catraca/src/routes/events.ts)) e template `renderEventManagePage` com `<section id="event-panel">` ([src/views/events.ts](file:///home/hermes/catraca/src/views/events.ts)) | Hospeda o painel na página de gestão do evento (`R04`), tanto na renderização HTML SSR quanto na resposta JSON (`Accept: application/json`). |
| **`D7: F3 → F7`** | `getEventTicketStats(eventId, client?)` e tipo `EventTicketStats` em [src/services/tickets.ts](file:///home/hermes/catraca/src/services/tickets.ts) | Executa a agregação SQL sobre `tickets` consolidando os canais `web` e `partner_api`, retornando contagens por status, check-ins de confirmados e soma de `price_cents` dos confirmados. |
| **`D7: F3 → F7`** | `computeSeatSummary({ status, capacity, pendingCount, confirmedCount })` em [src/services/tickets.ts](file:///home/hermes/catraca/src/services/tickets.ts) | Calcula `availableSeats` conforme a fórmula canônica de `R05` (`0` se cancelado; `Math.max(0, capacity - (pendingCount + confirmedCount))` caso contrário). |
| **`D7: F3 → F7`** | `tryResolveDueCharges(app)` em [src/routes/tickets.ts](file:///home/hermes/catraca/src/routes/tickets.ts) | Já invocado em `GET /organizer/events/:id` antes da leitura; assegura que decisões vencidas do gateway tenham sido reconciliadas antes de calcular os 6 indicadores. |
| **Transversal `F2`** | `organizerPrefixGuard` ([src/middleware/auth.ts](file:///home/hermes/catraca/src/middleware/auth.ts)) e `requireOrganizerContext` ([src/middleware/organizerContext.ts](file:///home/hermes/catraca/src/middleware/organizerContext.ts)) | Bloqueia visitantes (`302 /login` ou `401`) e participantes (`403`) em todo o prefixo `/organizer/*`, e somado a `getOrganizerEventById` impede que Organizador B acesse o painel de um evento do Organizador A (`R13`, `CF-11`). |

---

## 3. Os 6 Indicadores do Painel (`R12`) e Cálculo via SQL

Conforme `R12` ([docs/enunciado.md](file:///home/hermes/catraca/docs/enunciado.md) e [prd/PRD.md](file:///home/hermes/catraca/prd/PRD.md)), o painel exibe **exatamente 6 números**, calculados em tempo de consulta (ao carregar ou recarregar a página de gestão) a partir de todos os ingressos do evento, sem distinção entre compras da vitrine (`web`) e compras da API de parceiros (`partner_api`).

### 3.1 Definição Exata dos 6 Números

| # | Rótulo literal (UI) | Campo JSON (`panel.*`) | Definição exata (`R12`) | Expressão SQL / Cálculo | O que entra / O que NÃO entra |
|---|---|---|---|---|---|
| **1** | **Confirmados** | `confirmed` (`number`) | Ingressos com status `confirmed`, **inclusive** os que já passaram pelo check-in | `COUNT(*) FILTER (WHERE status = 'confirmed')::int` | **Entra:** `confirmed` com `checked_in = FALSE` e `confirmed` com `checked_in = TRUE`. **Não entra:** `pending`, `declined`, `cancelled`, `refunded`. |
| **2** | **Pendentes** | `pending` (`number`) | Ingressos com status `pending` (aguardando resposta do gateway) | `COUNT(*) FILTER (WHERE status = 'pending')::int` | **Entra:** todos os `pending` (`web` e `partner_api`, cartões rápidos ou lentos). **Não entra:** qualquer outro status. |
| **3** | **Check-ins** | `checkIns` (`number`) | Ingressos `confirmed` que já passaram pelo check-in (`checked_in = TRUE`) | `COUNT(*) FILTER (WHERE status = 'confirmed' AND checked_in = TRUE)::int` | **Entra:** apenas `confirmed` com `checked_in = TRUE`. **Não entra:** ingressos que passaram a `refunded` após cancelamento do evento (mesmo que `checked_in` tenha sido `TRUE` antes do cancelamento). |
| **4** | **Vagas disponíveis** | `availableSeats` (`number`) | Conforme `R05`: `lotação − (pendentes + confirmados)`; em evento cancelado, exatamente `0` | `event.status === 'cancelled' ? 0 : Math.max(0, event.capacity - (pending + confirmed))` *(via `computeSeatSummary`)* | **Subtrai da lotação:** apenas `pending` e `confirmed`. **Não subtrai:** `declined`, `cancelled`, `refunded`. Em evento `cancelled`, sempre `0`. |
| **5** | **Receita** | `revenueCents` (`number`) e `revenueFormatted` (`string`) | Soma do `price_cents` (snapshot do preço vigente no momento de cada compra) apenas dos ingressos `confirmed`, formatada em reais (`R$ X,XX`) | `COALESCE(SUM(price_cents) FILTER (WHERE status = 'confirmed'), 0)::bigint` + `formatPriceCents(revenueCents)` | **Entra:** `tickets.price_cents` exclusivamente dos ingressos `confirmed` (com ou sem check-in). **NUNCA entra:** `pending`, `declined`, `cancelled` e **`refunded`** (estorno NÃO é receita!). |
| **6** | **Estornados** | `refunded` (`number`) | Ingressos com status `refunded` | `COUNT(*) FILTER (WHERE status = 'refunded')::int` | **Entra:** exclusivamente `refunded` (eram `confirmed` quando o evento foi cancelado). **Não entra:** `cancelled` (eram `pending` no cancelamento) nem `declined` (recusados pelo gateway). |

### 3.2 Query SQL Canônica de Agregação

A agregação sobre a tabela `tickets` já é provida por `getEventTicketStats(eventId, client?)` em [src/services/tickets.ts](file:///home/hermes/catraca/src/services/tickets.ts#L759-L799), aproveitando diretamente o índice composto `idx_tickets_event_id_status ON tickets (event_id, status)`:

```sql
SELECT COUNT(*) FILTER (WHERE status = 'confirmed')::int AS confirmed_count,
       COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count,
       COUNT(*) FILTER (WHERE status = 'confirmed' AND checked_in = TRUE)::int AS checked_in_count,
       COUNT(*) FILTER (WHERE status = 'declined')::int AS declined_count,
       COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled_count,
       COUNT(*) FILTER (WHERE status = 'refunded')::int AS refunded_count,
       COALESCE(SUM(price_cents) FILTER (WHERE status = 'confirmed'), 0)::bigint AS revenue_cents
  FROM tickets
 WHERE event_id = $1;
```

#### Decisões técnicas críticas sobre o SQL e a agregação

1. **Paridade entre canais (`web` + `partner_api`):** a cláusula `WHERE` filtra **exclusivamente** por `event_id = $1`, sem nenhum filtro por `channel` ou `participant_id`. Assim, uma compra feita pela vitrine (`channel = 'web'`, `participant_id` preenchido) e uma compra feita pela API de parceiros (`channel = 'partner_api'`, `participant_id IS NULL`) têm tratamento 100% idêntico nos 6 números (`F7-CA01`, `CF-08`, `CF-15`).
2. **Prevenção definitiva do bug de estorno como receita (`F7-CA04`, `CF-14`):** `SUM(price_cents) FILTER (WHERE status = 'confirmed')` exclui na própria cláusula `FILTER` do PostgreSQL todos os status não confirmados (`pending`, `declined`, `cancelled`, `refunded`). Quando o evento é cancelado e um ingresso `confirmed` transiciona para `refunded`, ele sai imediatamente de `confirmed_count`, de `checked_in_count` e de `revenue_cents`, e passa a somar em `refunded_count`.
3. **Prevenção definitiva do bug de recálculo retrospectivo de preço (`F7-CA03`, `CF-08`):** a coluna somada é `tickets.price_cents` (snapshot imutável gravado por `F3` no momento da compra), nunca `events.price_cents`. Se 2 ingressos forem confirmados a `10000` (R$ 100,00), o organizador alterar o evento para `15000` (R$ 150,00) e 1 terceiro ingresso for confirmado a `15000`, `SUM(price_cents) FILTER (WHERE status = 'confirmed')` resulta exatamente em `35000` (`R$ 350,00`), nunca `45000` nem `30000`.
4. **Aritmética exata em centavos (`BIGINT`):** `COALESCE(..., 0)::bigint` garante retorno `0` quando não há ingressos confirmados (evitando `NULL`) e evita qualquer erro de precisão de ponto flutuante (IEEE 754) na soma monetária; `Number(row.revenue_cents)` é exato até `Number.MAX_SAFE_INTEGER` (mais de R$ 90 trilhões).
5. **Consistência entre `Vagas disponíveis`, `Confirmados` e `Pendentes` sob um único snapshot:** `Vagas disponíveis` é derivado via `computeSeatSummary({ status: event.status, capacity: event.capacity, pendingCount: stats.pendingCount, confirmedCount: stats.confirmedCount })` sob uma transação `REPEATABLE READ READ ONLY` que lê `events` e `tickets` no **mesmo snapshot MVCC** do PostgreSQL. Isso garante o invariante matemático:
   - Em evento `draft` ou `published`: `panel.confirmed + panel.pending + panel.availableSeats === event.capacity` (sem divergência momentânea mesmo se houver compras ou recusas simultâneas durante o carregamento da página).
   - Em evento `cancelled`: `panel.availableSeats === 0` independentemente de `event.capacity`.
6. **Check-in não reduz `Confirmados`, mas cancelamento zera `Check-ins`:**
   - Quando um ingresso `confirmed` passa no check-in (`checked_in: FALSE → TRUE`), `status` continua `'confirmed'`; logo `confirmed_count` permanece inalterado e `checked_in_count` aumenta em `+1` (`F7-CA02`, `CF-08`).
   - Quando um evento é cancelado e um ingresso `confirmed` (mesmo com `checked_in = TRUE`) transiciona para `refunded`, a condição `status = 'confirmed' AND checked_in = TRUE` deixa de ser satisfeita; logo `checked_in_count` passa a `0`, satisfazendo rigorosamente `F7-CA04` e `CF-14`.

### 3.3 Tabela de Transições Esperadas nos 6 Indicadores

Exemplo ilustrativo para um evento publicado com lotação inicial `2` e preço inicial `R$ 100,00` (espelhando o Fluxo do Avaliador):

| Momento / Operação | Confirmados | Pendentes | Check-ins | Vagas disponíveis | Receita | Estornados |
|---|---:|---:|---:|---:|---:|---:|
| Evento recém-criado (`draft`, cap `2`, R$ 100) ou recém-publicado (`published`) | 0 | 0 | 0 | 2 | R$ 0,00 | 0 |
| Compra #1 (vitrine, `0001`, R$ 100) — imediato (`pending`) | 0 | 1 | 0 | 1 | R$ 0,00 | 0 |
| Compra #1 aprovada pelo gateway (`confirmed`) | 1 | 0 | 0 | 1 | R$ 100,00 | 0 |
| Compra #2 (API, `0004`, R$ 100) — imediato (`pending`, lento) | 1 | 1 | 0 | 0 | R$ 100,00 | 0 |
| Compra #2 recusada pelo gateway após 30–40s (`declined`) | 1 | 0 | 0 | 1 | R$ 100,00 | 0 |
| Compra #3 (API, `0001`, R$ 100) confirmada (`confirmed`) | 2 | 0 | 0 | 0 | R$ 200,00 | 0 |
| Edição do evento: preço → R$ 150,00 e lotação → `3` (`CF-07`) | 2 | 0 | 0 | 1 | R$ 200,00 | 0 |
| Compra #4 (API, `0001`, R$ 150) confirmada (`confirmed`, `CF-08`) | 3 | 0 | 0 | 0 | R$ 350,00 | 0 |
| Check-in do ingresso #1 (`checked_in = TRUE`, `CF-08`) | 3 | 0 | 1 | 0 | R$ 350,00 | 0 |
| Evento separado (`cap = 5`, R$ 50) com 1 `confirmed` + 1 `pending`, antes de cancelar | 1 | 1 | 0 | 3 | R$ 50,00 | 0 |
| Mesmo evento após cancelamento e transição (`1 refunded`, `1 cancelled`, `CF-14`) | 0 | 0 | 0 | 0 | R$ 0,00 | 1 |

---

## 4. Arquitetura do Serviço de Painel (`src/services/panel.ts`)

Para manter baixo acoplamento e evitar conflitos de merge com `F5`, `F6` e `F8` durante a Wave 2 paralela, toda a lógica da `F7` fica isolada em **`src/services/panel.ts`**.

### 4.1 Tipos Públicos

```ts
export interface EventPanelMetrics {
  confirmed: number;
  pending: number;
  checkIns: number;
  availableSeats: number;
  revenueCents: number;
  revenueFormatted: string;
  refunded: number;
}

export interface OrganizerEventWithPanel {
  event: EventRecord;
  panel: EventPanelMetrics;
}
```

### 4.2 Funções Exportadas

1. **`buildEventPanel(event: Pick<EventRecord, "status" | "capacity">, stats: EventTicketStats): EventPanelMetrics`** *(função pura)*
   - Calcula `seatSummary = computeSeatSummary({ status: event.status, capacity: event.capacity, pendingCount: stats.pendingCount, confirmedCount: stats.confirmedCount })`.
   - Retorna:
     ```ts
     {
       confirmed: stats.confirmedCount,
       pending: stats.pendingCount,
       checkIns: stats.checkedInCount,
       availableSeats: seatSummary.availableSeats,
       revenueCents: stats.revenueCents,
       revenueFormatted: formatPriceCents(stats.revenueCents),
       refunded: stats.refundedCount,
     }
     ```
2. **`getEventPanel(event: Pick<EventRecord, "id" | "status" | "capacity">, client?: PoolClient): Promise<EventPanelMetrics>`**
   - Chama `getEventTicketStats(event.id, client)` (de `src/services/tickets.ts`).
   - Retorna `buildEventPanel(event, stats)`.
   - Útil para re-renders de erro (`422` / `409`) na página de gestão quando o `event` já foi carregado, e para consumo direto em testes ou outros módulos.
3. **`getOrganizerEventWithPanel(eventId: string, organizerId: string): Promise<OrganizerEventWithPanel>`**
   - Executa em transação de leitura com snapshot consistente no PostgreSQL:
     ```ts
     return db.withTransaction(async (client) => {
       await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
       const event = await getOrganizerEventById(eventId, organizerId, client);
       const stats = await getEventTicketStats(event.id, client);
       const panel = buildEventPanel(event, stats);
       const occupiedSeats =
         event.status === "cancelled" ? 0 : stats.pendingCount + stats.confirmedCount;

       return {
         event: {
           ...event,
           occupiedSeats,
           availableSeats: panel.availableSeats,
         },
         panel,
       };
     });
     ```
   - **Nota sobre `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`:**
     - Em PostgreSQL real, `db.withTransaction` executa `BEGIN` antes do callback; `SET TRANSACTION ...` como primeira instrução após `BEGIN` é válida e fixa um único snapshot MVCC para `SELECT * FROM events` e `SELECT ... FROM tickets`.
     - No mock in-memory legado de `tests/events.test.ts` (usado apenas quando PostgreSQL não está acessível), o mock deve aceitar `SET TRANSACTION ...` como *no-op* e responder à consulta de agregação em `tickets` com zeros (ver Seção 6), preservando 100% da suíte da Wave 0.

---

## 5. Integração na Página de Gestão (HTTP e SSR)

### 5.1 Rota `GET /organizer/events/:id` ([src/routes/events.ts](file:///home/hermes/catraca/src/routes/events.ts))

Fluxo exato da rota:

1. **Guarda transversal `F2` (`R13`):**
   - `organizerPrefixGuard` (`onRequest` global em `src/app.ts`) + `requireOrganizerContext` (`preHandler` da rota): bloqueia visitante (`302 /login` em HTML ou `401` em JSON) e participante (`403`).
2. **Reconciliação preguiçosa do gateway (`F3` / `F4`):**
   - Executa `await tryResolveDueCharges(app)` antes da leitura do banco, garantindo que compras cujo atraso do gateway (2–5s ou 30–40s) já venceu sejam refletidas imediatamente ao recarregar a página.
3. **Leitura atômica e checagem de propriedade (`R13`):**
   - Chama `const { event, panel } = await getOrganizerEventWithPanel(id, organizer.id)`.
   - Se o evento não existir → `EventDomainError("not_found", 404)`.
   - Se `event.organizerId !== organizer.id` (ex.: Organizador B tentando acessar URL do Organizador A) → `EventDomainError("forbidden", 403)`, sem expor nome, ingressos nem números do painel (`CF-11`).
4. **Resposta JSON (`Accept: application/json` ou `Content-Type: application/json`):**
   - HTTP **`200`** preservando integralmente os campos existentes da `F1` (`event`, `manageUrl`) e adicionando `panel`:
     ```json
     {
       "event": {
         "id": "evt_8f2k9a1b2c3d",
         "organizerId": "acc_orga",
         "name": "Jazz no Porão",
         "startsAt": "2027-01-16T00:00:00.000Z",
         "location": "Rua Augusta, 120",
         "capacity": 3,
         "priceCents": 15000,
         "status": "published",
         "occupiedSeats": 3,
         "availableSeats": 0,
         "createdAt": "...",
         "updatedAt": "..."
       },
       "manageUrl": "/organizer/events/evt_8f2k9a1b2c3d",
       "panel": {
         "confirmed": 3,
         "pending": 0,
         "checkIns": 1,
         "availableSeats": 0,
         "revenueCents": 35000,
         "revenueFormatted": "R$ 350,00",
         "refunded": 0
       }
     }
     ```
5. **Resposta HTML (`text/html; charset=utf-8`):**
   - HTTP **`200`** renderizando `renderEventManagePage(event, { auth: request.auth, panel })`.
6. **Consistência nos re-renders de erro HTML (`422` / `409`):**
   - Nas rotas `POST /organizer/events/:id/edit`, `PATCH /organizer/events/:id`, `POST /organizer/events/:id/publish` e `POST /organizer/events/:id/cancel` em [src/routes/events.ts](file:///home/hermes/catraca/src/routes/events.ts), quando há erro de validação/transição no fluxo HTML e a página de gestão é re-renderizada com banner de erro, também é passado `panel: await getEventPanel(event)` para `renderEventManagePage`, evitando que o painel exiba zeros falsos após um erro de edição.

### 5.2 Componente HTML SSR do Painel ([src/views/panel.ts](file:///home/hermes/catraca/src/views/panel.ts))

A renderização da seção `#event-panel` fica isolada em **`src/views/panel.ts`** (`renderEventPanelSection(panel: EventPanelMetrics): string`) e é invocada por `renderEventManagePage` em [src/views/events.ts](file:///home/hermes/catraca/src/views/events.ts).

#### Estrutura HTML obrigatória

```html
<section id="event-panel" class="panel" aria-labelledby="event-panel-title">
  <h2 id="event-panel-title">Painel do evento</h2>
  <dl class="panel-metrics">
    <div class="metric-card" data-metric="confirmed" data-value="3">
      <dt>Confirmados</dt>
      <dd>3</dd>
    </div>
    <div class="metric-card" data-metric="pending" data-value="0">
      <dt>Pendentes</dt>
      <dd>0</dd>
    </div>
    <div class="metric-card" data-metric="checkins" data-value="1">
      <dt>Check-ins</dt>
      <dd>1</dd>
    </div>
    <div class="metric-card" data-metric="available-seats" data-value="0">
      <dt>Vagas disponíveis</dt>
      <dd>0</dd>
    </div>
    <div class="metric-card" data-metric="revenue" data-value="35000">
      <dt>Receita</dt>
      <dd>R$ 350,00</dd>
    </div>
    <div class="metric-card" data-metric="refunded" data-value="0">
      <dt>Estornados</dt>
      <dd>0</dd>
    </div>
  </dl>
</section>
```

#### Requisitos da visualização HTML

1. **Rótulos literais exatos** (alinhados a `R12` e ao Fluxo do Avaliador):
   - `Confirmados`
   - `Pendentes`
   - `Check-ins`
   - `Vagas disponíveis`
   - `Receita`
   - `Estornados`
2. **Atributos semânticos estáveis (`data-metric` e `data-value`):** facilitam verificação determinística via testes automatizados e `curl`/`grep`, sem acoplamento a classes visuais.
3. **Escape HTML:** todos os valores textuais formatados (como `panel.revenueFormatted`) passam por `escapeHtml(...)` de [src/views/layout.ts](file:///home/hermes/catraca/src/views/layout.ts).
4. **Retrocompatibilidade de `renderEventManagePage(event, options?)`:** o campo `panel?: EventPanelMetrics` em `options` é **opcional**. Caso algum chamador legado (ex.: teste unitário da `F1`) chame `renderEventManagePage(event)` sem `panel`, a view constrói um fallback seguro com `confirmed: 0`, `pending: 0`, `checkIns: 0`, `availableSeats: event.availableSeats`, `revenueCents: 0`, `revenueFormatted: formatPriceCents(0)` e `refunded: 0`, preservando todos os testes já aprovados da Wave 0.
5. **Estilos CSS leves:** adicionar apenas classes `.panel-metrics`, `.metric-card`, `.metric-card dt`, `.metric-card dd` em [src/views/layout.ts](file:///home/hermes/catraca/src/views/layout.ts) sem alterar seletores existentes.

---

## 6. Isolamento para Wave 2 Paralela e Compatibilidade com Testes Legados

Como `F5`, `F6`, `F7` e `F8` serão implementadas simultaneamente em worktrees separados a partir da `main` pós-Wave 1:

| Arquivo | Tipo de mudança na `F7` | Risco de conflito na Wave 2 | Mitigação |
|---|---|---|---|
| `src/services/panel.ts` | **Novo** | Nenhum | Lógica de domínio e agregação 100% isolada. |
| `src/views/panel.ts` | **Novo** | Nenhum | Template HTML da seção `#event-panel` 100% isolado. |
| `tests/panel.unit.test.ts` | **Novo** | Nenhum | Suíte unitária dedicada da `F7`. |
| `tests/panel.integration.test.ts` | **Novo** | Nenhum | Suíte de integração dedicada da `F7`. |
| `src/views/events.ts` | Cirúrgica (~10 linhas) | Baixo (`F5` mexe em `#event-checkin`; `F6` mexe em `#event-cancel`) | `F7` altera **apenas** a assinatura `options.panel?` e o bloco `panelSection`, sem tocar em `publishSection`, `editSection`, `cancelSection` nem `checkinSection`. |
| `src/routes/events.ts` | Cirúrgica (~15 linhas) | Baixo (`F6` altera o handler `POST /:id/cancel`) | `F7` altera `GET /organizer/events/:id` e usa um helper local mínimo para passar `panel` nos re-renders de erro HTML, mantendo o miolo de `POST /cancel` intocado para `F6`. |
| `src/views/layout.ts` | Aditiva (~20 linhas CSS) | Mínimo | Apenas anexa as classes `.panel-metrics` / `.metric-card` ao final do `<style>`. |
| `tests/events.test.ts` | Aditiva (~15 linhas no mock in-memory) | Mínimo | Ensina o `createInMemoryDbMock()` a aceitar `SET TRANSACTION ...` e `SELECT COUNT(*) FILTER ... FROM tickets`, para que `npm test` não falhe quando rodado sem PostgreSQL ativo. |

---

## 7. Estratégia de Testes Automatizados (Vitest)

1. **Testes unitários (`tests/panel.unit.test.ts` — sem dependência de banco):**
   - `buildEventPanel` com evento `draft`/`published` sem ingressos → tudo `0`, `availableSeats = capacity`, `revenueFormatted = "R$ 0,00"`.
   - `buildEventPanel` com ingressos mistos (`confirmed`, `pending`, `checkedIn`, `declined`, `cancelled`, `refunded`) → valida todas as 6 fórmulas e garante que `declined`, `cancelled` e `refunded` não alteram `availableSeats` nem `revenueCents`.
   - `buildEventPanel` com `checkedInCount = confirmedCount` → `confirmed` permanece igual ao total de confirmados (check-in não reduz `Confirmados`).
   - `buildEventPanel` em evento `cancelled` → `availableSeats` é sempre `0` mesmo quando `capacity > 0` e `occupied = 0`.
   - Formatação monetária de `revenueFormatted` (`0` → `R$ 0,00`, `10000` → `R$ 100,00`, `35000` → `R$ 350,00`, `123456` → `R$ 1.234,56`).
   - `renderEventPanelSection` renderiza os 6 rótulos literais (`Confirmados`, `Pendentes`, `Check-ins`, `Vagas disponíveis`, `Receita`, `Estornados`), seus valores e atributos `data-metric`.
2. **Testes de integração (`tests/panel.integration.test.ts` — Fastify + PostgreSQL real + gateway determinístico):**
   - **Ciclo completo de compras (`F7-CA01`, `F7-CA02`):** compra nova (`pending`) incrementa `Pendentes` e reduz `Vagas disponíveis` mantendo `Receita: R$ 0,00`; aprovação move para `Confirmados` e soma `Receita`; recusa reduz `Pendentes`, libera `Vagas disponíveis` e mantém `Receita` e `Estornados` inalterados.
   - **Snapshot de preço + paridade de canais + edição de lotação (`F7-CA01`, `F7-CA03`, `CF-07`, `CF-08`):** 1 compra via vitrine (`channel = 'web'`) + 1 compra via serviço `purchaseTicket({ channel: 'partner_api', ... })` a R$ 100,00 → edição do evento para R$ 150,00 e lotação `3` → conferência imediata de `Vagas disponíveis: 1` e `Receita: R$ 200,00` → 1 compra a R$ 150,00 confirmada → painel exibe `Confirmados: 3`, `Pendentes: 0`, `Check-ins: 0`, `Vagas disponíveis: 0`, `Receita: R$ 350,00`, `Estornados: 0` (em HTML e JSON).
   - **Check-in (`F7-CA02`, `CF-08`):** após `markTicketCheckedIn(ticketId, eventId)`, painel exibe `Check-ins: 1` e mantém `Confirmados: 3` e `Receita: R$ 350,00`.
   - **Evento cancelado e estorno ≠ receita (`F7-CA04`, `CF-07`, `CF-14`):** evento com lotação `5`, preço `R$ 50,00`, 1 ingresso `confirmed` (inclusive testando com `checked_in = TRUE`), 1 ingresso `pending` e 1 ingresso `declined`; após `cancelEvent` + `cancelEventTickets`, painel exibe exatamente `Confirmados: 0`, `Pendentes: 0`, `Check-ins: 0`, `Vagas disponíveis: 0`, `Receita: R$ 0,00`, `Estornados: 1`.
   - **Exclusão de estorno na receita em evento ativo (`F7-CA04`, `R12`):** mesmo se coexistirem ingressos `confirmed` e `refunded` no mesmo evento, `Receita` soma exclusivamente os `confirmed`.
   - **Isolamento de acesso (`R13`, `CF-11`):** Organizador B, Participante e Visitante recebem `403` / `302` (ou `401` em JSON) em `GET /organizer/events/:id` sem qualquer vazamento de números do painel.

---

## 8. Rastreabilidade (`prd/PRD.md` → Spec `F7`)

| Critério / Regra do PRD | Seção desta Spec |
|---|---|
| `R12` (6 números consolidados na página de gestão) | §3.1, §3.2, §4, §5 |
| `R03` (mudança de preço não altera compras anteriores) | §1, §3.1, §3.2 (item 3), §3.3 |
| `R04` (página de gestão com URL própria hospeda o painel) | §2, §5.1, §5.2 |
| `R05` (vagas disponíveis = `lotação − ocupadas`; `0` se cancelado) | §3.1, §3.2 (item 5), §4.2 |
| `R10` (check-in mantém status `confirmed`) | §3.1, §3.2 (item 6), §3.3 |
| `R11` (cancelamento: `confirmed → refunded`, `pending → cancelled`, vagas `0`) | §3.1, §3.2 (itens 2 e 6), §3.3 |
| `R13` (isolamento entre organizadores e bloqueio a terceiros) | §2, §5.1 |
| `F7-CA01` | §3.1, §3.2 (item 1), §5.1, §5.2 |
| `F7-CA02` | §3.1, §3.2 (item 6), §3.3, §5.1 |
| `F7-CA03` | §1, §3.1, §3.2 (item 3), §3.3 |
| `F7-CA04` | §1, §3.1, §3.2 (itens 2 e 6), §3.3 |
| `CF-07` (`D6: F1 → F7`) | §2, §3.1, §3.3, §5.1 |
| `CF-08` (`D7: F3 → F7`) | §2, §3.2, §3.3, §5.1 |
| `CF-14` (`F6 + F7 + F3`) | §1, §3.1, §3.2 (itens 2 e 6), §3.3 |

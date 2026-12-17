# Plano de Implementação — F7: Painel

> **Feature:** `F7` — Painel (`R12`, com interseção em `R03`, `R04`, `R05`, `R10`, `R11`, `R13`)  
> **Wave:** 2 *(entregue em paralelo com `F5`, `F6` e `F8`, a partir da `main` pós-Wave 1)*  
> **Spec de referência:** [spec.md](file:///home/hermes/catraca/features/f7-painel/spec.md)  
> **Contrato de referência:** [contrato.md](file:///home/hermes/catraca/features/f7-painel/contrato.md)

Este plano organiza a implementação da **F7** em **5 etapas numeradas e verificáveis**. Nenhuma etapa cria migração SQL nem altera destrutivamente os contratos providos pelas Waves 0 e 1 (`F1`, `F2`, `F3`, `F4`), e todas as alterações em arquivos compartilhados são cirúrgicas para minimizar conflitos de merge na Wave 2 paralela.

---

## Etapa 1 — Serviço de domínio e agregação do painel (`src/services/panel.ts`)

**Objetivo:** implementar a camada de agregação dos 6 indicadores do painel consumindo diretamente `F1` (`getOrganizerEventById`, `formatPriceCents`) e `F3` (`getEventTicketStats`, `computeSeatSummary`), com leitura consistente em snapshot único no PostgreSQL.

**Arquivos envolvidos:**
- `src/services/panel.ts` *(novo)*

**Ações:**
1. Declarar os tipos públicos `EventPanelMetrics` (`confirmed`, `pending`, `checkIns`, `availableSeats`, `revenueCents`, `revenueFormatted`, `refunded`) e `OrganizerEventWithPanel` (`event`, `panel`).
2. Implementar a função pura `buildEventPanel(event, stats): EventPanelMetrics`:
   - Deriva `availableSeats` chamando `computeSeatSummary({ status: event.status, capacity: event.capacity, pendingCount: stats.pendingCount, confirmedCount: stats.confirmedCount })` (`R05`: `0` se `cancelled`, `Math.max(0, capacity - (pending + confirmed))` nos demais estados).
   - Mapeia exatamente:
     - `confirmed = stats.confirmedCount` (inclui confirmados com `checked_in = true`)
     - `pending = stats.pendingCount`
     - `checkIns = stats.checkedInCount` (`confirmed` com `checked_in = true`)
     - `availableSeats = seatSummary.availableSeats`
     - `revenueCents = stats.revenueCents` (soma de `tickets.price_cents` exclusivamente de `status = 'confirmed'`, jamais somando `refunded`, `pending`, `declined` ou `cancelled`)
     - `revenueFormatted = formatPriceCents(stats.revenueCents)`
     - `refunded = stats.refundedCount`
3. Implementar `getEventPanel(event, client?): Promise<EventPanelMetrics>` delegando a `getEventTicketStats(event.id, client)` e `buildEventPanel(event, stats)`.
4. Implementar `getOrganizerEventWithPanel(eventId, organizerId): Promise<OrganizerEventWithPanel>` usando `db.withTransaction`:
   - Executa `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY` como primeira instrução para ler `events` e `tickets` sob o mesmo snapshot MVCC.
   - Chama `getOrganizerEventById(eventId, organizerId, client)` (garantindo `404` se inexistente e `403` se de outro organizador — `R13`).
   - Chama `getEventTicketStats(event.id, client)` e monta `{ event, panel }` coerentes entre si.

**Entrega verificável:**
- `npm run typecheck` passa sem erros.
- `buildEventPanel` produz exatamente os 6 indicadores esperados para eventos `draft`, `published` e `cancelled`, mantendo `confirmed` inalterado após check-in e excluindo `refunded`/`pending`/`declined`/`cancelled` da `revenueCents`.

---

## Etapa 2 — Componente HTML SSR do painel e integração na página de gestão (`R04`, `R12`)

**Objetivo:** renderizar os 6 indicadores oficiais dentro de `<section id="event-panel" class="panel">` na página de gestão do evento, mantendo retrocompatibilidade total com chamadores da `F1`.

**Arquivos envolvidos:**
- `src/views/panel.ts` *(novo)*
- `src/views/events.ts` *(alteração cirúrgica na seção `#event-panel`)*
- `src/views/layout.ts` *(adição leve de estilos `.panel-metrics` e `.metric-card`)*

**Ações:**
1. Criar `src/views/panel.ts` exportando `renderEventPanelSection(panel: EventPanelMetrics): string`:
   - Renderiza `<section id="event-panel" class="panel" aria-labelledby="event-panel-title">` com `<h2>Painel do evento</h2>` e `<dl class="panel-metrics">` contendo os **6 cards** na ordem de `R12` com os rótulos literais exatos e atributos `data-metric` / `data-value`:
     1. `Confirmados` (`data-metric="confirmed"`)
     2. `Pendentes` (`data-metric="pending"`)
     3. `Check-ins` (`data-metric="checkins"`)
     4. `Vagas disponíveis` (`data-metric="available-seats"`)
     5. `Receita` (`data-metric="revenue"`, exibindo `escapeHtml(panel.revenueFormatted)`)
     6. `Estornados` (`data-metric="refunded"`)
2. Em `src/views/events.ts`, atualizar `renderEventManagePage(event, options?)`:
   - Adicionar `panel?: EventPanelMetrics` ao tipo `options`.
   - Substituir apenas o bloco `const panelSection = ...` pela chamada `renderEventPanelSection(panel)` (com fallback seguro usando `availableSeats: event.availableSeats` e zeros caso `options?.panel` não seja passado em testes legados da `F1`).
   - **Não** modificar `publishSection`, `editSection`, `cancelSection` nem `checkinSection` (evita conflitos de merge com `F5` e `F6`).
3. Em `src/views/layout.ts`, anexar estilos CSS mínimos para `.panel-metrics` (grid responsivo simples) e `.metric-card` ao final do bloco `<style>`.

**Entrega verificável:**
- `npm run typecheck` e `npm run lint` passam sem avisos ou erros.
- `renderEventManagePage(event, { panel })` contém `#event-panel` e os 6 rótulos literais (`Confirmados`, `Pendentes`, `Check-ins`, `Vagas disponíveis`, `Receita`, `Estornados`) com os valores formatados; chamar `renderEventManagePage(event)` sem `panel` continua funcionando sem erro.

---

## Etapa 3 — Integração na rota `GET /organizer/events/:id` e compatibilidade com testes da Wave 0

**Objetivo:** conectar `getOrganizerEventWithPanel` e `getEventPanel` às rotas de gestão de eventos em `src/routes/events.ts` (HTML e JSON) e garantir compatibilidade com o mock in-memory da suíte `F1`.

**Arquivos envolvidos:**
- `src/routes/events.ts` *(alteração cirúrgica)*
- `tests/events.test.ts` *(ajuste aditivo no mock in-memory para queries de `tickets` e `SET TRANSACTION`)*

**Ações:**
1. Em `src/routes/events.ts`, atualizar o handler `GET /organizer/events/:id`:
   - Manter `requireOrganizerContext` (`R13`) e `await tryResolveDueCharges(app)` antes da leitura.
   - Substituir `getOrganizerEventById(id, organizer.id)` por `const { event, panel } = await getOrganizerEventWithPanel(id, organizer.id)`.
   - Quando `wantsJson(request)`, retornar HTTP `200` com `{ event, manageUrl, panel }` (preservando 100% dos campos anteriores de `F1`).
   - Em HTML, retornar `renderEventManagePage(event, { auth: request.auth, panel })`.
2. Nos re-renders de erro HTML (`422` e `409`) de `handleEditEvent`, `POST /organizer/events/:id/publish` e `POST /organizer/events/:id/cancel`, passar `panel: await getEventPanel(event)` para `renderEventManagePage` (mantendo intacta a lógica de `cancelEvent` para evitar conflito com `F6`).
3. Em `tests/events.test.ts`, ensinar o `createInMemoryDbMock()` (usado apenas quando PostgreSQL não está disponível) a:
   - Aceitar `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY` como *no-op*.
   - Responder à query de agregação `SELECT COUNT(*) FILTER ... FROM tickets WHERE event_id = $1` retornando uma linha com contagens/receita zeradas.

**Entrega verificável:**
- `npx vitest run tests/events.test.ts tests/f2-auth.test.ts` passa integralmente sem regressões.
- `GET /organizer/events/:id` com `Accept: application/json` retorna `{ event, manageUrl, panel }` com os 6 indicadores (e `revenueCents` + `revenueFormatted`), e sem `Accept: application/json` retorna o HTML com `#event-panel` preenchido.

---

## Etapa 4 — Testes automatizados unitários e de integração da F7

**Objetivo:** cobrir de forma determinística todos os critérios `F7-CA01`–`F7-CA04`, os critérios cross-feature `CF-07`, `CF-08` e `CF-14`, e o isolamento `R13` com testes Vitest que rodam em `./scripts/gates.sh`.

**Arquivos envolvidos:**
- `tests/panel.unit.test.ts` *(novo)*
- `tests/panel.integration.test.ts` *(novo)*

**Ações:**
1. Criar `tests/panel.unit.test.ts` cobrindo:
   - `buildEventPanel` para evento sem vendas, evento com todos os status simultâneos (`confirmed`, `pending`, `checked_in`, `declined`, `cancelled`, `refunded`), evento com todos confirmados já com check-in (`confirmed` não diminui) e evento `cancelled` (`availableSeats === 0`).
   - Formatação de receita (`R$ 0,00`, `R$ 100,00`, `R$ 350,00`, `R$ 1.234,56`).
   - `renderEventPanelSection` com presença dos 6 rótulos literais, atributos `data-metric` / `data-value` e escape HTML.
2. Criar `tests/panel.integration.test.ts` contra PostgreSQL + Fastify real (usando `buildApp` com gateway de latência configurável para determinismo rápido nos testes):
   - **Ciclo de vida de compra (`F7-CA02`):** compra nova (`pending`) incrementa `Pendentes` e reduz `Vagas disponíveis` sem alterar `Receita`; aprovação move de `Pendentes` para `Confirmados` e soma `Receita`; recusa reduz `Pendentes`, libera `Vagas disponíveis` e não altera `Receita` nem `Estornados`.
   - **Paridade de canais + mudança de preço + edição de lotação (`F7-CA01`, `F7-CA03`, `CF-07`, `CF-08`):** 1 compra `web` (via `POST /events/:id/purchase`) + 1 compra `partner_api` (via `purchaseTicket({ channel: 'partner_api', ... })`) a R$ 100,00 → edição do evento para R$ 150,00 e lotação `3` → checar `Vagas disponíveis: 1` e `Receita: R$ 200,00` → 3ª compra a R$ 150,00 confirmada → validar HTML e JSON com `Confirmados: 3`, `Pendentes: 0`, `Check-ins: 0`, `Vagas disponíveis: 0`, `Receita: R$ 350,00`, `Estornados: 0`.
   - **Check-in (`F7-CA02`, `CF-08`):** executar `markTicketCheckedIn(ticketId, eventId)` → recarregar `GET /organizer/events/:id` → validar `Check-ins: 1`, `Confirmados: 3` e `Receita: R$ 350,00`.
   - **Cancelamento e estorno ≠ receita (`F7-CA04`, `CF-07`, `CF-14`):** evento de lotação `5` e preço `R$ 50,00` com 1 `confirmed` (inclusive com `checked_in = true`), 1 `pending` e 1 `declined` → executar `cancelEvent` + `cancelEventTickets` → validar `Confirmados: 0`, `Pendentes: 0`, `Check-ins: 0`, `Vagas disponíveis: 0`, `Receita: R$ 0,00`, `Estornados: 1`.
   - **Exclusão de `refunded` da receita em evento ativo (`F7-CA04`):** confirmar via banco/HTTP que mesmo se houver ingressos `confirmed` e `refunded` no mesmo evento, apenas os `confirmed` entram na `Receita`.
   - **Isolamento de acesso (`R13`, `CF-11`):** Organizador B (`403`), Participante (`403`) e Visitante (`302` HTML / `401` JSON) nunca recebem os números do painel.

**Entrega verificável:**
- `npx vitest run tests/panel.unit.test.ts tests/panel.integration.test.ts` passa 100% com todos os casos verdes.

---

## Etapa 5 — Validação completa de ambiente, gates e prontidão para avaliação

**Objetivo:** comprovar que o ambiente completo sobe limpo, todos os gates passam sem regressões e o produto está pronto para o avaliador independente executar [contrato.md](file:///home/hermes/catraca/features/f7-painel/contrato.md).

**Arquivos envolvidos:**
- *(nenhum arquivo novo — apenas validação de integração e build)*

**Ações:**
1. Subir o ambiente completo com `./scripts/up.sh` e confirmar `GET /health` → `{"ok":true}`.
2. Executar `./scripts/gates.sh` (`npm run typecheck` → `npm run lint` → `npm test`) e verificar saída limpa (exit code `0`) em todas as suítes (`health`, `events`, `f2-auth`, `gateway`, `tickets`, `panel`).
3. Conferir `git status` e `git diff --stat` garantindo que apenas os arquivos planejados da `F7` foram tocados e que nenhum artefato temporário ou `.env` foi adicionado.
4. Registrar commit da implementação (`feat(f7): painel consolidado de 6 indicadores na página de gestão`) e acionar o avaliador independente contra [contrato.md](file:///home/hermes/catraca/features/f7-painel/contrato.md).

**Entrega verificável:**
- `./scripts/up.sh` retorna exit code `0`.
- `./scripts/gates.sh` retorna exit code `0` com todas as suítes passando sem regressão.
- Branch da `F7` pronta para avaliação independente e abertura de PR da Wave 2 paralela.

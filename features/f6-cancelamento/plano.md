# Plano de Implementação — F6: Cancelamento

> **Feature:** `F6` — Cancelamento (`R11`, com efeitos sobre `R02`, `R04`, `R05` e `R13`)  
> **Wave:** 2 *(implementada em branch/worktree própria em paralelo com `F5`, `F7` e `F8`)*  
> **Spec de referência:** [spec.md](file:///home/hermes/catraca/features/f6-cancelamento/spec.md)  
> **Contrato de referência:** [contrato.md](file:///home/hermes/catraca/features/f6-cancelamento/contrato.md)

Este plano divide a implementação da **F6** em **6 etapas numeradas e verificáveis**. Nenhuma etapa reabre nem quebra os contratos entregues nas Waves 0 e 1 (`F1`, `F2`, `F3`, `F4`), e o conjunto de arquivos alterados é mantido mínimo para evitar conflitos de merge com `F5`, `F7` e `F8`.

---

## Etapa 1 — Criar o serviço orquestrador transacional `cancelPublishedEvent`

**Objetivo:** encapsular em uma única transação ACID a coordenação entre `F1` (`cancelEvent`) e `F3` (`cancelEventTickets`), garantindo atomicidade, ordem canônica de locks (`events → tickets`) e retorno consistente com `occupiedSeats = 0` e `availableSeats = 0`.

**Arquivos envolvidos:**
- `src/services/cancellation.ts` *(novo)*

**Ações:**
1. Criar `src/services/cancellation.ts` exportando:
   - `CancelEventResult`: `{ event: EventRecord; cancelledTickets: number; refundedTickets: number }`.
   - `cancelPublishedEvent(eventId: string, organizerId: string): Promise<CancelEventResult>`.
2. Implementar `cancelPublishedEvent` dentro de `db.withTransaction(async (client) => { ... })`:
   - Chamar `const cancelledEvent = await cancelEvent(eventId, organizerId, client)` (`F1`: adquire `SELECT ... FROM events WHERE id = $1 FOR UPDATE`, valida `404 not_found`, `403 forbidden`, `409 event_cancelled`, `409 invalid_status_transition` e executa `published → cancelled`).
   - Na mesma transação (`client`), chamar `const { cancelledCount, refundedCount } = await cancelEventTickets(eventId, client)` (`F3`: atualiza `confirmed → refunded`, `pending → cancelled`, preserva `declined` e executa `UPDATE events SET occupied_seats = 0`).
   - Retornar:
     ```ts
     {
       event: {
         ...cancelledEvent,
         occupiedSeats: 0,
         availableSeats: 0,
       },
       cancelledTickets: cancelledCount,
       refundedTickets: refundedCount,
     }
     ```
3. Garantir que qualquer `EventDomainError` lançado por `cancelEvent` (ex.: `404`, `403`, `409`) provoque rollback automático sem chamar `cancelEventTickets`.

**Entrega verificável:**
- `npm run typecheck` passa sem erros.
- Revisão estática confirma que `cancelEvent` e `cancelEventTickets` recebem o **mesmo `PoolClient`** transacional e que nenhuma tabela da `F4` (`payment_charges`) é mutada diretamente pela `F6`.

---

## Etapa 2 — Integrar `cancelPublishedEvent` na rota `POST /organizer/events/:id/cancel`

**Objetivo:** substituir a chamada isolada a `cancelEvent` em `src/routes/events.ts` pelo fluxo completo da `F6`, drenando cobranças vencidas antes do cancelamento e preservando 100% do contrato HTTP/HTML/JSON e de erros (`401`/`403`/`404`/`409`).

**Arquivos envolvidos:**
- `src/routes/events.ts` *(alteração cirúrgica apenas no handler `POST /organizer/events/:id/cancel`)*

**Ações:**
1. Importar `cancelPublishedEvent` de `../services/cancellation` em `src/routes/events.ts`.
2. No handler `POST /organizer/events/:id/cancel` (mantendo `{ preHandler: requireOrganizerContext }`):
   - Antes de iniciar o cancelamento, chamar `await tryResolveDueCharges(app)` para reconciliar qualquer cobrança cujo `decide_at` já tenha expirado.
   - Chamar `const result = await cancelPublishedEvent(id, organizer.id)`.
   - Quando `wantsJson(request)` for verdadeiro, responder HTTP `200` com:
     ```json
     {
       "event": { ... },
       "cancelledTickets": 0,
       "refundedTickets": 0
     }
     ```
   - No fluxo HTML, responder HTTP `303 See Other` redirecionando para `/organizer/events/${result.event.id}`.
   - Manter inalterado o tratamento de `EventDomainError` (`403`, `404`, `409 event_cancelled`, `409 invalid_status_transition`).

**Entrega verificável:**
- `npm run typecheck` e `npm run lint` passam sem erros.
- `POST /organizer/events/:id/cancel` retorna `200` com `event.status === "cancelled"`, `event.occupiedSeats === 0`, `event.availableSeats === 0`, `cancelledTickets` e `refundedTickets` em JSON, e `303` → `/organizer/events/:id` em HTML.

---

## Etapa 3 — Revisar e ajustar minimamente a seção `#event-cancel` na página de gestão

**Objetivo:** assegurar clareza operacional na seção de cancelamento da página de gestão (`R04`, `R11`) sem criar conflitos de merge com `F5` (`#event-checkin`) nem `F7` (`#event-panel`).

**Arquivos envolvidos:**
- `src/views/events.ts` *(ajuste leve opcional apenas dentro de `cancelSection`)*

**Ações:**
1. Conferir na função `renderEventManagePage` (`src/views/events.ts`) que:
   - Para evento `published`: `#event-cancel` exibe o formulário `POST /organizer/events/${safeId}/cancel` com botão `Cancelar evento` e aviso explícito de que o cancelamento é irreversível, remove o evento da vitrine/API, estorna ingressos confirmados e cancela ingressos pendentes.
   - Para evento `cancelled`: `#event-edit` não exibe `<form>`, `#event-publish` está ausente, `#event-cancel` não exibe botão de cancelamento e `#event-checkin` exibe literalmente `Evento cancelado`.
   - Para evento `draft`: `#event-cancel` não exibe botão de cancelamento.
2. **Não modificar** as seções `#event-panel` nem `#event-checkin` (reservadas a `F7` e `F5` na Wave 2).

**Entrega verificável:**
- Renderização HTML de `renderEventManagePage` para os três estados (`draft`, `published`, `cancelled`) mantém todos os textos e restrições esperadas sem quebrar os asserts existentes de `tests/events.test.ts`.

---

## Etapa 4 — Garantir compatibilidade do mock *in-memory* em `tests/events.test.ts`

**Objetivo:** manter a suíte da Wave 0 (`F1`) 100% verde tanto com PostgreSQL ativo quanto no fallback *in-memory* offline.

**Arquivos envolvidos:**
- `tests/events.test.ts` *(ajuste mínimo dentro de `createInMemoryDbMock`)*

**Ações:**
1. No helper `createInMemoryDbMock()` de `tests/events.test.ts`, adicionar suporte aos 3 comandos executados por `cancelEventTickets`:
   - `UPDATE tickets SET status = 'refunded'` → retorna `{ rows: [], rowCount: 0 }`.
   - `UPDATE tickets SET status = 'cancelled'` → retorna `{ rows: [], rowCount: 0 }`.
   - `UPDATE events SET occupied_seats = 0` → zera `existing.occupied_seats = 0` e atualiza `updated_at`.
2. Não alterar nenhum assert ou comportamento dos testes originais da `F1`.

**Entrega verificável:**
- `npx vitest run tests/events.test.ts` passa integralmente (`0` falhas).

---

## Etapa 5 — Implementar suíte automatizada completa da F6 (`tests/cancellation.test.ts`)

**Objetivo:** comprovar de forma automatizada, determinística e repetível todos os critérios `F6-CA01`–`F6-CA04` e os cross-feature `CF-05`, `CF-06`, `CF-13` e `CF-14`.

**Arquivos envolvidos:**
- `tests/cancellation.test.ts` *(novo)*

**Ações:**
1. Criar `tests/cancellation.test.ts` executando contra o PostgreSQL real via `buildApp()` + `app.inject()` (com limpeza determinística dos dados criados nos testes e uso de `resolveDueCharges(new Date(Date.now() + 60_000))` para determinismo rápido nos gates, sem alterar o comportamento padrão do produto):
   - **Caso 1 (`F6-CA01`, `CF-05` — Irreversibilidade e bloqueio de edição/republicação):**
     - Criar evento `draft`, tentar cancelar → `409 invalid_status_transition`.
     - Publicar evento, cancelar via `POST /organizer/events/:id/cancel` (HTML `303` e JSON `200`).
     - Tentar cancelar novamente → `409 event_cancelled`.
     - Tentar editar via `POST /organizer/events/:id/edit` e `PATCH /organizer/events/:id` → `409 event_cancelled`.
     - Tentar republicar via `POST /organizer/events/:id/publish` → `409 event_cancelled`.
     - Conferir `GET /organizer/events/:id` (HTML): badge `Cancelado`, ausência de `<form>` de edição, publicação e cancelamento.
   - **Caso 2 (`R13` — Isolamento de acesso no cancelamento):**
     - Visitante → `401`, Participante → `403`, Organizador B em evento do Organizador A → `403`; evento permanece `published` e seus ingressos intactos.
   - **Caso 3 (`F6-CA02`, `CF-05` — Saída imediata da vitrine/listagem e recusa de novas compras):**
     - Antes de cancelar: evento aparece em `GET /` e em `listPublishedEvents()`.
     - Após cancelar: desaparece de `GET /` (HTML e JSON) e de `listPublishedEvents()`.
     - Tentativa de compra via `POST /events/:id/purchase` (vitrine) → `404` `{"error":"event_not_available"}`.
     - Tentativa de compra via `purchaseTicket({ channel: "partner_api", ... })` → `PurchaseDomainError("event_not_available", 404)`.
   - **Caso 4 (`F6-CA03`, `CF-06` — Transição em lote multi-canal e zeramento de vagas):**
     - Criar evento publicado com 5 ingressos cobrindo ambos os canais e todos os estados pré-cancelamento:
       - 1 `confirmed` (`web`, cartão `0001`);
       - 1 `confirmed` (`partner_api`, cartão `0001`);
       - 1 `pending` (`web`, cartão `0003`);
       - 1 `pending` (`partner_api`, cartão `0004`);
       - 1 `declined` (`web`, cartão `0002`).
     - Cancelar o evento e verificar imediatamente (`< 10s`):
       - `cancelledTickets === 2` e `refundedTickets === 2`;
       - `events.occupied_seats === 0` e `availableSeats === 0`;
       - ambos os `confirmed` (web + API) passaram para `refunded`;
       - ambos os `pending` (web + API) passaram para `cancelled`;
       - o `declined` permaneceu `declined`;
       - `GET /my-tickets` exibe `estornado`, `cancelado` e `recusado` respectivamente.
   - **Caso 5 (`F6-CA04`, `CF-06` — Imunidade a resposta tardia do gateway):**
     - Criar evento com ingressos `pending` de cartões lentos `4000000000000003` (aprovação tardia) e `4000000000000004` (recusa tardia).
     - Cancelar antes de `decide_at` → ambos passam a `cancelled` com `resolved_at IS NULL`.
     - Disparar resolução tardia do gateway (`app.gateway.resolveDueCharges(new Date(Date.now() + 60_000))`) e validar:
       - em `payment_charges`, ambas as cobranças resolveram (`approved` / `declined`) com `callback_delivered_at IS NOT NULL`;
       - em `tickets`, ambos os ingressos **continuam `cancelled`** com `resolved_at IS NULL`;
       - `events.occupied_seats` continua `0`.
   - **Caso 6 (`CF-13` e `CF-14` — Consistência com fronteiras de Check-in e Painel/Receita):**
     - Evento publicado com 1 ingresso `confirmed` (`C6`, R$ 50,00, inclusive testando cenário com `checked_in = true` prévio) e 1 ingresso `pending` (R$ 50,00).
     - Cancelar o evento:
       - `GET /organizer/events/:id` (HTML) exibe `Evento cancelado` em `#event-checkin`;
       - `findTicketByCodeWithEvent(C6)` retorna `eventCancelled: true` e `status: "refunded"`, e `markTicketCheckedIn` retorna `null`;
       - `getEventTicketStats(eventId)` retorna `confirmedCount: 0`, `pendingCount: 0`, `checkedInCount: 0`, `revenueCents: 0`, `refundedCount: 1`, `cancelledCount: 1` e `getEventSeatAvailability(eventId)` retorna `availableSeats: 0`.
   - **Caso 7 (Concorrência entre cancelamento e compras simultâneas):**
     - Disparar em paralelo `cancelPublishedEvent` junto com múltiplas chamadas concorrentes de `purchaseTicket` sobre o mesmo evento publicado; comprovar que não há deadlocks nem erros `500`, que nenhuma compra aceita fica em `pending` após o término e que todos os ingressos eventualmente criados antes do lock foram transicionados para `cancelled` com `occupied_seats = 0`.

**Entrega verificável:**
- `npx vitest run tests/cancellation.test.ts` executa todos os cenários e passa com `0` falhas.

---

## Etapa 6 — Validação integral nos gates e fumaça no ambiente Docker padrão

**Objetivo:** assegurar que todos os gates do projeto passam sem regressão e que o ambiente sobe limpo no modo simulado padrão, pronto para avaliação independente.

**Arquivos envolvidos:**
- *(nenhum novo arquivo — apenas verificação executável)*

**Ações:**
1. Executar `./scripts/gates.sh` e confirmar exit code `0` (`npm run typecheck` → `npm run lint` → `npm test` com todas as suítes `F1`, `F2`, `F4`, `F3` e `F6` verdes).
2. Executar `./scripts/down.sh && ./scripts/up.sh` sem nenhum override de latência (`GATEWAY_MODE=simulated`) e validar um cancelamento real com cartão lento `0003` aguardando 45s.
3. Verificar `git status` e `git diff --stat` para confirmar que nenhum arquivo fora do escopo da `F6` foi alterado.

**Critério de conclusão:**
- `./scripts/gates.sh` passa integralmente (`exit 0`).
- `./scripts/up.sh` sobe limpo em modo simulado padrão, pronto para a avaliação independente contra [contrato.md](file:///home/hermes/catraca/features/f6-cancelamento/contrato.md).

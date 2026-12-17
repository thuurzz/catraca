# Plano de Implementação — F5: Check-in

> **Feature:** `F5` — Check-in (`R10`, com guarda transversal `R13`)  
> **Wave:** 2 *(executada em paralelo com `F6`, `F7` e `F8` sobre a `main` pós-Wave 1)*  
> **Spec de referência:** [spec.md](file:///home/hermes/catraca/features/f5-check-in/spec.md)  
> **Contrato de referência:** [contrato.md](file:///home/hermes/catraca/features/f5-check-in/contrato.md)

Este plano organiza a implementação da **F5** em **6 etapas numeradas e verificáveis**. Nenhuma etapa cria migração SQL nem altera os contratos da Wave 0 (`F1`, `F2`, `F4`) ou da Wave 1 (`F3`). Cada etapa termina com uma verificação objetiva antes de avançar para a seguinte.

---

## Etapa 1 — Domínio puro de check-in: constantes literais e avaliador determinístico (`R10`)

**Objetivo:** implementar a lógica pura e 100% determinística de normalização de código e avaliação das 5 situações de `R10` na ordem estrita `1 → 2 → 3 → 4 → 5`, sem acoplamento HTTP nem efeitos colaterais.

**Arquivos envolvidos:**
- `src/services/checkin.ts` *(novo)*

**Ações:**
1. Definir os tipos públicos `CheckInOutcome`, `CheckInTicketSummary` e `CheckInResult`.
2. Exportar o mapa literal `CHECKIN_MESSAGES` com os 5 textos exatos exigidos por `R10` (`docs/enunciado.md` e `prd/PRD.md`):
   - `invalid_ticket`: `"Ingresso inválido para este evento"`
   - `event_cancelled`: `"Evento cancelado"`
   - `ticket_not_confirmed`: `"Ingresso não confirmado"`
   - `already_checked_in`: `"Ingresso já utilizado"`
   - `allowed`: `"Entrada liberada"`
3. Implementar `normalizeCheckInCode(raw: unknown): string` retornando `typeof raw === "string" ? raw.trim() : ""`.
4. Implementar `evaluateCheckInEligibility(eventId, ticket): CheckInOutcome` seguindo rigorosamente a cascata:
   1. Se `!ticket || ticket.eventId !== eventId` → `"invalid_ticket"`.
   2. Se `ticket.eventCancelled` → `"event_cancelled"`.
   3. Se `ticket.status !== "confirmed"` → `"ticket_not_confirmed"`.
   4. Se `ticket.checkedIn` → `"already_checked_in"`.
   5. Caso contrário → `"allowed"`.

**Entrega verificável:**
- `npm run typecheck` passa sem erros.
- Revisão estática confirma que as 5 strings de `CHECKIN_MESSAGES` coincidem caractere por caractere (incluindo acentos e capitalização) com `R10` em `prd/PRD.md` e `docs/enunciado.md`.

---

## Etapa 2 — Serviço transacional `performCheckIn` consumindo `F3` (`D3`) e `F1` (`R13`)

**Objetivo:** conectar o avaliador puro ao banco de dados usando exclusivamente as primitivas providas por `F3` (`findTicketByCodeWithEvent`, `markTicketCheckedIn`) e `F1` (`getOrganizerEventById`), garantindo atomicidade sob concorrência e ausência de vazamento entre eventos/organizadores.

**Arquivos envolvidos:**
- `src/services/checkin.ts` *(alterado)*

**Ações:**
1. Implementar `performCheckIn({ eventId, organizerId, code })` dentro de `db.withTransaction(async (client) => { ... })`:
   - Chamar `const event = await getOrganizerEventById(eventId, organizerId, client)` (de `src/services/events.ts`), propagando `EventDomainError` `404` (`not_found`) ou `403` (`forbidden`) antes de consultar `tickets`.
   - Normalizar `code` com `normalizeCheckInCode(code)`. Se vazio, retornar imediatamente `invalid_ticket` com `ticket: null`.
   - Consultar `const ticket = await findTicketByCodeWithEvent(normalizedCode, client)` (de `src/services/tickets.ts`).
   - Avaliar `const outcome = evaluateCheckInEligibility(event.id, ticket)`.
   - Se `outcome === "invalid_ticket"`: retornar `{ allowed: false, outcome, message: CHECKIN_MESSAGES[outcome], code: normalizedCode, event, ticket: null }` (sem expor dados de ingresso de outro evento).
   - Se `outcome !== "allowed"` (`event_cancelled`, `ticket_not_confirmed` ou `already_checked_in`): retornar `{ allowed: false, outcome, message: CHECKIN_MESSAGES[outcome], code: ticket!.code, event, ticket: toCheckInTicketSummary(ticket!) }` sem alterar o banco.
   - Se `outcome === "allowed"`: chamar `const updated = await markTicketCheckedIn(ticket!.id, event.id, client)` (de `src/services/tickets.ts`).
     - Se `updated !== null`: retornar `{ allowed: true, outcome: "allowed", message: CHECKIN_MESSAGES.allowed, code: updated.code, event, ticket: toCheckInTicketSummary(updated) }`.
     - Se `updated === null` (corrida concorrente com outro check-in ou cancelamento simultâneo): reconsultar `const latest = await findTicketByCodeWithEvent(normalizedCode, client)`, reavaliar `evaluateCheckInEligibility(event.id, latest)` (que resolverá para `event_cancelled`, `ticket_not_confirmed`, `already_checked_in` ou `invalid_ticket`) e retornar `allowed: false` com a mensagem literal correspondente — jamais liberando em duplicidade.

**Entrega verificável:**
- `npm run typecheck` e `npm run lint` passam sem erros.
- `git diff src/services/tickets.ts src/services/events.ts` está vazio (nenhum contrato da Wave 0 ou Wave 1 foi alterado).

---

## Etapa 3 — Componente SSR `#event-checkin` e integração mínima na página de gestão (`R04`)

**Objetivo:** renderizar o formulário de check-in e o feedback literal de `R10` na página de gestão do evento (`/organizer/events/:id`), preservando a substituição por `Evento cancelado` quando o evento estiver cancelado.

**Arquivos envolvidos:**
- `src/views/checkin.ts` *(novo)*
- `src/views/events.ts` *(edição mínima em `renderEventManagePage`)*

**Ações:**
1. Criar `src/views/checkin.ts` exportando `CheckInViewFeedback` e `renderCheckInSection(event: EventRecord, feedback?: CheckInViewFeedback): string`:
   - Sempre renderizar `<section id="event-checkin" class="panel">` com título `<h2>Check-in</h2>`.
   - Se `event.status === "cancelled"`:
     - Quando houver `feedback` (vindo de `POST /organizer/events/:id/check-in`), exibir `<p class="notice checkin-result" role="alert" data-checkin-outcome="${feedback.outcome}">${escapeHtml(feedback.message)}</p>`.
     - Quando não houver `feedback` (`GET /organizer/events/:id`), exibir `<p class="notice" data-checkin-message="Evento cancelado">Evento cancelado</p>` no lugar do formulário.
   - Se `event.status !== "cancelled"`:
     - Exibir bloco de feedback quando `feedback` estiver presente (`role="status"` se `feedback.allowed`, `role="alert"` se `!feedback.allowed`, com `data-checkin-outcome="${feedback.outcome}"` e texto exato `escapeHtml(feedback.message)`).
     - Renderizar `<form method="POST" action="/organizer/events/${safeId}/check-in" class="checkin-form">` com `<input id="checkin-code" name="code" type="text" autocomplete="off" required ... />` e `<button type="submit">Validar check-in</button>`.
     - Limpar o campo `code` quando `feedback.allowed === true` e preservar o valor escapado quando `feedback.allowed === false`.
2. Em `src/views/events.ts`:
   - Importar `CheckInViewFeedback` e `renderCheckInSection` de `./checkin`.
   - Adicionar `checkInResult?: CheckInViewFeedback` às `options` de `renderEventManagePage`.
   - Substituir o placeholder de `checkinSection` por `const checkinSection = renderCheckInSection(event, options?.checkInResult);`.

**Entrega verificável:**
- `npm run typecheck` e `npm run lint` passam sem erros.
- Os testes já existentes de `F1` (`tests/events*.test.ts`) continuam passando integralmente (sem regressão na renderização de `renderEventManagePage`).

---

## Etapa 4 — Rota HTTP `POST /organizer/events/:id/check-in` e registro em `src/app.ts`

**Objetivo:** expor o endpoint protegido da página de gestão para submissão de check-in via formulário HTML ou JSON, acionando resolução preguiçosa do gateway (`tryResolveDueCharges`) e tratando corretamente acessos não autorizados (`R13`).

**Arquivos envolvidos:**
- `src/routes/checkin.ts` *(novo)*
- `src/app.ts` *(edição mínima: import e `app.register(checkinRoutes)`)*

**Ações:**
1. Criar o plugin Fastify `checkinRoutes(app: FastifyInstance)` em `src/routes/checkin.ts`:
   - Registrar `POST /organizer/events/:id/check-in` com `{ preHandler: requireOrganizerContext }`.
   - Executar `await tryResolveDueCharges(app)` antes de consultar/validar o ingresso (garantindo que cobranças vencidas no gateway já estejam refletidas em `tickets`).
   - Extrair `code` de `(request.body ?? {}) as { code?: unknown }` e chamar `performCheckIn({ eventId: id, organizerId: organizer.id, code: body.code })`.
   - Em resposta JSON (`wantsJson(request)`): retornar HTTP **`200`** com `{ allowed, outcome, message, code, ticket }`.
   - Em resposta HTML: retornar HTTP **`200`** com `Content-Type: text/html; charset=utf-8` renderizando `renderEventManagePage(result.event, { auth: request.auth, checkInResult: { outcome, allowed, message, code } })`.
   - Em `EventDomainError` (`403 forbidden` ou `404 not_found`): retornar resposta JSON (`{ error, message }`) ou `renderErrorPage` (`403`/`404`) sem vazar nome, números ou ingressos do evento.
2. Registrar `app.register(checkinRoutes)` em `src/app.ts`.

**Entrega verificável:**
- `npm run typecheck`, `npm run lint` e `npm run build` concluem com exit code `0`.
- `POST /organizer/events/:id/check-in` responde `401` para visitante, `403` para participante/Organizador B, `404` para evento inexistente e `200` com a mensagem literal de `R10` para o organizador dono.

---

## Etapa 5 — Suítes de testes automatizados (unitários, integração e concorrência)

**Objetivo:** cobrir integralmente `F5-CA01` a `F5-CA06`, `CF-04`, `CF-13`, `R13` e concorrência no check-in no `vitest run` (`./scripts/gates.sh`).

**Arquivos envolvidos:**
- `tests/checkin.unit.test.ts` *(novo)*
- `tests/checkin.integration.test.ts` *(novo)*

**Ações:**
1. Criar `tests/checkin.unit.test.ts` cobrindo sem dependência de banco:
   - Exactitude literal das 5 mensagens de `CHECKIN_MESSAGES`.
   - `normalizeCheckInCode` (espaços nas bordas, vazio, `null`/`undefined`/não-string).
   - Matriz completa de `evaluateCheckInEligibility` para todos os 5 desfechos e **todas as precedências críticas (`F5-CA06`)**:
     - `1 > 2`: `ticket === null` e `ticket.eventId !== eventId` mesmo com `eventCancelled: true` → `invalid_ticket`.
     - `2 > 3`: `eventCancelled: true` com `status: 'refunded'`, `'cancelled'`, `'pending'`, `'declined'` → `event_cancelled`.
     - `2 > 4`: `eventCancelled: true` com `status: 'confirmed'` e `checkedIn: true` → `event_cancelled`.
     - `3 > 4`: `eventCancelled: false` com `status: 'pending' | 'declined' | 'cancelled' | 'refunded'` e `checkedIn: true` → `ticket_not_confirmed`.
     - `4 > 5`: `eventCancelled: false`, `status: 'confirmed'`, `checkedIn: true` → `already_checked_in`.
     - `5`: `eventCancelled: false`, `status: 'confirmed'`, `checkedIn: false` → `allowed`.
   - Renderização HTML de `renderCheckInSection`: substitui o formulário por `Evento cancelado` quando cancelado; exibe o formulário e a mensagem literal escapada quando não cancelado.
2. Criar `tests/checkin.integration.test.ts` exercitando Fastify + PostgreSQL:
   - `F5-CA01` / `CF-04`: código inexistente (`ZZZZZZZZ`), vazio e código de outro evento (`E2`, incluindo evento de Organizador B) → `Ingresso inválido para este evento`, `ticket: null`, nenhum registro alterado.
   - `F5-CA03` / `CF-04`: ingresso `pending` (cartão `0003`/`0004`) e ingresso `declined` (cartão `0002`) → `Ingresso não confirmado`, `checked_in` permanece `false`.
   - `F5-CA04` / `CF-04`: ingresso `confirmed` da vitrine (`web`) **e** ingresso `confirmed` de `partner_api` → `Entrada liberada`, `checked_in = true`, `status = 'confirmed'`.
   - `F5-CA05` / `CF-04`: 2ª leitura do mesmo ingresso → `Ingresso já utilizado`, contagem `getEventTicketStats(eventId).checkedInCount` não incrementa novamente.
   - `F5-CA02` / `CF-13` / `F5-CA06`: evento cancelado exibe `Evento cancelado` em `GET /organizer/events/:id`; em `POST /organizer/events/:id/check-in`: ingresso `refunded`/`cancelled`/`confirmed` (com `checked_in = false` ou `true`) → `Evento cancelado`; código inexistente ou de outro evento no evento cancelado → `Ingresso inválido para este evento` (`1 > 2`); cenário controlado com status não confirmado + `checked_in = true` em evento ativo → `Ingresso não confirmado` (`3 > 4`).
   - `R13`: visitante (`401`), participante (`403`) e Organizador B (`403`) bloqueados em `POST /organizer/events/:id/check-in` sem alterar `checked_in` nem expor dados.
   - Concorrência: 10 chamadas simultâneas `Promise.all` para o mesmo código `confirmed` → exatamente **1** `Entrada liberada` e **9** `Ingresso já utilizado`.
   - Fluxo HTML SSR (`application/x-www-form-urlencoded`): verifica presença literal das mensagens no HTML retornado.

**Entrega verificável:**
- `npm test` executa todas as suítes (`health`, `events`, `f2-auth`, `gateway`, `tickets.*`, `checkin.unit`, `checkin.integration`) com 100% de aprovação.

---

## Etapa 6 — Validação final dos gates e do ambiente Docker

**Objetivo:** confirmar que a implementação compila, passa em todos os gates do harness e funciona de ponta a ponta no container Docker antes de entregar para avaliação independente.

**Arquivos envolvidos:**
- Nenhum arquivo de código novo (somente verificação).

**Ações:**
1. Executar `./scripts/gates.sh` (`typecheck` → `lint` → `vitest run`).
2. Executar `./scripts/down.sh && ./scripts/up.sh` e confirmar `GET /health` → `{"ok":true}`.
3. Realizar smoke check manual de um ciclo completo (criar/publicar evento → comprar ingresso `0001` → aguardar confirmação → 1º check-in `Entrada liberada` → 2º check-in `Ingresso já utilizado`).
4. Confirmar com `git status` e `git diff --stat` que apenas os arquivos previstos pela `F5` foram criados/alterados e nenhum contrato da Wave 0 ou Wave 1 foi violado.

**Entrega verificável:**
- `./scripts/gates.sh` conclui com exit code `0`.
- `./scripts/up.sh` sobe o container atualizado sem erros e o smoke check confirma as mensagens literais de `R10`.
- Branch da `F5` pronta para avaliação independente contra `features/f5-check-in/contrato.md`.

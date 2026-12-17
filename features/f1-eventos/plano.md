# Plano de Implementação — F1: Eventos

> **Feature:** `F1` — Eventos (`R01`, `R02`, `R03`, `R04`)  
> **Spec de referência:** `features/f1-eventos/spec.md`  
> **Contrato de referência:** `features/f1-eventos/contrato.md`

Este plano divide a implementação de **F1** em etapas sequenciais e pequenas. Cada etapa termina com uma entrega concreta e um critério objetivo de verificação antes de avançar para a próxima.

---

## Etapa 1 — Migração SQL da tabela `events` e helper transacional

**O que fazer:**
1. Criar `db/migrations/001_create_events.sql` com a definição idempotente (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`) da tabela `events`, incluindo FK para `accounts(id)`, constraints (`capacity >= 1`, `price_cents > 0`, `status IN ('draft','published','cancelled')`, `occupied_seats >= 0`, `capacity >= occupied_seats`) e índices (`idx_events_organizer_id`, `idx_events_status_starts_at`).
2. Adicionar o helper `withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>` em `src/db/pool.ts` para transações seguras com `BEGIN` / `COMMIT` / `ROLLBACK` e liberação garantida do client.

**Entrega verificável:**
- `./scripts/up.sh` executa sem erro duas vezes seguidas (idempotência).
- `\d events` no `psql` exibe todas as colunas, constraints e índices especificados.
- Tentativa direta via `psql` de inserir `capacity = 0`, `price_cents = 0` ou `occupied_seats > capacity` falha por violação de `CHECK`.

---

## Etapa 2 — Camada de domínio e validação (`src/services/events.ts`)

**O que fazer:**
1. Definir os tipos `EventStatus`, `EventRecord`, `CreateEventInput`, `UpdateEventInput`, `EventDomainError` e o gerador de IDs (`evt_` + 12 hex aleatórios).
2. Implementar as funções puras de parsing, formatação e validação:
   - `parsePriceToCents(raw)` e `formatPriceCents(priceCents)` (aritmética inteira exata).
   - `parseStartsAt(raw)` (ISO-8601 e `datetime-local` no fuso `-03:00`, rejeitando datas de calendário inválidas) e checagem estrita `startsAt > now`.
   - `validateEventInput(input, now)` cobrindo todos os campos de `R01`.
   - `computeAvailableSeats(event)` conforme `R05` (`0` em `cancelled`, `capacity - occupiedSeats` nos demais estados).
3. Implementar as operações de persistência no PostgreSQL:
   - `createEvent(organizerId, input, now?)` (sempre `status = 'draft'`, `occupied_seats = 0`).
   - `getEventById(eventId)` e `getOrganizerEventById(eventId, organizerId)`.
   - `listOrganizerEvents(organizerId)` e `listPublishedEvents()`.
   - `updateEvent(eventId, organizerId, input, now?)` usando `withTransaction` + `SELECT ... FOR UPDATE`, validando propriedade, `status !== 'cancelled'`, `R01` (incluindo data futura) e `capacity >= occupied_seats` (`R03`).
   - `publishEvent(eventId, organizerId)` (`draft → published`).
   - `cancelEvent(eventId, organizerId, client?)` (`published → cancelled`, irreversível, aceitando `PoolClient` opcional para composição por `F6`).

**Entrega verificável:**
- `npm run typecheck` e `npm run lint` passam sem erros.
- Testes unitários das funções puras (`parsePriceToCents`, `parseStartsAt`, `validateEventInput`, `computeAvailableSeats`) passam no Vitest.

---

## Etapa 3 — Suporte a formulários no Fastify e contexto de organizador

**O que fazer:**
1. Registrar parser de `application/x-www-form-urlencoded` em `src/app.ts` usando `URLSearchParams` nativo do Node.js 22.
2. Criar `src/middleware/organizerContext.ts` com a resolução do organizador da requisição:
   - Prioriza `request.account` (contrato de sessão transversal de `F2`).
   - Enquanto `F2` não estiver integrada, valida o header `X-Organizer-Id` contra `accounts` exigindo `role = 'organizer'`; recusa ausência de identidade com `401` e conta não-organizadora/inexistente com `403`, sem vazar dados de eventos.

**Entrega verificável:**
- Requisição para rota protegida sem credencial retorna `401`; com `acc_part` retorna `403`; com `acc_orga` resolve o contexto do Organizador A.

---

## Etapa 4 — Views SSR (`src/views/layout.ts` e `src/views/events.ts`)

**O que fazer:**
1. Criar `src/views/layout.ts` com template HTML base, função `escapeHtml` obrigatória em todos os campos renderizados e cabeçalho de navegação simples (`Vitrine`, `Área do Organizador`).
2. Criar `src/views/events.ts` com as renderizações HTML:
   - **Vitrine pública** (`/`): lista apenas eventos publicados com nome, data/hora formatada, local, preço em reais (`R$ XX,XX`) e vagas disponíveis.
   - **Lista do organizador** (`/organizer/events`): lista eventos do organizador com rótulo do estado em pt-BR (`Rascunho`, `Publicado`, `Cancelado`), link para novo evento e link para `/organizer/events/:id`.
   - **Formulário de criação** (`/organizer/events/new`): exibe erros de validação e preserva valores digitados em caso de `422`.
   - **Página de gestão** (`/organizer/events/:id` — `R04`): exibe `#event-summary`, `#event-publish` (somente em `draft`), `#event-edit` (somente em `draft`/`published`; oculto com aviso em `cancelled`), `#event-cancel` (somente em `published`; status irreversível em `cancelled`), `#event-panel` (slot estrutural para `F7`) e `#event-checkin` (slot estrutural para `F5`, exibindo `Evento cancelado` quando cancelado).

**Entrega verificável:**
- HTML renderizado contém todas as seções esperadas (`#event-summary`, `#event-publish`, `#event-edit`, `#event-cancel`, `#event-panel`, `#event-checkin`) e escapa corretamente caracteres especiais (`<`, `>`, `&`, `"`).

---

## Etapa 5 — Rotas HTTP da F1 (`src/routes/events.ts`) e registro em `src/app.ts`

**O que fazer:**
1. Criar `src/routes/events.ts` expondo todas as rotas especificadas na Seção 4 da `spec.md`, com negociação de conteúdo HTML / JSON (`Accept: application/json` ou `Content-Type: application/json`):
   - `GET /` (vitrine pública)
   - `GET /organizer/events`
   - `GET /organizer/events/new`
   - `POST /organizer/events`
   - `GET /organizer/events/:id`
   - `POST /organizer/events/:id/edit` e `PATCH /organizer/events/:id`
   - `POST /organizer/events/:id/publish`
   - `POST /organizer/events/:id/cancel`
2. Registrar `eventRoutes` em `src/app.ts`.
3. Mapear `EventDomainError` consistentemente para códigos HTTP (`422`, `404`, `403`, `409`) tanto em JSON quanto em HTML.

**Entrega verificável:**
- Com `./scripts/up.sh` rodando, criar evento via `curl`, confirmar que nasce `draft` fora de `GET /`, publicar em `/organizer/events/:id/publish`, confirmar aparição em `GET /`, editar preço e lotação, verificar rejeição de data passada e lotação abaixo de `occupied_seats`, e testar cancelamento bloqueando edição/republicação/vitrine.

---

## Etapa 6 — Suíte de testes automatizados e validação nos gates

**O que fazer:**
1. Criar `tests/events.test.ts` com Vitest cobrindo:
   - Validações puras de `R01` (nome, local, data passada/inválida/futura, lotação `< 1`/float/inteira, preço `<= 0`/string pt-BR/centavos).
   - Fluxo HTTP completo via `app.inject()` contra o banco (criação em `draft`, visibilidade na vitrine, publicação, edição com data futura/passada, redução/aumento de lotação frente a `occupied_seats`, alteração de preço, cancelamento irreversível, página de gestão `/organizer/events/:id` e isolamento entre `acc_orga` e `acc_orgb`).
   - Garantir que os testes sejam limpos/isolados (removendo ou usando dados próprios sem poluir a seed).
2. Executar `./scripts/gates.sh` e confirmar que `typecheck`, `lint` e `vitest run` passam com exit code `0`.

**Entrega verificável:**
- `./scripts/gates.sh` retorna exit code `0` com todos os testes de `health.test.ts` e `events.test.ts` aprovados.
- Ambiente sobe limpo com `./scripts/down.sh && ./scripts/up.sh` pronto para avaliação independente contra `features/f1-eventos/contrato.md`.

# Plano de Implementação — F3: Compras e Vagas

> **Feature:** `F3` — Compras e Vagas (`R05`, `R06`, `R07`, `R08`, `R09`)  
> **Wave:** 1 *(depende da Wave 0 integrada na `main`: `F1`, `F2`, `F4`)*  
> **Spec de referência:** [spec.md](file:///home/hermes/catraca/features/f3-compras/spec.md)  
> **Contrato de referência:** [contrato.md](file:///home/hermes/catraca/features/f3-compras/contrato.md)

Este plano organiza a implementação da **F3** em **7 etapas numeradas e verificáveis**. Nenhuma etapa altera destrutivamente os contratos entregues na Wave 0 (`F1`, `F2`, `F4`); cada etapa termina com uma verificação objetiva antes de seguir para a próxima.

---

## Etapa 1 — Migração SQL idempotente da tabela `tickets`

**Objetivo:** criar a estrutura persistente de ingressos no PostgreSQL com integridade referencial, unicidade de código, snapshot de preço e consistência de canal.

**Arquivos envolvidos:**
- `db/migrations/003_f3_tickets.sql` *(novo)*

**Ações:**
1. Criar `db/migrations/003_f3_tickets.sql` com `CREATE TABLE IF NOT EXISTS tickets (...)` contendo:
   - `id TEXT PRIMARY KEY`
   - `event_id TEXT NOT NULL REFERENCES events(id) ON DELETE RESTRICT`
   - `participant_id TEXT NULL REFERENCES accounts(id) ON DELETE RESTRICT`
   - `buyer_email TEXT NULL`
   - `code TEXT NOT NULL UNIQUE`
   - `status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'declined', 'cancelled', 'refunded'))`
   - `price_cents INTEGER NOT NULL CHECK (price_cents > 0)`
   - `checked_in BOOLEAN NOT NULL DEFAULT FALSE`
   - `channel TEXT NOT NULL CHECK (channel IN ('web', 'partner_api'))`
   - `decide_at TIMESTAMPTZ NULL`
   - `resolved_at TIMESTAMPTZ NULL`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
   - `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
   - `CONSTRAINT chk_tickets_channel_owner CHECK ((channel = 'web' AND participant_id IS NOT NULL) OR (channel = 'partner_api' AND participant_id IS NULL))`
2. Criar os índices idempotentes `idx_tickets_event_id_status` e `idx_tickets_participant_id_created_at` (índice parcial `WHERE participant_id IS NOT NULL`).

**Entrega verificável:**
- `./scripts/up.sh` executa sem erros duas vezes consecutivas (idempotência).
- `docker compose exec -T db psql -U catraca -d catraca -c "\d tickets"` lista todas as colunas, constraints `CHECK`, `UNIQUE(code)`, FKs e índices.
- Tentativa via `psql` de inserir status fora do domínio, `price_cents = 0` ou `channel = 'partner_api'` com `participant_id` preenchido falha por violação de constraint.

---

## Etapa 2 — Domínio base: tipos, erros, código único (`R09`) e função canônica de vagas (`R05`)

**Objetivo:** estabelecer a camada pura de domínio da F3 em `src/services/tickets.ts`, sem acoplamento HTTP.

**Arquivos envolvidos:**
- `src/services/tickets.ts` *(novo)*

**Ações:**
1. Definir tipos públicos (`TicketStatus`, `TicketChannel`, `TicketRecord`, `TicketWithEventContext`, `SeatSummary`, `EventTicketStats`, `PurchaseTicketInput`, `PurchaseTicketResult`) e constante `TICKET_STATUS_LABELS` com os 5 rótulos literais pt-BR (`pendente`, `confirmado`, `recusado`, `cancelado`, `estornado`).
2. Implementar a classe `PurchaseDomainError` com os códigos canônicos alinhados à `F3` e à `F8`:
   - `"invalid_request"` (`422`, com `reason?: "invalid_card_number" | "invalid_buyer_email"`)
   - `"event_not_available"` (`404`)
   - `"sold_out"` (`409`, mensagem literal `"Ingressos esgotados"`)
3. Implementar os geradores seguros:
   - `generateTicketId()`: `tkt_${crypto.randomBytes(6).toString("hex")}`.
   - `generateTicketCode()`: 8 caracteres aleatórios usando `crypto.randomBytes(8)` sobre o alfabeto `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` (sem `0/O/1/I`).
4. Implementar a função canônica de vagas (`R05`):
   - `computeSeatSummary({ status, capacity, pendingCount, confirmedCount })`: `occupiedSeats = pendingCount + confirmedCount`; `availableSeats = status === 'cancelled' ? 0 : Math.max(0, capacity - occupiedSeats)`.
   - `getEventSeatAvailability(eventId, client?)`: calcula a partir de `events` e `tickets` (`pending` + `confirmed`).

**Entrega verificável:**
- `npm run typecheck` passa sem erros.
- Testes unitários confirmam: `computeSeatSummary` retorna `0` em evento cancelado e `capacity - (pending + confirmed)` nos demais estados; `generateTicketCode` produz 8 caracteres válidos e distintos em amostra de milhares de gerações; `TICKET_STATUS_LABELS` mapeia exatamente os 5 rótulos.

---

## Etapa 3 — Serviço transacional de compra com reserva atômica (`R06`, `R07`, `R03`)

**Objetivo:** implementar `purchaseTicket(input, gateway)` garantindo validação prévia de cartão (`F4`), reserva atômica livre de TOCTOU (`R07`), snapshot de preço (`R03`) e retorno imediato em `pending` (`R06`).

**Arquivos envolvidos:**
- `src/services/tickets.ts` *(alterado)*

**Ações:**
1. Validar entrada **antes** de abrir transação SQL:
   - `gateway.validateCard(input.cardNumber)` (rejeita com `422 invalid_request` / `invalid_card_number` se diferente de 16 dígitos numéricos).
   - No canal `partner_api`, validar `buyerEmail` (regex de e-mail válido, normalizado com `trim().toLowerCase()`; rejeita com `422 invalid_request` / `invalid_buyer_email`).
   - No canal `web`, exigir `participantId` não vazio.
2. Abrir `db.withTransaction(async (client) => { ... })` e executar a reserva atômica de vaga (`R07`):
   ```sql
   UPDATE events
      SET occupied_seats = occupied_seats + 1,
          updated_at = NOW()
    WHERE id = $1
      AND status = 'published'
      AND occupied_seats < capacity
   RETURNING id, name, price_cents, capacity, occupied_seats;
   ```
3. Tratar `rowCount === 0` com desambiguação na mesma conexão (`SELECT id, status FROM events WHERE id = $1`):
   - Ausente, `draft` ou `cancelled` → `throw new PurchaseDomainError("event_not_available", 404, ...)`.
   - `published` (logo sem vaga disponível) → `throw new PurchaseDomainError("sold_out", 409, "Ingressos esgotados")`.
4. Com `rowCount === 1`:
   - Gerar `ticketId = generateTicketId()`.
   - Chamar `const charge = await gateway.submitCharge({ referenceId: ticketId, cardNumber }, client)` dentro da **mesma transação**.
   - Inserir o ingresso em `tickets` com `status = 'pending'`, `price_cents = eventRow.price_cents` (snapshot imutável), `checked_in = FALSE`, `participant_id` (`participantId` em `web`, `null` em `partner_api`), `buyer_email` (`null` em `web`, e-mail normalizado em `partner_api`), `channel`, `decide_at = charge.decideAt` e `code` único com loop de retry protegido por `SAVEPOINT insert_ticket_attempt` (em caso de violação `23505` em `tickets_code_key`).
5. Comitar a transação e retornar imediatamente `{ ticket, event }` sem aguardar a decisão do gateway.

**Entrega verificável:**
- Compra com cartão inválido não abre reserva nem insere em `tickets` ou `payment_charges`.
- Compra em evento `draft`, `cancelled` ou inexistente lança `event_not_available` (`404`).
- Compra válida em evento `published` com vaga responde em `< 1s` com `status = 'pending'`, incrementa `events.occupied_seats` em `+1` e grava `tickets.price_cents` igual ao preço vigente do evento.
- Compra em evento com `occupied_seats = capacity` lança `sold_out` (`409`).

---

## Etapa 4 — Resolução assíncrona do gateway (`R08`, guarda `R11`) e contratos para a Wave 2

**Objetivo:** implementar a reconciliação transacional das respostas de `F4` e as funções de leitura/mutação consumidas por `F5`, `F6`, `F7` e `F8`.

**Arquivos envolvidos:**
- `src/services/tickets.ts` *(alterado)*

**Ações:**
1. Implementar `applyGatewayDecision(decisionEvent: PaymentDecisionEvent): Promise<boolean>`:
   - Abre transação `db.withTransaction`.
   - Consulta `event_id` do ticket (`SELECT event_id FROM tickets WHERE id = $1`); se ausente, retorna `false` (*no-op*).
   - Bloqueia a linha do evento primeiro (`SELECT id, status, occupied_seats FROM events WHERE id = $1 FOR UPDATE`) para manter ordem canônica de locks (`events → tickets`) e impedir deadlocks.
   - Se `event.status === 'cancelled'`, ignora a decisão e retorna `false` (guarda `R11`).
   - Se `decision === 'approved'`: executa `UPDATE tickets SET status = 'confirmed', resolved_at = $2, updated_at = NOW() WHERE id = $1 AND status = 'pending' RETURNING id` (mantém `occupied_seats`).
   - Se `decision === 'declined'`: executa `UPDATE tickets SET status = 'declined', resolved_at = $2, updated_at = NOW() WHERE id = $1 AND status = 'pending' RETURNING id`; **somente se `rowCount === 1`**, executa `UPDATE events SET occupied_seats = GREATEST(0, occupied_seats - 1), updated_at = NOW() WHERE id = $1`.
2. Implementar as funções de consulta e mutação para `F3` e Wave 2:
   - `listParticipantTickets(participantId)` — consulta escopada `WHERE t.participant_id = $1 ORDER BY t.created_at DESC, t.id DESC` com `JOIN events` para "Meus ingressos".
   - `getTicketById(ticketId, client?)` — qualquer canal (`D9: F3 → F8`).
   - `findTicketByCodeWithEvent(code, client?)` e `markTicketCheckedIn(ticketId, eventId, client?)` (`D3: F3 → F5`).
   - `cancelEventTickets(eventId, client)` — transição em lote `confirmed → refunded`, `pending → cancelled`, preservando `declined` e zerando `events.occupied_seats = 0` (`D5: F3 → F6`).
   - `listTicketsByEventId(eventId, client?)` e `getEventTicketStats(eventId, client?)` (`D7: F3 → F7`).

**Entrega verificável:**
- Decisão `approved` muda `pending → confirmed` sem alterar `occupied_seats`.
- Decisão `declined` muda `pending → declined` e decrementa `occupied_seats` em exatamente `1`.
- Reexecutar a mesma decisão `declined` (idempotência) ou entregar decisão tardia sobre ingresso `cancelled`/`refunded` (ou evento `cancelled`) não altera status nem decrementa `occupied_seats`.

---

## Etapa 5 — Views SSR: Vitrine com compra/`Ingressos esgotados` e página "Meus ingressos"

**Objetivo:** entregar a interface web SSR da compra na vitrine (`R06`, `R07`) e da listagem de ingressos do participante (`R09`).

**Arquivos envolvidos:**
- `src/views/tickets.ts` *(novo)*
- `src/views/events.ts` *(alterado)*
- `src/views/layout.ts` *(ajuste leve opcional de estilos para badges de status de ingresso e aviso de esgotado)*

**Ações:**
1. Criar `src/views/tickets.ts` com `renderMyTicketsPage(tickets, auth)`:
   - Usa `renderLayout({ title: "Meus ingressos", auth, body })` e `escapeHtml` em todos os campos.
   - Renderiza tabela/cards contendo para cada ingresso: **nome do evento**, **status em português** (`pendente`, `confirmado`, `recusado`, `cancelado` ou `estornado`) e **código único** (`<code>...</code>`), além do preço pago formatado.
   - Renderiza mensagem vazia amigável com link para `/` quando o participante ainda não possui ingressos.
2. Atualizar `renderPublicShowcase` em `src/views/events.ts` mantendo 100% de compatibilidade com chamadas existentes da `F1`:
   - Para cada evento publicado:
     - Se `event.availableSeats === 0`: renderiza literalmente **`Ingressos esgotados`** (sem formulário nem botão de compra).
     - Se `event.availableSeats > 0` e `auth?.role === 'participant'`: renderiza `<form method="POST" action="/events/${safeId}/purchase">` com `<input name="cardNumber" ...>` e botão `Comprar ingresso`.
     - Se `event.availableSeats > 0` e `auth?.role !== 'participant'`: renderiza indicação/link para login/cadastro de participante (`/login`, `/register`) quando visitante.
   - Aceitar parâmetro opcional `purchaseFeedback?: { eventId?: string; error?: string; cardNumber?: string }` para re-renderizar a vitrine em erros `422` (cartão inválido) e `409` (`Ingressos esgotados`) no fluxo HTML.

**Entrega verificável:**
- HTML da vitrine exibe `Ingressos esgotados` (literal) para evento com 0 vagas e formulário `POST /events/:id/purchase` para participante quando há vagas.
- HTML de "Meus ingressos" escapa caracteres especiais (XSS) e exibe evento, código único e todos os 5 rótulos pt-BR corretamente.
- Testes existentes de `F1` (`tests/events.test.ts`) continuam 100% verdes.

---

## Etapa 6 — Rotas HTTP (`src/routes/tickets.ts`), resolução preguiçosa e integração em `src/app.ts`

**Objetivo:** expor as rotas de compra e "Meus ingressos" no Fastify e conectar o handler de decisão da `F3` ao `app.gateway` da `F4`.

**Arquivos envolvidos:**
- `src/routes/tickets.ts` *(novo)*
- `src/routes/events.ts` *(alterado — acionar `tryResolveDueCharges` nas leituras)*
- `src/app.ts` *(alterado — registrar handler no gateway e registrar `ticketRoutes`)*

**Ações:**
1. Criar helper seguro `tryResolveDueCharges(app: FastifyInstance)` que executa `await app.gateway.resolveDueCharges()` e captura graciosamente apenas falhas de indisponibilidade de banco em testes unitários offline sem PostgreSQL (logando em debug e nunca mascarando erros de negócio quando o PostgreSQL está ativo).
2. Criar plugin `ticketRoutes` em `src/routes/tickets.ts`:
   - `POST /events/:eventId/purchase` com `{ preHandler: requireParticipant }`:
     - Extrai `cardNumber` do body (suporta `application/x-www-form-urlencoded` e `application/json`).
     - Chama `purchaseTicket({ channel: "web", eventId, participantId: request.auth.user!.id, cardNumber }, app.gateway)`.
     - Sucesso: `202` JSON (`{ ticketId, code, eventId, status: "pending", priceCents, checkedIn: false }`) se `wantsJson(request)`, ou `303 See Other` → `/my-tickets` em HTML.
     - Erros `PurchaseDomainError`:
       - `invalid_request` → `422` JSON ou `422` HTML na vitrine com erro de cartão.
       - `event_not_available` → `404` JSON ou `404` HTML.
       - `sold_out` → `409` JSON (`{ error: "sold_out", message: "Ingressos esgotados" }`) ou `409` HTML contendo literalmente `Ingressos esgotados`.
   - `GET /my-tickets` com `{ preHandler: requireParticipant }`:
     - Chama `await tryResolveDueCharges(app)` antes de consultar `listParticipantTickets(request.auth.user!.id)`.
     - Retorna `200` JSON (`{ tickets }`) se `wantsJson(request)` ou `200` HTML (`renderMyTicketsPage`).
3. Em `src/routes/events.ts`, chamar `await tryResolveDueCharges(app)` em `GET /` e `GET /organizer/events/:id` antes de consultar eventos para que vagas liberadas por recusa apareçam imediatamente ao recarregar.
4. Em `src/app.ts`:
   - Logo após `registerGateway(app, ...)`, registrar o handler de decisão da `F3`:
     ```ts
     app.gateway.registerDecisionHandler(async (event) => {
       await applyGatewayDecision(event);
     });
     ```
   - Registrar `app.register(ticketRoutes)`.

**Entrega verificável:**
- Com `./scripts/up.sh` ativo, comprar pela vitrine (HTML e JSON), recarregar `GET /my-tickets` após 5s e observar transição `pendente → confirmado` (cartão `0001`) e `pendente → recusado` + liberação de vaga (cartão `0002`).
- Visitante em `GET /my-tickets` ou `POST /events/:id/purchase` recebe `401`; organizador recebe `403`.

---

## Etapa 7 — Suíte de testes automatizados (incluindo concorrência `R07`) e validação nos gates

**Objetivo:** comprovar de forma automatizada e repetível todos os critérios `F3-CA01`–`F3-CA08`, os cross-feature `CF-01`, `CF-02`, `CF-03`, `CF-12` e a prova sob concorrência real de `R07`.

**Arquivos envolvidos:**
- `tests/tickets.unit.test.ts` *(novo)*
- `tests/tickets.integration.test.ts` *(novo)*
- `tests/tickets.concurrency.test.ts` *(novo)*

**Ações:**
1. **`tests/tickets.unit.test.ts` (determinísticos, sem banco):**
   - `computeSeatSummary` (`R05`, incluindo evento cancelado = 0).
   - `generateTicketCode` (formato, alfabeto sem ambiguidade, alta unicidade).
   - `TICKET_STATUS_LABELS` e `renderMyTicketsPage` (5 rótulos pt-BR e escape HTML).
   - `renderPublicShowcase` (renderização de `Ingressos esgotados` com 0 vagas vs. formulário de compra para participante com vagas > 0).
2. **`tests/tickets.integration.test.ts` (contra PostgreSQL real via `app.inject()`, usando override curto de latência quando aplicável e limpeza determinística dos registros de teste):**
   - `F3-CA01` + `CF-01`: compra válida nasce `pending`, ocupa vaga e responde imediatamente; `draft` é recusado (`404`) até ser publicado.
   - `F3-CA02`: cartões inválidos retornam `422` sem criar ingresso nem alterar `occupied_seats`.
   - `F3-CA03`: evento inexistente, `draft` e `cancelled` retornam `404 event_not_available`.
   - `F3-CA04` + `CF-03`: aprovação (`0001`) confirma e mantém vaga; recusa (`0002` / `0004`) recusa e libera vaga; guarda `status = 'pending'` ignora decisão tardia quando ingresso já está `cancelled` ou evento está `cancelled`.
   - `F3-CA05`: esgotado (inclusive com vagas ocupadas por `pending`) exibe `Ingressos esgotados` na vitrine e retorna `409 sold_out`.
   - `F3-CA07` + `CF-12`: isolamento de `/my-tickets` entre participante recém-cadastrado, outro participante e ingresso de canal `partner_api`; bloqueio `401`/`403` para visitante/organizador.
   - `F3-CA08`: snapshot de preço (`R$ 100,00` antes da edição permanece `10000`; nova compra após edição grava `15000`).
   - `CF-02`: redução de lotação abaixo de `occupied_seats` via `F1` retorna `422`; aumento de lotação libera novas compras em `F3`.
   - Contratos para Wave 2: `getTicketById` (ambos os canais), `findTicketByCodeWithEvent`, `markTicketCheckedIn`, `cancelEventTickets` e `getEventTicketStats`.
3. **`tests/tickets.concurrency.test.ts` (prova automatizada de `R07` — `F3-CA06`):**
   - Contra PostgreSQL real (ou rodando em múltiplas rodadas com eventos novos de lotação 5): dispara `Promise.all` com **30 compras simultâneas** (tanto via `POST /events/:eventId/purchase` quanto via `purchaseTicket` no canal `partner_api`) em pelo menos **3 rodadas independentes**.
   - Asserts obrigatórios em cada rodada:
     - exatamente **5** respostas `202` (aceitas em `pending`) e **25** respostas `409` (`sold_out`);
     - no PostgreSQL: `events.occupied_seats === 5`, `COUNT(*) FROM tickets WHERE event_id = $1 === 5`, `COUNT(DISTINCT code) === 5` e `occupied_seats <= capacity`.
4. Executar `./scripts/gates.sh` e validar `typecheck` + `lint` + `vitest run` com exit code `0`.
5. Executar `./scripts/down.sh && ./scripts/up.sh` e verificar o fluxo real no modo padrão (sem overrides de latência) antes do commit da implementação.

**Critério de conclusão:**
- `./scripts/gates.sh` passa integralmente (`0` erros, todas as suítes `F1`, `F2`, `F4` e `F3` verdes).
- `./scripts/up.sh` sobe limpo em modo simulado padrão, pronto para avaliação independente contra [contrato.md](file:///home/hermes/catraca/features/f3-compras/contrato.md).

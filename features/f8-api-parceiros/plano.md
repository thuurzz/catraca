# Plano de Implementação — F8: API de Parceiros

> **Feature:** `F8` — API de Parceiros (`R02`, `R05`, `R06`, `R07`, `R08`, `R09`, `R11`)  
> **Wave:** 2 *(paralela com `F5`, `F6` e `F7` a partir da `main` pós-Wave 1)*  
> **Spec de referência:** [spec.md](file:///home/hermes/catraca/features/f8-api-parceiros/spec.md)  
> **Contrato de referência:** [contrato.md](file:///home/hermes/catraca/features/f8-api-parceiros/contrato.md)

Este plano divide a implementação da **F8** em **6 etapas numeradas e verificáveis**. Nenhuma etapa cria migração SQL nem altera os contratos já entregues pelas Waves 0 e 1 (`F1`, `F2`, `F3`, `F4`); todas reutilizam diretamente `src/services/events.ts`, `src/services/tickets.ts` e a tabela `partner_keys` já presente em `db/schema.sql` e `db/seed.sql`.

---

## Etapa 1 — Serviço de verificação da chave de parceiro (`partner_keys`)

**Objetivo:** implementar a consulta e validação de chaves `X-Api-Key` de forma segura, reutilizando a tabela `partner_keys` da seed/schema e preservando compatibilidade com override de ambiente.

**Arquivos envolvidos:**
- `src/services/partnerKeys.ts` *(novo)*

**Ações:**
1. Criar a função `verifyPartnerApiKey(apiKey: string): Promise<boolean>` em `src/services/partnerKeys.ts`:
   - Rejeitar imediatamente se `apiKey.trim().length === 0`.
   - Consultar `SELECT id, active FROM partner_keys WHERE api_key = $1` via `db.query`.
   - Se a linha existir, retornar `Boolean(row.active)` (garantindo que chaves explicitamente desativadas no banco nunca sejam aceitas).
   - Se a linha não existir e `process.env.PARTNER_API_KEY` estiver definida e não vazia, comparar com `config.partnerApiKey` usando `crypto.timingSafeEqual` (após checar igualdade de comprimento em bytes UTF-8).
   - Caso contrário, retornar `false`.
2. Exportar o tipo `PartnerKeyVerifier = (apiKey: string) => Promise<boolean>` para facilitar injeção em testes unitários sem acoplamento rígido.

**Entrega verificável:**
- `npm run typecheck` passa sem erros.
- `verifyPartnerApiKey("partner-key-catraca-123")` retorna `true` com a seed aplicada; chave inexistente ou chave com `active = FALSE` retorna `false`.

---

## Etapa 2 — Middleware `onRequest` de autenticação `X-Api-Key`

**Objetivo:** garantir que todas as requisições sob `/api/partner/*` exijam `X-Api-Key` válida **antes** do parsing do corpo HTTP, assegurando precedência absoluta de `401 {"error":"unauthorized"}` sobre `422`, `404` e `409`.

**Arquivos envolvidos:**
- `src/middleware/partnerAuth.ts` *(novo)*

**Ações:**
1. Implementar `createRequirePartnerApiKey(verifier: PartnerKeyVerifier = verifyPartnerApiKey)` e exportar a instância padrão `requirePartnerApiKey`:
   - Ler `request.headers["x-api-key"]`.
   - Se ausente, array (duplicado), não-string ou vazio/somente espaços, responder imediatamente `reply.code(401).send({ error: "unauthorized" })`.
   - Chamar `await verifier(apiKey)`; se `false`, responder imediatamente `reply.code(401).send({ error: "unauthorized" })`.
   - Se `true`, permitir que o ciclo de vida do Fastify prossiga normalmente.
2. Garantir que o corpo de resposta de erro seja **exatamente** `{"error":"unauthorized"}`, sem campos extras.

**Entrega verificável:**
- `npm run typecheck` passa sem erros.
- Requisição sem header `X-Api-Key` ou com chave errada — inclusive acompanhada de JSON malformado — é interceptada em `onRequest` com HTTP `401` e corpo exato `{"error":"unauthorized"}`.

---

## Etapa 3 — Plugin encapsulado das 3 rotas da API de Parceiros

**Objetivo:** expor exatamente o contrato fixo das 3 rotas em `src/routes/partner.ts`, reutilizando `F1` e `F3` sem duplicação de lógica e garantindo a ordem exata dos códigos de erro (`401` → `422` → `404` → `409`).

**Arquivos envolvidos:**
- `src/routes/partner.ts` *(novo)*

**Ações:**
1. Criar o plugin encapsulado `partnerRoutes(app: FastifyInstance)` contendo:
   - `app.addHook("onRequest", requirePartnerApiKey)` — aplica `401` a todas as rotas do plugin antes de qualquer body parser.
   - `app.setErrorHandler((error, _request, reply) => { ... })` — converte erros de parsing de JSON, corpo vazio, `Content-Type` não suportado ou validação do Fastify (`FST_ERR_CTP_INVALID_JSON_BODY`, `FST_ERR_CTP_EMPTY_JSON_BODY`, `FST_ERR_CTP_INVALID_MEDIA_TYPE`, `FST_ERR_VALIDATION` ou `error.statusCode === 400 || error.statusCode === 415`) em `422` com corpo exato `{"error":"invalid_request"}`, delegando erros inesperados (`5xx`) ao tratamento padrão.
2. Implementar **Rota 1 — `GET /api/partner/events`**:
   - Chamar `await tryResolveDueCharges(app)` (de `src/routes/tickets.ts`).
   - Chamar `const events = await listPublishedEvents()` (de `src/services/events.ts`).
   - Projetar cada `EventRecord` para exatamente os 5 campos do contrato fixo:
     `{ id, name, startsAt, priceCents, availableSeats }`.
   - Retornar `reply.code(200).send(payload)`.
3. Implementar **Rota 2 — `POST /api/partner/events/:eventId/purchases`**:
   - Validar que `request.body` é objeto plano (`typeof body === "object" && body !== null && !Array.isArray(body)`); caso contrário, responder `reply.code(422).send({ error: "invalid_request" })`.
   - Chamar `purchaseTicket({ channel: "partner_api", eventId: request.params.eventId, buyerEmail: body.buyerEmail, cardNumber: body.cardNumber }, app.gateway)` (de `src/services/tickets.ts`).
   - No sucesso, responder `reply.code(202).send({ ticketId: ticket.id, code: ticket.code, status: ticket.status })` (onde `status` é `"pending"`).
   - No `catch`: se `err instanceof PurchaseDomainError`, responder `reply.code(err.statusCode).send({ error: err.code })`, produzindo exatamente:
     - `422 {"error":"invalid_request"}`
     - `404 {"error":"event_not_available"}`
     - `409 {"error":"sold_out"}`
4. Implementar **Rota 3 — `GET /api/partner/tickets/:ticketId`**:
   - Chamar `await tryResolveDueCharges(app)`.
   - Chamar `const ticket = await getTicketById(request.params.ticketId)` (de `src/services/tickets.ts`), sem filtrar por `channel` nem `participant_id`.
   - Se `ticket === null`, responder `reply.code(404).send({ error: "ticket_not_found" })`.
   - Caso contrário, responder `reply.code(200).send({ ticketId: ticket.id, code: ticket.code, eventId: ticket.eventId, status: ticket.status, checkedIn: ticket.checkedIn })`.

**Entrega verificável:**
- `npm run typecheck` e `npm run lint` passam sem avisos nem erros.
- Nenhuma lógica SQL de eventos/ingressos nem regra de cartão/lotação foi duplicada em `src/routes/partner.ts`.

---

## Etapa 4 — Registro do plugin em `src/app.ts`

**Objetivo:** expor `partnerRoutes` na instância Fastify da aplicação sem alterar comportamento de nenhuma rota de `F1`, `F2`, `F3` ou `F4`.

**Arquivos envolvidos:**
- `src/app.ts` *(alterado)*

**Ações:**
1. Importar `partnerRoutes` de `./routes/partner`.
2. Registrar `app.register(partnerRoutes)` junto aos demais registros de rotas (`healthRoutes`, `authRoutes`, `eventRoutes`, `ticketRoutes`).
3. Confirmar que os hooks globais de `F2` (`loadSession` e `organizerPrefixGuard`) continuam sem interferir em `/api/partner/*`.

**Entrega verificável:**
- `npm run typecheck` passa sem erros.
- Todos os testes existentes de `F1`, `F2`, `F3`, `F4` e `health` continuam passando integralmente (`npm test`).

---

## Etapa 5 — Suíte de testes automatizados da F8

**Objetivo:** cobrir integralmente os critérios `F8-CA01` a `F8-CA06` e cross-feature `CF-09`, `CF-10` e `CF-15` na suíte Vitest, incluindo teste de concorrência real (`30 × 5` em 2 rodadas independentes).

**Arquivos envolvidos:**
- `tests/f8-partner-api.test.ts` *(novo)*

**Ações:**
1. Escrever testes automatizados exercitando `buildApp()` contra o PostgreSQL com gateway de latência configurável para agilidade em CI/gates:
   - **Autenticação (`F8-CA01`):** ausência de `X-Api-Key`, valor vazio, chave inválida e chave desativada (`active = FALSE`) nas 3 rotas → `401 {"error":"unauthorized"}`.
   - **Listagem (`F8-CA02`, `CF-09`):** `draft` e `cancelled` ausentes; `published` presente com exatamente as 5 chaves (`id`, `name`, `startsAt`, `priceCents`, `availableSeats`); `availableSeats` atualizado após compra e após recusa.
   - **Compra válida (`F8-CA03`, `CF-10`):** resposta imediata `202` com exatamente `{ ticketId, code, status: "pending" }`, vaga ocupada imediatamente, `participant_id IS NULL`, `channel = 'partner_api'`, não aparece em `GET /my-tickets` de participante.
   - **Ordem exata de erros (`F8-CA01`, `F8-CA04`):** matriz completa comprovando `401` antes de `422`/`404`/`409` (inclusive com JSON quebrado), `422` antes de `404`/`409` (JSON quebrado, corpo vazio, array, campo ausente, e-mail inválido, cartão diferente de 16 dígitos), `404` para evento inexistente/`draft`/`cancelled` antes de `409`, e `409` para evento `published` esgotado.
   - **Consulta de ingressos (`F8-CA06`, `CF-10`):** `200` com exatamente `{ ticketId, code, eventId, status, checkedIn }` para ingressos da API e da vitrine; transição `pending → confirmed` e `pending → declined` (com liberação de vaga); `404 {"error":"ticket_not_found"}` para ID inexistente.
   - **Concorrência 30×5 em 2 rodadas (`F8-CA05`):** 2 eventos publicados novos de lotação 5, disparando 30 `POST /api/partner/events/:id/purchases` simultâneos em cada rodada → exatamente `5` respostas `202` e `25` respostas `409` (`{"error":"sold_out"}`), com `occupied_seats === 5` e `availableSeats === 0`.
   - **Integração cross-feature (`CF-15`):** ingresso comprado exclusivamente pela API contabilizado em `getEventTicketStats`, aceito por `markTicketCheckedIn` (refletindo `checkedIn: true` em `GET /api/partner/tickets/:id`) e transicionado em `cancelEventTickets` (`refunded` / `cancelled` refletidos na consulta da API).

**Entrega verificável:**
- `npx vitest run tests/f8-partner-api.test.ts` passa com 100% dos casos aprovados.

---

## Etapa 6 — Gates do harness e verificação smoke no ambiente Docker

**Objetivo:** assegurar qualidade global, ausência de regressões nas features anteriores e funcionamento real no ambiente padrão (`GATEWAY_MODE=simulated`).

**Arquivos envolvidos:**
- *(nenhum novo arquivo — apenas execução de verificações)*

**Ações:**
1. Executar `./scripts/gates.sh` (`typecheck` → `lint` → `vitest run`) e confirmar exit code `0`.
2. Subir o ambiente completo com `./scripts/up.sh` e confirmar via `curl` o funcionamento básico das 3 rotas (`/api/partner/events`, `/api/partner/events/{eventId}/purchases`, `/api/partner/tickets/{ticketId}`) e `401 {"error":"unauthorized"}` sem chave.
3. Revisar `git status` e `git diff` para garantir escopo limpo, sem alterações indevidas em artefatos fora da `F8`.

**Entrega verificável:**
- `./scripts/gates.sh` passa com exit code `0`.
- Smoke via `curl` contra `http://localhost:3000/api/partner/*` responde conforme o contrato fixo e o branch fica pronto para avaliação independente contra [contrato.md](file:///home/hermes/catraca/features/f8-api-parceiros/contrato.md).

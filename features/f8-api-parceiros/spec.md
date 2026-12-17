# Especificação Técnica — F8: API de Parceiros

> **Feature:** `F8` — API de Parceiros  
> **Wave:** 2 *(desenvolvida em paralelo com `F5`, `F6` e `F7` a partir da `main` pós-Wave 1)*  
> **Regras do PRD:** Contrato fixo *(expondo `R02`, `R05`, `R06`, `R07`, `R08`, `R09`, `R11`)*  
> **Critérios do PRD:** `F8-CA01` a `F8-CA06` + cross-feature `CF-09`, `CF-10`, `CF-15`  
> **Dependências consumidas:** `D8: F1 → F8` (eventos à venda) e `D9: F3 → F8` (vagas, compra transacional e consulta de ingresso)  
> **Plano de referência:** [plano.md](file:///home/hermes/catraca/features/f8-api-parceiros/plano.md)  
> **Contrato de referência:** [contrato.md](file:///home/hermes/catraca/features/f8-api-parceiros/contrato.md)

---

## 1. Objetivo e Escopo

A feature **F8** expõe a **API HTTP/JSON de Parceiros** da Catraca sob o prefixo `/api/partner`, seguindo rigorosamente o **contrato fixo** definido no brief (`docs/enunciado.md`) e no PRD (`prd/PRD.md`). Esse contrato é fixo porque o avaliador automatizado e parceiros externos interagem diretamente com ele pela linha de comando (`curl`).

### O que F8 entrega
1. **Autenticação obrigatória por `X-Api-Key`** em todas as rotas de `/api/partner/*`, validada antes da leitura/parsing do corpo HTTP e respondendo `401` com `{"error":"unauthorized"}` quando ausente ou inválida.
2. **As 3 rotas do contrato fixo:**
   - `GET /api/partner/events`
   - `POST /api/partner/events/{eventId}/purchases`
   - `GET /api/partner/tickets/{ticketId}`
3. **Ordem exata e determinística de validação de erros** (`401` → `422` → `404` → `409`).
4. **Reuso integral da lógica de domínio de `F1` (`src/services/events.ts`) e `F3` (`src/services/tickets.ts`)**, garantindo sem duplicação que compras pela API não se vinculem a contas de participante, mas participem normalmente de lotação (`R05`, `R07`), painel (`R12`), check-in (`R10`) e cancelamento (`R11`).

### Fora de escopo de F8
- Criação, edição, revogação ou rotação dinâmica de chaves `X-Api-Key` via interface ou endpoint.
- Webhooks, notificações ou envio de e-mail para `buyerEmail`.
- Paginação, filtros por query string ou ordenação customizada em `GET /api/partner/events`.
- Compra de mais de 1 ingresso por requisição ou cancelamento/estorno de ingresso individual pela API.
- Qualquer alteração em tabelas de banco de dados ou nos contratos públicos já entregues por `F1`, `F2`, `F3` e `F4`.

---

## 2. Contrato Fixo da API de Parceiros (Normativo)

Esta seção transcreve **integralmente** o contrato fixo definido em `docs/enunciado.md` e `prd/PRD.md`. Nenhuma variação em nomes de campos, tipos, códigos de status HTTP ou códigos de erro é permitida.

### 2.1 Regras Transversais do Contrato

- **Autenticação (`X-Api-Key`):** toda rota exige o cabeçalho HTTP `X-Api-Key` com a chave de parceiro documentada no `README.md` e inserida na seed (`partner-key-catraca-123`). Sem o cabeçalho, com valor vazio ou com chave inválida, a resposta é **sempre**:
  - **Status:** `401 Unauthorized`
  - **Corpo exato:**
    ```json
    {"error":"unauthorized"}
    ```
- **Formato dos IDs:** `id`, `ticketId` e `eventId` são **strings** (seguindo os geradores já adotados por `F1` e `F3`, ex.: `evt_...`, `tkt_...`).
- **Formato de resposta:** todas as respostas (sucesso e erro) retornam `Content-Type: application/json; charset=utf-8` com **apenas** os campos especificados pelo contrato fixo (sem campos extras de erro como `message` ou `reason` e sem campos internos de entidade).
- **Equivalência operacional entre canais:** compras feitas pela API **não ficam vinculadas a contas de participante** (`participantId = null`), mas **valem para lotação, painel, check-in e cancelamento exatamente como as da vitrine**.

---

### 2.2 Rota 1 — Listagem de Eventos à Venda

- **Método e caminho:** `GET /api/partner/events`
- **Autenticação:** header `X-Api-Key` obrigatório (`401 {"error":"unauthorized"}` se ausente ou inválido).
- **Regra de filtragem (`R02`, `R11`):** retorna **exclusivamente** eventos no estado `published` (publicados e não cancelados). Eventos em `draft` ou `cancelled` nunca aparecem.
- **Resposta de sucesso (`200 OK`):** array JSON (ou `[]` quando não houver eventos à venda):

```json
[
  {
    "id": "evt_8f2k",
    "name": "Jazz no Porão",
    "startsAt": "2026-12-05T21:00:00-03:00",
    "priceCents": 10000,
    "availableSeats": 2
  }
]
```

| Campo | Tipo JSON | Regra / Origem |
|---|---|---|
| `id` | `string` | Identificador do evento (`EventRecord.id`) |
| `name` | `string` | Nome do evento (`EventRecord.name`) |
| `startsAt` | `string` | Data e hora de início em formato ISO-8601 (`EventRecord.startsAt`) |
| `priceCents` | `integer` (`> 0`) | Preço vigente em centavos (`EventRecord.priceCents`) |
| `availableSeats` | `integer` (`>= 0`) | Vagas disponíveis conforme `R05`: `capacity - (pending + confirmed)` (`EventRecord.availableSeats`) |

> **Observação:** Campos internos de `EventRecord` (`organizerId`, `location`, `capacity`, `status`, `occupiedSeats`, `createdAt`, `updatedAt`) **não** são incluídos na resposta de `GET /api/partner/events`.

---

### 2.3 Rota 2 — Compra de Um Ingresso

- **Método e caminho:** `POST /api/partner/events/{eventId}/purchases`
- **Autenticação:** header `X-Api-Key` obrigatório (`401 {"error":"unauthorized"}` se ausente ou inválido).
- **Cabeçalho de entrada:** `Content-Type: application/json`
- **Corpo da requisição:**

```json
{ "buyerEmail": "ana@example.com", "cardNumber": "4000000000000001" }
```

- **Resposta de sucesso (`202 Accepted`):** resposta **imediata**, sem aguardar a decisão do gateway (`R06`), já ocupando 1 vaga (`R05`) e com código único (`R09`):

```json
{ "ticketId": "tkt_51xq", "code": "K7Q2M9XA", "status": "pending" }
```

| Campo | Tipo JSON | Regra / Origem |
|---|---|---|
| `ticketId` | `string` | Identificador único do ingresso criado (`TicketRecord.id`) |
| `code` | `string` | Código único do ingresso usado no check-in (`TicketRecord.code`) |
| `status` | `string` | Sempre `"pending"` na criação (`TicketRecord.status`) |

- **Ordem obrigatória de verificação de erros:** depois da chave `X-Api-Key`, os erros da compra são verificados **estritamente nesta ordem**:

| Ordem | Condição | Status HTTP | Corpo JSON exato |
|---:|---|---:|---|
| **0** | Cabeçalho `X-Api-Key` ausente, vazio ou inválido | `401` | `{"error":"unauthorized"}` |
| **1** | Corpo inválido: JSON malformado, corpo vazio/não-objeto, `Content-Type` inválido, campo obrigatório faltando (`buyerEmail` ou `cardNumber`), `buyerEmail` mal formado ou `cardNumber` diferente de exatos 16 dígitos numéricos | `422` | `{"error":"invalid_request"}` |
| **2** | Evento inexistente, em rascunho (`draft`) ou cancelado (`cancelled`) | `404` | `{"error":"event_not_available"}` |
| **3** | Falta de vaga disponível (`availableSeats === 0`, inclusive quando todas as vagas estão ocupadas por `pending`) | `409` | `{"error":"sold_out"}` |

> **Regra de unicidade de quantidade (`R06`):** cada requisição compra exatamente **1** ingresso; campos extras eventualmente enviados no payload (ex.: `quantity`) são ignorados.

---

### 2.4 Rota 3 — Consulta de Um Ingresso (Qualquer Canal de Venda)

- **Método e caminho:** `GET /api/partner/tickets/{ticketId}`
- **Autenticação:** header `X-Api-Key` obrigatório (`401 {"error":"unauthorized"}` se ausente ou inválido).
- **Escopo:** consulta ingressos de **qualquer canal de venda** — tanto compras feitas pela API de parceiros (`channel = 'partner_api'`) quanto compras feitas pela vitrine web (`channel = 'web'`).
- **Resposta de sucesso (`200 OK`):**

```json
{ "ticketId": "tkt_51xq", "code": "K7Q2M9XA", "eventId": "evt_8f2k", "status": "confirmed", "checkedIn": false }
```

| Campo | Tipo JSON | Regra / Origem |
|---|---|---|
| `ticketId` | `string` | Identificador do ingresso (`TicketRecord.id`) |
| `code` | `string` | Código único do ingresso (`TicketRecord.code`) |
| `eventId` | `string` | Identificador do evento vinculado (`TicketRecord.eventId`) |
| `status` | `string` | Valor canônico em inglês: `"pending"`, `"confirmed"`, `"declined"`, `"cancelled"` ou `"refunded"` |
| `checkedIn` | `boolean` | Indicador booleano independente de `status` (`true` se já passou pelo check-in em `R10`, `false` caso contrário) |

- **Ingresso inexistente:**
  - **Status:** `404 Not Found`
  - **Corpo exato:**
    ```json
    {"error":"ticket_not_found"}
    ```

---

## 3. Decisões Técnicas e Arquitetura

### 3.1 Plugin Fastify Encapsulado (`src/routes/partner.ts`)

As 3 rotas da API de parceiros serão registradas em um **plugin Fastify dedicado e encapsulado** (`partnerRoutes`) em `src/routes/partner.ts`, registrado em `src/app.ts` via `app.register(partnerRoutes)`.

**Por que encapsulado:**
1. **Isolamento de hooks e tratamento de erros:** o hook `onRequest` de autenticação por `X-Api-Key` e o `setErrorHandler` customizado para conversão de erros de parsing JSON / `Content-Type` em `422 {"error":"invalid_request"}` atuam **exclusivamente** nas rotas registradas dentro de `partnerRoutes`, sem qualquer efeito colateral nas rotas HTML/JSON da vitrine (`F1`, `F2`, `F3`) ou da área do organizador (`F5`, `F6`, `F7`).
2. **Convivência limpa com `F2`:** em `src/middleware/auth.ts`, `loadSession` já ignora `/api/partner` e `/api/partner/*` (`isBypassSessionPath`), e `organizerPrefixGuard` atua apenas em `/organizer` e `/organizer/*`. Portanto, nenhuma alteração é necessária em `src/middleware/auth.ts`.
3. **Mínima superfície de conflito na Wave 2 paralela:** `F8` adiciona arquivos novos próprios (`src/services/partnerKeys.ts`, `src/middleware/partnerAuth.ts`, `src/routes/partner.ts`, `tests/f8-partner-api.test.ts`) e altera apenas **2 linhas** em `src/app.ts` (import e `app.register(partnerRoutes)`).

### 3.2 Autenticação `X-Api-Key` (`src/services/partnerKeys.ts` + `src/middleware/partnerAuth.ts`)

#### Posição no ciclo de vida do Fastify (`onRequest`)
O middleware `requirePartnerApiKey` **deve** ser registrado no hook **`onRequest`** do plugin `partnerRoutes` — **nunca** em `preHandler` ou dentro do handler.

- No ciclo de vida do Fastify (`onRequest` → `preParsing` → body parser → `preValidation` → `preHandler` → handler), executar em `onRequest` garante que uma requisição sem `X-Api-Key` ou com chave inválida receba **`401 {"error":"unauthorized"}` antes mesmo de o Fastify tentar ler ou parsear o corpo JSON ou validar `Content-Type`**.
- Assim, `401` vence incondicionalmente `422` (inclusive JSON sintaticamente quebrado ou `Content-Type` incorreto), `404` e `409`.

#### Leitura e validação da chave
1. **Extração do cabeçalho:** ler `request.headers["x-api-key"]` (o Node.js/Fastify normaliza nomes de cabeçalhos HTTP para minúsculas, atendendo `X-Api-Key`, `x-api-key`, etc.).
   - Se o valor for `undefined`, `Array` (cabeçalho duplicado), não-string ou string vazia/somente espaços (`raw.trim().length === 0`), rejeitar imediatamente com `401 {"error":"unauthorized"}`.
2. **Verificação da chave (`verifyPartnerApiKey(apiKey)` em `src/services/partnerKeys.ts`):**
   - **Fonte primária (PostgreSQL — `partner_keys`):** consultar a tabela `partner_keys` já criada por `db/schema.sql` e populada por `db/seed.sql` (`pkey_default` → `'partner-key-catraca-123'`, `active = TRUE`):
     ```sql
     SELECT id, name, active
       FROM partner_keys
      WHERE api_key = $1
     ```
     - Se existir registro na tabela: a chave é válida **se e somente se** `row.active === true`. Se `row.active === false`, retorna `false` imediatamente (uma chave desativada no banco nunca é aceita).
   - **Suporte a override via variável de ambiente (`PARTNER_API_KEY`):** se **não** existir registro correspondente em `partner_keys`, comparar `apiKey` com `config.partnerApiKey` usando comparação em tempo constante (`crypto.timingSafeEqual` sobre buffers UTF-8 de mesmo tamanho) caso `process.env.PARTNER_API_KEY` esteja configurada com um valor não vazio.
   - Isso garante compatibilidade total tanto com a seed padrão no PostgreSQL quanto com eventuais execuções onde o ambiente defina uma `PARTNER_API_KEY` customizada, sem jamais burlar chaves desativadas em `partner_keys`.

### 3.3 Ordem Exata dos Erros e `setErrorHandler` Encapsulado

Para atender integralmente a `F8-CA01` e `F8-CA04`, a combinação entre `onRequest`, `setErrorHandler` encapsulado e `purchaseTicket` impõe a seguinte cadeia de precedência:

1. **Etapa 0 — `onRequest` (`requirePartnerApiKey`):**
   - Qualquer falha de `X-Api-Key` encerra imediatamente com `401 {"error":"unauthorized"}`.
2. **Etapa 1 — Parsing de corpo + validação de entrada (`422 {"error":"invalid_request"}`):**
   - O `setErrorHandler` encapsulado no plugin `partnerRoutes` intercepta erros do parser de corpo / `Content-Type` do Fastify (`FST_ERR_CTP_INVALID_JSON_BODY`, `FST_ERR_CTP_EMPTY_JSON_BODY`, `FST_ERR_CTP_INVALID_MEDIA_TYPE`, `FST_ERR_VALIDATION` ou `error.statusCode === 400 || error.statusCode === 415`) e responde `422` com `{"error":"invalid_request"}`.
   - No handler de `POST /api/partner/events/:eventId/purchases`, verifica-se explicitamente que `request.body` é um objeto JSON plano (`typeof body === "object" && body !== null && !Array.isArray(body)`). Caso contrário (ex.: `null`, `[]`, string, número, ou ausência de corpo quando `Content-Type` não foi enviado), responde `422 {"error":"invalid_request"}`.
   - Em seguida, chama `purchaseTicket({ channel: "partner_api", eventId, buyerEmail: body.buyerEmail, cardNumber: body.cardNumber }, app.gateway)` de `src/services/tickets.ts`, que valida **antes de abrir transação ou consultar o evento no banco**:
     - `cardNumber`: via `gateway.validateCard(input.cardNumber)` (`F4`), exigindo string com exatos 16 dígitos numéricos (`/^\d{16}$/`).
     - `buyerEmail`: via `normalizeAndValidateBuyerEmail(input.buyerEmail)` (`F3`), exigindo string não vazia com formato válido de e-mail (`/^[^\s@]+@[^\s@]+\.[^\s@]+$/`).
     - Em caso de falha, `purchaseTicket` lança `PurchaseDomainError("invalid_request", 422, ...)` e a rota responde `422 {"error":"invalid_request"}`.
3. **Etapa 2 — Disponibilidade do evento (`404 {"error":"event_not_available"}`):**
   - Somente após corpo, `cardNumber` e `buyerEmail` serem válidos, `purchaseTicket` executa a transação no PostgreSQL.
   - Se `eventId` não existe ou tem `status !== 'published'` (`draft` ou `cancelled`), lança `PurchaseDomainError("event_not_available", 404, ...)` e a rota responde `404 {"error":"event_not_available"}`.
4. **Etapa 3 — Vagas disponíveis (`409 {"error":"sold_out"}`):**
   - Se o evento existe e está `published`, mas `occupied_seats >= capacity` (`availableSeats === 0`), `purchaseTicket` lança `PurchaseDomainError("sold_out", 409, ...)` e a rota responde `409 {"error":"sold_out"}`.

#### Matriz de Precedência (quando múltiplos erros ocorrem na mesma requisição)

| Cenário combinado enviado em `POST /api/partner/events/{eventId}/purchases` | Resposta esperada | Regra provada |
|---|---|---|
| Sem `X-Api-Key` (ou chave errada) + JSON quebrado `{` | `401 {"error":"unauthorized"}` | `401` antes de `422` (parsing) |
| Sem `X-Api-Key` (ou chave errada) + `cardNumber: "123"` + evento inexistente | `401 {"error":"unauthorized"}` | `401` antes de `422` e `404` |
| Sem `X-Api-Key` (ou chave errada) + corpo válido + evento lotado | `401 {"error":"unauthorized"}` | `401` antes de `409` |
| `X-Api-Key` válida + `cardNumber: "123"` + evento inexistente / `draft` / `cancelled` | `422 {"error":"invalid_request"}` | `422` antes de `404` |
| `X-Api-Key` válida + `buyerEmail: "nao-e-email"` + evento lotado | `422 {"error":"invalid_request"}` | `422` antes de `409` |
| `X-Api-Key` válida + campo faltando (ex.: sem `buyerEmail` ou sem `cardNumber`) + evento inexistente | `422 {"error":"invalid_request"}` | `422` antes de `404` |
| `X-Api-Key` válida + JSON malformado / corpo vazio + evento inexistente | `422 {"error":"invalid_request"}` | `422` antes de `404` |
| `X-Api-Key` válida + corpo válido + evento inexistente / `draft` / `cancelled` (mesmo com 0 vagas) | `404 {"error":"event_not_available"}` | `404` antes de `409` |
| `X-Api-Key` válida + corpo válido + evento `published` com `availableSeats === 0` | `409 {"error":"sold_out"}` | `409` após `401`, `422` e `404` |

### 3.4 Sincronização Preguiçosa de Decisões do Gateway nas Leituras

Assim como as rotas `GET /` (`src/routes/events.ts`) e `GET /my-tickets` (`src/routes/tickets.ts`), as duas rotas de leitura da API de parceiros — `GET /api/partner/events` e `GET /api/partner/tickets/:ticketId` — devem chamar `await tryResolveDueCharges(app)` (já exportada em `src/routes/tickets.ts`) **antes** de consultar o banco.

**Motivo:** garante que toda cobrança cujo prazo (`decide_at <= NOW()`) já venceu tenha sua decisão (`confirmed` ou `declined` + liberação de vaga em `events.occupied_seats`) aplicada de forma determinística no momento da consulta, tanto no servidor Docker (em paralelo ao `GatewayWorker`) quanto em testes automatizados via `app.inject()` sem worker rodando.

---

## 4. Reuso de F1 e F3 (Sem Duplicação de Lógica)

A **F8** atua estritamente como camada de transporte/adaptação HTTP do contrato fixo sobre os serviços de domínio já entregues nas Waves 0 e 1, respeitando a **Regra de Ouro do Handoff**:

| Rota F8 | Serviço consumido | Origem | O que já é garantido sem duplicar lógica | O que F8 adiciona |
|---|---|---|---|---|
| `GET /api/partner/events` | `tryResolveDueCharges(app)` + `listPublishedEvents()` | `F3` (`src/routes/tickets.ts`) + `F1` (`src/services/events.ts`, `D8`) | Consulta apenas `status = 'published'` (`R02`, `R11`); calcula `availableSeats = computeAvailableSeats(...)` sincronizado com `events.occupied_seats` (`R05`). | Autenticação `X-Api-Key` + projeção estrita para `{ id, name, startsAt, priceCents, availableSeats }`. |
| `POST /api/partner/events/:eventId/purchases` | `purchaseTicket({ channel: "partner_api", eventId, buyerEmail, cardNumber }, app.gateway)` | `F3` (`src/services/tickets.ts`, `D9`) + `F4` (via `app.gateway`) | Validação prévia de cartão de 16 dígitos e e-mail (`422 invalid_request`); `UPDATE events SET occupied_seats = occupied_seats + 1 WHERE id = $1 AND status = 'published' AND occupied_seats < capacity` atômico livre de TOCTOU (`R07`); desambiguação `404 event_not_available` vs `409 sold_out`; `participant_id = NULL`, `channel = 'partner_api'`; snapshot imutável de `price_cents` (`R03`); código único (`R09`) com retry via `SAVEPOINT`; submissão não bloqueante ao gateway (`R06`, `R08`). | Autenticação `X-Api-Key` em `onRequest` + tratamento de JSON/body inválido (`422`) + mapeamento estrito de `202` `{ ticketId, code, status }` e erros `{"error":"..."}`. |
| `GET /api/partner/tickets/:ticketId` | `tryResolveDueCharges(app)` + `getTicketById(ticketId)` | `F3` (`src/routes/tickets.ts` + `src/services/tickets.ts`, `D9`) | Consulta `tickets` por `id` abrangendo ambos os canais (`web` e `partner_api`), retornando `status` canônico em inglês e `checkedIn` booleano (`R08`, `R09`, `R10`). | Autenticação `X-Api-Key` + mapeamento estrito para `200` `{ ticketId, code, eventId, status, checkedIn }` ou `404 {"error":"ticket_not_found"}`. |

### Consistência Cross-Feature (`CF-09`, `CF-10`, `CF-15`)
- **Sem vínculo a participante:** `purchaseTicket` com `channel: "partner_api"` grava `participant_id = NULL` (reforçado pela constraint `chk_tickets_channel_owner` em `003_f3_tickets.sql`), garantindo que ingressos da API jamais apareçam em `GET /my-tickets` (`listParticipantTickets`) de nenhum participante.
- **Lotação e concorrência (`R05`, `R07`, `CF-10`):** como vitrine e API compartilham o mesmo `UPDATE events ... WHERE status = 'published' AND occupied_seats < capacity` de `F3`, a soma de ingressos `pending + confirmed` de ambos os canais nunca ultrapassa `capacity`, mesmo sob rajadas de 30 requisições simultâneas.
- **Painel, Check-in e Cancelamento (`R10`, `R11`, `R12`, `CF-15`):** como os ingressos da API residem na mesma tabela `tickets` com os mesmos campos `code`, `status`, `price_cents` e `checked_in`, eles são automaticamente:
  - contabilizados nos 6 indicadores e na receita de `F7` (`getEventTicketStats`);
  - encontrados e validados no check-in de `F5` (`findTicketByCodeWithEvent` / `markTicketCheckedIn`), refletindo `checkedIn: true` em `GET /api/partner/tickets/{ticketId}`;
  - transicionados para `refunded` (se `confirmed`) ou `cancelled` (se `pending`) no cancelamento de `F6` (`cancelEventTickets`), refletindo o novo `status` em `GET /api/partner/tickets/{ticketId}`.

---

## 5. Mapa de Arquivos da F8

| Arquivo | Ação | Responsabilidade |
|---|---|---|
| `src/services/partnerKeys.ts` | Criar | Verificação de `X-Api-Key` consultando `partner_keys` (`active = TRUE`) no PostgreSQL, com suporte timing-safe a override de `PARTNER_API_KEY`. |
| `src/middleware/partnerAuth.ts` | Criar | Hook `onRequest` (`requirePartnerApiKey`) que extrai `X-Api-Key`, delega a `verifyPartnerApiKey` e encerra com `401 {"error":"unauthorized"}` quando ausente ou inválida. |
| `src/routes/partner.ts` | Criar | Plugin encapsulado `partnerRoutes`: registra `onRequest` de `requirePartnerApiKey`, `setErrorHandler` de erros de body/JSON → `422 {"error":"invalid_request"}` e as 3 rotas fixas (`/api/partner/events`, `/api/partner/events/:eventId/purchases`, `/api/partner/tickets/:ticketId`). |
| `src/app.ts` | Alterar | Importar e registrar `app.register(partnerRoutes)`. |
| `tests/f8-partner-api.test.ts` | Criar | Suíte Vitest cobrindo autenticação `401`, listagem `200`, compra `202`, ordem exata de erros (`401 > 422 > 404 > 409`), consulta de ingressos de ambos os canais (`200` / `404`), ciclo de vida `draft → published → cancelled`, concorrência 30×5 em 2 rodadas e integração `CF-09`/`CF-10`/`CF-15`. |

---

## 6. Estratégia de Testes Automatizados (`tests/f8-partner-api.test.ts`)

A suíte automatizada em Vitest (`npm test` / `./scripts/gates.sh`) deve validar:
1. **Autenticação nas 3 rotas (`F8-CA01`):** sem header `X-Api-Key`, header vazio, chave inválida e chave desativada (`active = FALSE` em `partner_keys`) → sempre `401` com corpo exato `{"error":"unauthorized"}`.
2. **Listagem `GET /api/partner/events` (`F8-CA02`, `CF-09`):** exclui `draft` e `cancelled`, inclui `published` com exatamente as 5 chaves (`id`, `name`, `startsAt`, `priceCents`, `availableSeats`) e reflete `availableSeats` atualizado após compras e recusas.
3. **Compra `POST /api/partner/events/:eventId/purchases` (`F8-CA03`, `CF-10`):** retorna `202` imediato com exatamente `{ ticketId, code, status: "pending" }`, ocupa vaga imediatamente, grava `participant_id = null`, `channel = 'partner_api'`, `buyer_email` normalizado e snapshot `price_cents`.
4. **Precedência exata de erros (`F8-CA01`, `F8-CA04`):** matriz completa provando `401` antes de `422`/`404`/`409` (incluindo JSON malformado sem chave), `422` antes de `404`/`409` (JSON quebrado, corpo vazio, array, campo faltando, e-mail inválido, cartão sem 16 dígitos), `404` para inexistente/`draft`/`cancelled` antes de `409`, e `409` para `published` lotado.
5. **Consulta `GET /api/partner/tickets/:ticketId` (`F8-CA06`, `CF-10`):** retorna `200` com exatamente `{ ticketId, code, eventId, status, checkedIn }` para ingresso da API **e** para ingresso comprado pela vitrine (`web`); reflete todos os estados (`pending`, `confirmed`, `declined`, `cancelled`, `refunded`) e `checkedIn: true` após check-in; retorna `404 {"error":"ticket_not_found"}` para ID inexistente.
6. **Concorrência real (`F8-CA05`):** 2 rodadas independentes com 2 eventos novos de lotação 5, disparando 30 requisições paralelas (`Promise.all`) contra `POST /api/partner/events/:eventId/purchases`, comprovando exatamente `5` respostas `202` e `25` respostas `409` (`{"error":"sold_out"}`) em cada rodada.
7. **Integração cross-feature (`CF-15`):** ingresso comprado pela API não aparece em `GET /my-tickets` de participantes, conta em `getEventTicketStats`, aceita check-in (`markTicketCheckedIn` → `checkedIn: true` na API) e transiciona para `refunded`/`cancelled` no cancelamento (`cancelEventTickets`).

# Spec — F1: Eventos

> **Feature:** `F1` — Eventos  
> **Wave:** 0 (folha — sem dependências estruturais de outras features)  
> **Regras cobertas:** `R01`, `R02`, `R03`, `R04` *(com suporte transversal a `R13` na fronteira com `F2`)*  
> **Critérios de aceite do PRD:** `F1-CA01` a `F1-CA07` *(e parcela de `F1` em `CF-11`)*  
> **Referências:** `prd/PRD.md`, `docs/enunciado.md`, `AGENTS.md`, `db/schema.sql`

---

## 1. Objetivo e Escopo

A feature **F1 (Eventos)** estabelece a entidade central de **Evento** do Catraca, seu ciclo de vida (`draft` → `published` → `cancelled`), as regras de validação de criação e edição (`R01`, `R02`, `R03`), a **vitrine pública** base de eventos à venda (`R02`) e a **página de gestão com URL própria** por evento (`R04`), que também hospeda os pontos de extensão das features da Wave 2 (`F5` Check-in, `F6` Cancelamento completo de ingressos e `F7` Painel).

### O que F1 provê para o restante do sistema (handoff)
- **Para `F3` (`D1`):** tabela `events`, funções de consulta de evento (`getEventById`, `listPublishedEvents`), coluna `occupied_seats` mantida consistente com `capacity >= occupied_seats` (pronta para reserva atômica `UPDATE ... WHERE occupied_seats < capacity`), e `price_cents` para captura de snapshot na compra.
- **Para `F6` (`D4`):** transição irreversível `published → cancelled` via `cancelEvent(eventId, organizerId, client?)` aceitando `PoolClient` transacional, além do bloqueio automático de vitrine, edição e republicação quando `status = 'cancelled'`.
- **Para `F7` (`D6`):** campos `capacity`, `status` e `occupied_seats`, mais a seção `#event-panel` na página de gestão `/organizer/events/:id`.
- **Para `F5` (via `R04`):** a seção `#event-checkin` na página de gestão `/organizer/events/:id` (exibindo indicação de evento cancelado quando `status = 'cancelled'`).
- **Para `F8` (`D8`):** consulta de eventos elegíveis à venda (`status = 'published'`) com `id`, `name`, `startsAt`, `priceCents`, `capacity` e `occupiedSeats`.

### Fora de escopo de F1
- Fluxo de login/cadastro/sessão de contas (`F2`), compra de ingressos e controle de concorrência de compras (`F3`), gateway (`F4`), lógica de validação de códigos de check-in (`F5`), estorno/cancelamento em lote de ingressos (`F6`), cálculo de receita/estornados sobre ingressos (`F7`) e rotas `/api/partner/*` (`F8`).

---

## 2. Modelo de Dados (PostgreSQL)

A tabela `events` será criada em uma migração SQL idempotente em **`db/migrations/001_create_events.sql`**, executada automaticamente pelo harness em `./scripts/up.sh` imediatamente após `db/schema.sql` (onde `accounts` já existe).

### 2.1 Definição SQL (`db/migrations/001_create_events.sql`)

```sql
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  organizer_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (char_length(trim(name)) > 0),
  starts_at TIMESTAMPTZ NOT NULL,
  location TEXT NOT NULL CHECK (char_length(trim(location)) > 0),
  capacity INTEGER NOT NULL CHECK (capacity >= 1),
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'cancelled')),
  occupied_seats INTEGER NOT NULL DEFAULT 0 CHECK (occupied_seats >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_events_capacity_ge_occupied CHECK (capacity >= occupied_seats)
);

CREATE INDEX IF NOT EXISTS idx_events_organizer_id
  ON events (organizer_id);

CREATE INDEX IF NOT EXISTS idx_events_status_starts_at
  ON events (status, starts_at);
```

### 2.2 Decisões de Modelagem e Constraints

| Coluna | Tipo | Constraints / Default | Justificativa |
|---|---|---|---|
| `id` | `TEXT` | `PRIMARY KEY` | String curta prefixada (`evt_` + 12 hex aleatórios gerados com `crypto.randomBytes(6).toString('hex')`, ex.: `evt_9a3f1c0b4e21`). Alinhado ao padrão de `accounts.id` (`acc_*`) e ao contrato de strings da API de parceiros (`evt_8f2k`). |
| `organizer_id` | `TEXT` | `NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT` | Garante integridade referencial com a tabela `accounts` da seed/F2 e sustenta o isolamento de propriedade (`R13`). |
| `name` | `TEXT` | `NOT NULL`, `char_length(trim(name)) > 0` | Impede nomes vazios ou apenas espaços no nível do banco (`R01`). |
| `starts_at` | `TIMESTAMPTZ` | `NOT NULL` | Armazena instante inequívoco com fuso horário. A checagem de "no futuro" (`R01`) é feita na aplicação (não como `CHECK` de tabela, pois `starts_at` naturalmente fica no passado depois que o evento acontece e não deve quebrar atualizações futuras de `occupied_seats` ou `status`). |
| `location` | `TEXT` | `NOT NULL`, `char_length(trim(location)) > 0` | Impede local vazio ou apenas espaços (`R01`). |
| `capacity` | `INTEGER` | `NOT NULL`, `capacity >= 1` | Lotação estritamente inteira e maior ou igual a 1 (`R01`). |
| `price_cents` | `INTEGER` | `NOT NULL`, `price_cents > 0` | Preço armazenado em centavos inteiros positivos (`R01`), eliminando erros de ponto flutuante e garantindo compatibilidade direta com `F3`, `F7` e `F8` (`priceCents`). |
| `status` | `TEXT` | `NOT NULL DEFAULT 'draft'`, `IN ('draft','published','cancelled')` | Ciclo de vida canônico do PRD (`R02`, `R11`). Todo evento nasce em `draft`. |
| `occupied_seats` | `INTEGER` | `NOT NULL DEFAULT 0`, `>= 0` | Contador de vagas ocupadas (`pending + confirmed`) mantido na própria linha do evento (`R03`, `R05`). Nasce `0` em `F1` e permite a `F3` realizar `UPDATE ... SET occupied_seats = occupied_seats + 1 WHERE occupied_seats < capacity` sob row-lock do PostgreSQL (`R07`). |
| `chk_events_capacity_ge_occupied` | `CHECK` | `capacity >= occupied_seats` | Barreira final no banco garantindo `R03` (lotação nunca menor que vagas ocupadas) e `R07` (ocupação nunca maior que lotação), mesmo sob acesso concorrente. |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Auditoria temporal consistente com `accounts`; `updated_at` é atualizado em toda mutação (`update`, `publish`, `cancel`). |

### 2.3 Cálculo Canônico de Vagas Disponíveis (`R05`)

F1 expõe a função pura `computeAvailableSeats(event)`:
- Se `event.status === 'cancelled'` → retorna `0`.
- Caso contrário → retorna `Math.max(0, event.capacity - event.occupiedSeats)`.

---

## 3. Regras de Validação e Decisões Técnicas

### 3.1 Validação de Campos Obrigatórios (`R01`)

Aplicada na criação (`createEvent`) e na edição (`updateEvent`):
1. **`name`**: obrigatório, `typeof === 'string'`, `name.trim().length > 0`. O valor persistido é `name.trim()`.
2. **`location`**: obrigatório, `typeof === 'string'`, `location.trim().length > 0`. O valor persistido é `location.trim()`.
3. **`capacity`**: obrigatório; deve representar um inteiro estrito `>= 1`:
   - Em JSON: aceita `number` com `Number.isInteger(v) && v >= 1` (rejeita `1.5`, `0`, `-3`, `NaN`, strings arbitrárias).
   - Em formulário HTML (`string`): valida regex `/^\d+$/` antes de `Number(v)` e exige `>= 1` (rejeita `"2.5"`, `"0"`, `"-1"`, `""`, `"abc"`).
4. **`price` / `priceCents`**: obrigatório e estritamente `> 0`:
   - Aceita `priceCents` (inteiro `> 0`, preferencial em JSON) **ou** `price` (em reais, usado no formulário HTML e opcionalmente em JSON, ex.: `"100,00"`, `"100.00"`, `"100"`, `100`, `150.5`).
   - Conversão `parsePriceToCents(raw)` sem erro de ponto flutuante:
     - Se string: remove espaços, remove prefixo opcional `R$`, normaliza separador decimal (aceita formato pt-BR `1.234,56` ou `100,00` e formato ponto `100.00`), valida regex de até 2 casas decimais (`^\d+([.,]\d{1,2})?$`) e calcula `reais * 100 + centavos` com aritmética inteira.
     - Se number: valida `Number.isFinite(v) && v > 0`, converte via string com no máximo 2 casas decimais e `Math.round(v * 100)`.
     - Qualquer valor `<= 0`, negativo, vazio ou com formato inválido é rejeitado.
   - Exibição na UI (`formatPriceCents(priceCents)`): formata em reais no padrão brasileiro, ex.: `10000` → `R$ 100,00`, `35000` → `R$ 350,00`, `15050` → `R$ 150,50`.

### 3.2 Data e Hora de Início no Futuro (`R01`)

- **Quando validar:** **sempre** ao criar **e** ao editar um evento.
- **Formato de entrada:**
  - ISO-8601 completo com timezone (ex.: `2027-01-15T21:00:00-03:00` ou `2027-01-15T21:00:00Z`).
  - Formato HTML `<input type="datetime-local">` sem offset (ex.: `2027-01-15T21:00` ou `2027-01-15T21:00:00`): interpretado no fuso padrão do sistema (`-03:00`, equivalente a `America/Sao_Paulo`, alinhado ao exemplo `2026-12-05T21:00:00-03:00` do enunciado), anexando `-03:00` no parsing e formatando de volta no mesmo fuso ao preencher o `<input type="datetime-local">` da página de gestão.
- **Como comparar:**
  - Converte para `Date` (validando que `Number.isFinite(parsed.getTime())` e que a data de calendário realmente existe — ex.: rejeita `2027-02-31T10:00`).
  - Compara o instante UTC em milissegundos contra o relógio atual: **`parsed.getTime() > now.getTime()`**.
  - `now` tem default `() => new Date()` e é injetável nos serviços para testes determinísticos.
  - Se `parsed.getTime() <= now.getTime()`, a operação é rejeitada com erro de validação (HTTP `422`) e nenhuma linha é inserida ou alterada.

### 3.3 Lotação Mínima vs. Vagas Ocupadas (`R03`)

- **Regra:** na edição, a nova `capacity` **nunca** pode ser menor que `occupied_seats` atual; manter igual (`capacity === occupied_seats`) ou aumentar (`capacity > occupied_seats`) é aceito.
- **Como checar de forma segura para concorrência (preparo para `F3`):**
  - A edição executa em transação (`BEGIN ... COMMIT`) usando `SELECT ... FROM events WHERE id = $1 FOR UPDATE`:
    1. Se o registro não existir → `404 not_found`.
    2. Se `event.organizer_id !== organizerId` → `403 forbidden` (sem expor dados do evento).
    3. Se `event.status === 'cancelled'` → `409 event_cancelled` (evento cancelado não pode ser editado).
    4. Se `input.capacity < event.occupied_seats` → `422 capacity_below_occupied` com mensagem clara (ex.: `"A lotação não pode ser menor que as vagas ocupadas (N)."`).
    5. Caso contrário, executa `UPDATE events SET name = $2, starts_at = $3, location = $4, capacity = $5, price_cents = $6, updated_at = NOW() WHERE id = $1 RETURNING *` e faz `COMMIT`.
  - O `FOR UPDATE` serializa a edição contra reservas concorrentes de `F3`, e a constraint `chk_events_capacity_ge_occupied` atua como rede de segurança adicional no banco.

### 3.4 Mudança de Preço Somente para Compras Futuras (`R03`)

- Na edição de um evento em `draft` ou `published`, alterar `price_cents` para qualquer inteiro `> 0` é aceito e atualiza **exclusivamente** `events.price_cents`.
- **Por que o snapshot fica na compra (`F3`) e não no evento (`F1`):**
  - A tabela `events` representa a **oferta vigente** do evento (o preço atual mostrado na vitrine e na API de parceiros para novas compras).
  - Na Wave 1 (`F3`), cada registro da tabela `tickets` persiste seu próprio `price_cents` copiado de `events.price_cents` no instante da transação de compra.
  - Como `F1` nunca muta registros de `tickets` ao editar `events.price_cents`, o valor pago em compras anteriores permanece estruturalmente imutável, e `F7` calcula a receita somando `tickets.price_cents` dos ingressos confirmados (`R12`).

### 3.5 Transições de Estado do Evento (`R02`, `R11`)

```text
  [criação] ──► draft ──(publish)──► published ──(cancel)──► cancelled (terminal)
```

| Operação | Estado permitido | Novo estado | Comportamento em estado inválido |
|---|---|---|---|
| Criar evento | — | `draft` | Ignora qualquer `status` informado na entrada; sempre cria como `draft`. |
| Editar evento | `draft`, `published` | Mantém o mesmo | Em `cancelled`: rejeita com HTTP `409` (`event_cancelled`). |
| Publicar evento | `draft` | `published` | Em `published`: HTTP `409` (`invalid_status_transition`). Em `cancelled`: HTTP `409` (`event_cancelled`). |
| Cancelar evento | `published` | `cancelled` | Em `draft`: HTTP `409` (`invalid_status_transition`). Em `cancelled`: HTTP `409` (`event_cancelled`). |

- **Irreversibilidade:** nenhuma rota ou função permite sair de `cancelled`.
- **Vitrine pública:** consulta sempre `WHERE status = 'published' ORDER BY starts_at ASC, created_at ASC`. Eventos `draft` e `cancelled` nunca aparecem na vitrine.

---

## 4. Rotas HTTP e Interface Web (SSR)

Todas as rotas da F1 são registradas no Fastify via plugin `eventRoutes` em `src/routes/events.ts`.  
Para suportar tanto a navegação web (formulários HTML) quanto a verificação automatizada via `curl` e testes `app.inject()`, as rotas suportam **negociação de conteúdo**:
- Requisições com `Content-Type: application/json` ou header `Accept: application/json` recebem respostas **JSON** com códigos HTTP semânticos (`200`, `201`, `403`, `404`, `409`, `422`).
- Requisições de navegador (HTML / `application/x-www-form-urlencoded`) recebem páginas **HTML SSR** ou redirects `303 See Other` pós-mutação (padrão PRG — Post/Redirect/Get).

### 4.1 Tabela de Rotas

| Método e Caminho | Acesso | Propósito | Resposta HTML | Resposta JSON (`Accept: application/json`) |
|---|---|---|---|---|
| `GET /` | Público (visitante, participante, organizador) | **Vitrine pública**: lista somente eventos `published` (`R02`). | `200` HTML com cards dos eventos publicados (nome, data/hora, local, preço em reais, vagas disponíveis). | `200` `{ "events": [ { id, name, startsAt, location, capacity, occupiedSeats, availableSeats, priceCents, status } ] }` |
| `GET /organizer/events` | Organizador (`R13`) | **Área do organizador**: lista somente eventos do organizador atual (`draft`, `published`, `cancelled`), com link para novo evento e para a página de gestão de cada evento. | `200` HTML com tabela/lista de eventos do organizador. | `200` `{ "events": [...] }` |
| `GET /organizer/events/new` | Organizador (`R13`) | Formulário de criação de novo evento. | `200` HTML com formulário (`name`, `startsAt`, `location`, `capacity`, `price`). | `200` HTML |
| `POST /organizer/events` | Organizador (`R13`) | Cria evento sempre em `draft` (`R01`, `R02`). | Sucesso: `303` → `/organizer/events/:id`. Erro validação: `422` HTML re-renderizando formulário com mensagens. | Sucesso: `201` `{ "event": {...}, "manageUrl": "/organizer/events/:id" }`. Erro: `422` `{ "error": "validation_error", "messages": [...] }`. |
| `GET /organizer/events/:id` | Organizador dono (`R04`, `R13`) | **Página de gestão com URL própria** do evento. | `200` HTML com dados do evento, edição, publicação, cancelamento, seção de painel e seção de check-in. Outro organizador: `403` HTML sem dados do evento. Inexistente: `404`. | `200` `{ "event": {...}, "manageUrl": "/organizer/events/:id" }`. Outro organizador: `403` `{ "error": "forbidden" }`. Inexistente: `404` `{ "error": "not_found" }`. |
| `POST /organizer/events/:id/edit` *(alias JSON: `PATCH /organizer/events/:id`)* | Organizador dono (`R01`, `R03`, `R13`) | Edita nome, data/hora futura, local, lotação (`>= occupied_seats`) e preço (`> 0`). Bloqueado em `cancelled`. | Sucesso: `303` → `/organizer/events/:id`. Erro validação/lotação: `422` HTML na página de gestão com mensagem. Cancelado: `409` HTML. | Sucesso: `200` `{ "event": {...} }`. Validação: `422` `{ "error": "validation_error" \| "capacity_below_occupied", "messages": [...] }`. Cancelado: `409` `{ "error": "event_cancelled", "message": "..." }`. |
| `POST /organizer/events/:id/publish` | Organizador dono (`R02`, `R04`, `R13`) | Publica evento (`draft → published`). | Sucesso: `303` → `/organizer/events/:id`. Inválido/cancelado: `409` HTML com mensagem. | Sucesso: `200` `{ "event": {...} }`. Inválido: `409` `{ "error": "invalid_status_transition" \| "event_cancelled", "message": "..." }`. |
| `POST /organizer/events/:id/cancel` | Organizador dono (`R04`, `R11`, `R13`) | Cancela evento publicado (`published → cancelled`, irreversível). Em F1 altera o status do evento e bloqueia edição/republicação/vitrine; na Wave 2, F6 estende esta ação para estornar/cancelar ingressos. | Sucesso: `303` → `/organizer/events/:id`. Inválido: `409` HTML com mensagem. | Sucesso: `200` `{ "event": {...} }`. Inválido: `409` `{ "error": "invalid_status_transition" \| "event_cancelled", "message": "..." }`. |

### 4.2 Estrutura da Página de Gestão (`/organizer/events/:id` — `R04`)

A página HTML de gestão de cada evento possui seções explícitas e identificáveis por `id` semântico para facilitar tanto o uso quanto a composição das features da Wave 2:

1. **Resumo do Evento (`#event-summary`):** nome, ID, rótulo do estado em pt-BR (`Rascunho`, `Publicado`, `Cancelado`), data/hora formatada, local, lotação, vagas ocupadas, vagas disponíveis e preço (`R$ XX,XX`).
2. **Ação de Publicação (`#event-publish`):** formulário `POST /organizer/events/:id/publish` com botão "Publicar evento", renderizado apenas quando `status === 'draft'`.
3. **Edição do Evento (`#event-edit`):** formulário `POST /organizer/events/:id/edit` pré-preenchido com os dados atuais quando `status` é `draft` ou `published`; quando `status === 'cancelled'`, o formulário de edição **não é exibido** e aparece o aviso explícito de que o evento cancelado não pode ser editado nem republicado.
4. **Cancelamento (`#event-cancel`):** formulário `POST /organizer/events/:id/cancel` com botão "Cancelar evento" quando `status === 'published'`; em `cancelled`, exibe status irreversível `Evento cancelado`.
5. **Painel do Evento (`#event-panel`):** seção reservada para `F7` (Wave 2), exibindo na Wave 0 os dados base já conhecidos pela `F1` (ex.: `Vagas disponíveis`) sem inventar números de vendas.
6. **Check-in (`#event-checkin`):** seção reservada para `F5` (Wave 2); em evento cancelado já exibe `Evento cancelado`.

---

## 5. Integração com Fastify, PostgreSQL e Fronteira Transversal com F2

### 5.1 Encaixe no Harness Existente (`src/`)

- **Parsing de formulários HTML em `src/app.ts`:** o Fastify 5 não faz parse de `application/x-www-form-urlencoded` por padrão. Será registrado um `addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, ...)` usando `URLSearchParams` nativo do Node.js 22 (zero dependências externas adicionais).
- **Acesso ao banco (`src/db/pool.ts`):** reutiliza `pool` e `query` existentes; adiciona helper opcional `withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>` em `src/db/pool.ts` para transações atômicas usadas em `updateEvent` e futuras transações de `F3`/`F6`.
- **Organização dos arquivos da F1:**
  - `db/migrations/001_create_events.sql` — migração idempotente da tabela `events` e índices.
  - `src/services/events.ts` — tipos, validações puras, conversões de preço/data e operações SQL da entidade `Event`.
  - `src/middleware/organizerContext.ts` — resolvedor de contexto do organizador para a fronteira com `F2`.
  - `src/views/layout.ts` — layout HTML base SSR com escape seguro (`escapeHtml`) e navegação mínima.
  - `src/views/events.ts` — renderizadores HTML da vitrine, lista do organizador, criação e página de gestão.
  - `src/routes/events.ts` — plugin `eventRoutes` registrado em `src/app.ts`.
  - `tests/events.test.ts` — testes unitários (validações/regras) e testes de integração de rotas/persistência.

### 5.2 Fronteira Transversal com `F2` (Contas e Acesso — `R13`)

Como `F1` e `F2` são ambas folhas da **Wave 0**, a fronteira entre elas segue um contrato de interface mínimo para evitar bloqueio mútuo e retrabalho:

1. **Propriedade sempre aplicada por `F1`:** todas as operações da área de organizador recebem `organizerId` do contexto da requisição e verificam `event.organizer_id === organizerId`. Um organizador nunca vê eventos de outro em `GET /organizer/events` e recebe `403 Forbidden` (sem vazar nome, valores ou detalhes do evento) ao acessar ou mutar `/organizer/events/:id` de outro organizador.
2. **Resolução do organizador (`src/middleware/organizerContext.ts`):**
   - **Com `F2` integrada (estado final na `main`):** lê `request.account` preenchido pelo middleware de sessão de `F2`; exige `request.account?.role === 'organizer'` e bloqueia visitante/participante (`401`/`403` ou redirect para `/login`, sem expor dados do evento).
   - **Antes da integração de `F2` (execução/avaliação isolada da branch de `F1` na Wave 0):** enquanto não há sessão de `F2` anexada em `request.account`, o middleware aceita o header `X-Organizer-Id` (validado contra `accounts WHERE id = $1 AND role = 'organizer'`) para permitir exercitar criação, edição, publicação, cancelamento e isolamento entre `acc_orga` e `acc_orgb` via `curl`. Se o header indicar um ID inexistente ou uma conta com `role = 'participant'` (como `acc_part`), o acesso é negado com `403 Forbidden`; sem `X-Organizer-Id` nem sessão `F2`, a área de organizador responde `401 Unauthorized` (não vaza dados de nenhum evento).
   - **Handoff para `F2`:** ao integrar `F2` na `main`, basta que `F2` passe a popular `request.account` e desative o fallback `X-Organizer-Id`, mantendo 100% intactos `src/services/events.ts` e `src/routes/events.ts`.

---

## 6. Rastreabilidade com o PRD

| Critério do PRD | Regra | Como a Spec atende |
|---|---|---|
| `F1-CA01` | `R01` | Tabela `events` + validação de nome, data futura, local, `capacity >= 1`, `price_cents > 0` + `POST /organizer/events` preservando os campos. |
| `F1-CA02` | `R01` | Validador compartilhado entre criação e edição rejeitando data no passado, lotação `< 1` ou não inteira, preço `<= 0` e campos vazios com HTTP `422` e mensagens de validação sem persistir mudanças. |
| `F1-CA03` | `R02` | `status` nasce sempre `draft`; `GET /` (vitrine) e `listPublishedEvents()` retornam somente `status = 'published'`. |
| `F1-CA04` | `R02` | `POST /organizer/events/:id/publish` transiciona `draft → published` e o evento aparece imediatamente em `GET /`. |
| `F1-CA05` | `R03` | `updateEvent` verifica `capacity >= occupied_seats` sob `FOR UPDATE` + constraint `chk_events_capacity_ge_occupied`, rejeitando redução abaixo das vagas ocupadas (`422`) e aceitando manter igual ou aumentar. |
| `F1-CA06` | `R03` | `updateEvent` permite alterar `price_cents > 0` em eventos não cancelados, atualizando apenas a oferta vigente em `events` sem impactar snapshots futuros de compras em `tickets`. |
| `F1-CA07` | `R04` | Rota dedicada `GET /organizer/events/:id` com o ID na URL contendo visualização de dados, edição, publicação e seções de cancelamento, painel e check-in. |
| `CF-11` *(parcela F1)* | `R04`, `R13` | `organizer_id` em `events`, listagem filtrada por dono e bloqueio `403`/`401` em `/organizer/events/:id` e mutações para não-donos e não-organizadores sem expor dados do evento. |

# Spec — F5: Check-in

> **Feature:** `F5` — Check-in  
> **Wave:** 2 *(executada em paralelo com `F6`, `F7` e `F8` sobre a `main` pós-Wave 1)*  
> **Regras do PRD cobertas:** `R10` *(respeitando `R04`, `R09` e guarda transversal `R13`)*  
> **Critérios de aceite do PRD:** `F5-CA01` a `F5-CA06` + cross-feature `CF-04` e `CF-13`  
> **Dependência consumida no grafo:** `D3: F3 → F5` (`src/services/tickets.ts` — consulta por código com contexto do evento e mutação atômica de `checkedIn`), hospedada na página de gestão de `F1` (`R04`) e protegida pela guarda de acesso de `F2` (`R13`)  
> **Referências:** `prd/PRD.md`, `docs/enunciado.md`, `AGENTS.md`, `src/services/tickets.ts`, `src/services/events.ts`, `src/views/events.ts`

---

## 1. Objetivo e Escopo

A feature **F5 (Check-in)** permite que o organizador valide códigos únicos de ingressos diretamente na página de gestão de cada um de seus eventos (`R04`, `R10`), garantindo:

1. **Avaliação determinística das 5 situações de `R10` em ordem estrita (`1 → 2 → 3 → 4 → 5`)**, exibindo exatamente a mensagem literal definida no brief e no PRD — onde a primeira condição verdadeira sempre vence.
2. **Consumo direto da `F3` (`D3: F3 → F5`)** para consultar o ingresso pelo código único (`findTicketByCodeWithEvent`) — trazendo tanto os dados do ingresso quanto o estado de cancelamento do evento associado — e registrar atomicamente `checkedIn = true` sem alterar o `status` (`markTicketCheckedIn`), funcionando de forma idêntica para ingressos comprados na **vitrine (`web`)** e pela **API de parceiros (`partner_api`)**.
3. **Integração à página de gestão da `F1`** (`/organizer/events/:id`, seção `#event-checkin`), substituindo o campo de entrada pela mensagem literal `Evento cancelado` quando o evento está cancelado **e** mantendo a avaliação rigorosa `1 → 2 → 3 → 4 → 5` no endpoint de check-in caso a submissão ocorra com a página previamente aberta ou por requisição direta.
4. **Atomicidade sob concorrência no check-in**, assegurando que duas leituras simultâneas do mesmo código `confirmed` nunca liberem entrada em duplicidade (exatamente 1 `Entrada liberada` e a outra `Ingresso já utilizado`).
5. **Isolamento estrito entre organizadores (`R13`)**, bloqueando visitantes (`401`), participantes (`403`) e outros organizadores (`403`), além de jamais vazar dados de ingressos pertencentes a outros eventos quando o código submetido não pertence ao evento gerenciado.

### Fora de escopo da F5

- Alterações no modelo de dados (nenhuma migração SQL é necessária: `tickets.code`, `tickets.status`, `tickets.checked_in` e `events.status` já existem na `main` pós-Wave 1).
- Alterações destrutivas nos contratos providos pela Wave 0 (`F1`, `F2`, `F4`) ou pela Wave 1 (`F3`) — obedecendo à **regra de ouro do handoff**.
- Cancelamento do evento em lote (`F6`), renderização dos 6 indicadores do painel (`F7`) e rotas `/api/partner/*` (`F8`).
- Leitura de QR Code por câmera, histórico/log separado de tentativas de check-in ou atualização automática via WebSocket/SSE.

---

## 2. Regra de Avaliação Determinística (`R10` — Ordem Exata)

A regra de negócio `R10` exige avaliação estritamente sequencial das **5 situações abaixo**, na **ordem exata** de `1` a `5`. A **primeira condição verdadeira vence** e determina a mensagem literal exibida e o efeito sobre o ingresso:

| Ordem | Condição avaliada | Código interno (`CheckInOutcome`) | `allowed` | Mensagem literal exibida (exata) | Efeito no ingresso |
|---|---|---|---|---|---|
| **1** | O código não existe (ou está vazio) **ou** pertence a outro evento (`!ticket \|\| ticket.eventId !== eventId`) | `invalid_ticket` | `false` | `Ingresso inválido para este evento` | Nenhum |
| **2** | O evento está cancelado (`ticket.eventCancelled === true` / `event.status === 'cancelled'`) | `event_cancelled` | `false` | `Evento cancelado` | Nenhum |
| **3** | O ingresso não está `confirmed` (`ticket.status !== 'confirmed'`, i.e., `pending`, `declined`, `cancelled` ou `refunded`) | `ticket_not_confirmed` | `false` | `Ingresso não confirmado` | Nenhum (`checkedIn` permanece inalterado) |
| **4** | O ingresso já passou pelo check-in (`ticket.checkedIn === true`) | `already_checked_in` | `false` | `Ingresso já utilizado` | Nenhum |
| **5** | Nenhuma das anteriores (código pertence a `eventId`, evento não cancelado, `status === 'confirmed'` e `checkedIn === false`) | `allowed` | `true` | `Entrada liberada` | Marca `checkedIn = true`, mantendo `status = 'confirmed'` |

### 2.1 Constantes Literais Canônicas (`CHECKIN_MESSAGES`)

As 5 mensagens literais são centralizadas em uma constante tipada em `src/services/checkin.ts` para impedir divergências ortográficas, de acentuação ou de capitalização entre serviço, view HTML e testes:

```ts
export type CheckInOutcome =
  | "invalid_ticket"
  | "event_cancelled"
  | "ticket_not_confirmed"
  | "already_checked_in"
  | "allowed";

export const CHECKIN_MESSAGES: Record<CheckInOutcome, string> = {
  invalid_ticket: "Ingresso inválido para este evento",
  event_cancelled: "Evento cancelado",
  ticket_not_confirmed: "Ingresso não confirmado",
  already_checked_in: "Ingresso já utilizado",
  allowed: "Entrada liberada",
};
```

### 2.2 Invariantes de Precedência (`F5-CA06`, `CF-13`)

A função pura `evaluateCheckInEligibility(eventId, ticket)` garante todas as relações de precedência exigidas por `F5-CA06`:

1. **Regra 1 precede Regra 2 (`1 > 2`):** se o endpoint `POST /organizer/events/:id/check-in` receber um código inexistente (ex.: `ZZZZZZZZ`) ou o código de um ingresso pertencente a outro evento `E2`, mesmo quando o evento `:id` estiver `cancelled`, o resultado é **`Ingresso inválido para este evento`** (e não `Evento cancelado`).
2. **Regra 2 precede Regra 3 (`2 > 3`):** em evento cancelado, um ingresso pertencente a este evento que já foi transicionado para `refunded` (estornado) ou `cancelled` (cancelado) pela `F6` (ou que ainda estava `pending`/`declined`) produz **`Evento cancelado`** — jamais `Ingresso não confirmado` e jamais `Entrada liberada` (`F5-CA02`, `CF-13`).
3. **Regra 2 precede Regra 4 (`2 > 4`):** em evento cancelado, um ingresso pertencente a este evento que já tinha `checkedIn = true` antes do cancelamento produz **`Evento cancelado`** — jamais `Ingresso já utilizado`.
4. **Regra 3 precede Regra 4 (`3 > 4`):** em evento não cancelado, caso um ingresso deste evento não esteja `confirmed` (`pending`, `declined`, `cancelled`, `refunded`) — mesmo em cenário anômalo onde `checkedIn === true` no banco — a condição 3 vence e produz **`Ingresso não confirmado`** (e não `Ingresso já utilizado`).
5. **Regra 4 precede Regra 5 (`4 > 5`):** ingresso `confirmed` deste evento em evento não cancelado com `checkedIn === true` produz **`Ingresso já utilizado`** sem nova mutação (`F5-CA05`).
6. **Regra 5 (somente se 1–4 forem falsas):** ingresso `confirmed` deste evento (seja `channel = 'web'` ou `channel = 'partner_api'`), em evento não cancelado, com `checkedIn === false`, tem `checkedIn` atualizado para `true` mantendo `status = 'confirmed'` e produz **`Entrada liberada`** (`F5-CA04`).

### 2.3 Normalização da Entrada do Código

- O valor bruto `code` vindo do formulário HTML ou do JSON é normalizado como:
  ```ts
  const normalizedCode = typeof rawCode === "string" ? rawCode.trim() : "";
  ```
- Se `normalizedCode === ""` (vazio ou apenas espaços), não é necessário disparar consulta desnecessária: equivale imediatamente à **Condição 1** (`invalid_ticket` → `Ingresso inválido para este evento`).
- Espaços acidentais nas bordas (ex.: `"  K7Q2M9XA  "`) são removidos via `.trim()`, alinhando-se exatamente ao comportamento já implementado em `findTicketByCodeWithEvent(code)` na `F3` (`src/services/tickets.ts`).

---

## 3. Como a F5 Consome F3 (Ingresso) e F1 (Evento)

A fronteira da `F5` respeita integralmente o grafo de dependências do PRD (`D3: F3 → F5`, página de gestão de `F1` e guarda transversal de `F2`) sem alterar nenhum contrato existente:

### 3.1 Contrato Consumido de `F3` (`src/services/tickets.ts` — `D3`)

A `F3` já exporta e implementa as duas primitivas exatas para a `F5`:

1. **`findTicketByCodeWithEvent(code: string, client?: PoolClient): Promise<TicketWithEventContext | null>`**
   - Executa `SELECT t.*, e.name AS event_name, e.starts_at AS event_starts_at, e.location AS event_location, e.status AS event_status FROM tickets t JOIN events e ON e.id = t.event_id WHERE t.code = $1`.
   - Retorna `TicketWithEventContext` contendo `id` (`ticketId`), `eventId`, `code`, `status`, `checkedIn`, `channel`, `eventStatus` e **`eventCancelled`** (`row.event_status === "cancelled"`).
   - Como a `F3` já retorna `eventCancelled` e `eventStatus` junto com o ingresso, toda a avaliação das condições `1 → 4` de `R10` usa diretamente o contexto provido por `D3`.
2. **`markTicketCheckedIn(ticketId: string, eventId: string, client?: PoolClient): Promise<TicketRecord | null>`**
   - Executa atualização condicional atômica no PostgreSQL:
     ```sql
     UPDATE tickets t
        SET checked_in = TRUE,
            updated_at = NOW()
       FROM events e
      WHERE t.id = $1
        AND t.event_id = $2
        AND t.event_id = e.id
        AND e.status <> 'cancelled'
        AND t.status = 'confirmed'
        AND t.checked_in = FALSE
     RETURNING t.*
     ```
   - Garante no banco que:
     - `status` **nunca** é modificado (mantém `'confirmed'`);
     - `checked_in` só muda de `FALSE` para `TRUE` se o evento ainda não estiver cancelado e o ingresso ainda estiver `confirmed`;
     - sob concorrência (dois check-ins simultâneos para o mesmo código), apenas **1** transação recebe o registro atualizado; as demais recebem `null`.

### 3.2 Integração com `F1` (Evento e Página de Gestão) e `F2` (Acesso — `R13`)

1. **Verificação de existência e propriedade do evento (`F1` + `F2`/`R13`):**
   - Antes de consultar qualquer ingresso, o serviço chama `getOrganizerEventById(eventId, organizerId, client)` de `src/services/events.ts`:
     - Se o evento não existir → lança `EventDomainError("not_found", 404)`.
     - Se o evento pertencer a outro organizador → lança `EventDomainError("forbidden", 403)` **sem consultar nem vazar nenhum dado do evento ou de ingressos**.
   - A rota `/organizer/events/:id/check-in` fica sob o prefixo `/organizer`, recebendo proteção dupla:
     - `organizerPrefixGuard` (`onRequest` global de `F2` em `src/app.ts`): bloqueia visitante (`401`) e participante (`403`).
     - `preHandler: requireOrganizerContext` (`src/middleware/organizerContext.ts`): resolve `request.organizer` de forma consistente com todas as demais rotas de gestão da `F1`.
2. **Estado do evento na página de gestão (`GET /organizer/events/:id`):**
   - A página de gestão renderizada por `renderEventManagePage(event, options)` em `src/views/events.ts` já possui o estado `event.status` provido por `F1`:
     - Quando `event.status === "cancelled"`, a seção `<section id="event-checkin" class="panel">` exibe a mensagem literal **`Evento cancelado`** no lugar do campo de check-in (conforme explicitamente permitido por `R10` e `F5-CA02`).
     - Quando `event.status !== "cancelled"`, a seção `<section id="event-checkin" class="panel">` renderiza o formulário de check-in (`POST /organizer/events/:id/check-in`) com campo `code` e botão de validação.
3. **Resolução preguiçosa do gateway (`tryResolveDueCharges`):**
   - Antes de executar o check-in no handler HTTP `POST /organizer/events/:id/check-in`, a rota chama `await tryResolveDueCharges(app)` (já exportado por `src/routes/tickets.ts`).
   - Motivo: se um ingresso comprado com cartão `0001` atingiu `decide_at <= NOW()` milissegundos antes da leitura do check-in, a decisão pendente do gateway é drenada imediatamente antes de `findTicketByCodeWithEvent`, evitando falsos `Ingresso não confirmado` por atraso de tick do worker.

---

## 4. Fluxo Transacional e Concorrência no Check-in

O serviço principal `performCheckIn(input: { eventId: string; organizerId: string; code: unknown }): Promise<CheckInResult>` (em `src/services/checkin.ts`) executa em transação `db.withTransaction`:

1. **Verificação de propriedade do evento (`F1` + `R13`):**
   - `const event = await getOrganizerEventById(eventId, organizerId, client);`
   - Propaga `EventDomainError` (`404 not_found` ou `403 forbidden`) se inválido.
2. **Normalização do código:**
   - `const normalizedCode = normalizeCheckInCode(input.code);`
   - Se `normalizedCode === ""`, retorna imediatamente `{ outcome: "invalid_ticket", allowed: false, message: CHECKIN_MESSAGES.invalid_ticket, code: "", event, ticket: null }`.
3. **Consulta do ingresso com contexto do evento (`F3` — `D3`):**
   - `const ticket = await findTicketByCodeWithEvent(normalizedCode, client);`
4. **Avaliação pura na ordem exata `1 → 2 → 3 → 4 → 5`:**
   - Chama `evaluateCheckInEligibility(event.id, ticket)`:
     - Se retornar `invalid_ticket` (Regra 1): retorna resultado com `ticket: null` (**nunca** inclui dados de um ingresso pertencente a outro evento na resposta — prevenindo vazamento entre eventos/organizadores).
     - Se retornar `event_cancelled` (Regra 2), `ticket_not_confirmed` (Regra 3) ou `already_checked_in` (Regra 4): retorna resultado com `allowed: false`, a mensagem literal exata e o snapshot do ingresso (`ticket` pertencente ao próprio evento do organizador).
5. **Efetivação atômica (Regra 5 — quando elegível):**
   - Chama `const updated = await markTicketCheckedIn(ticket.id, event.id, client);`.
   - **Caminho normal (`updated !== null`):** retorna `{ outcome: "allowed", allowed: true, message: "Entrada liberada", code: updated.code, event, ticket: toCheckInTicketSummary(updated) }` com `checkedIn: true` e `status: "confirmed"`.
   - **Caminho de corrida concorrente (`updated === null`):** ocorreu uma mutação concorrente entre o `SELECT` do passo 3 e o `UPDATE` atômico (ex.: segundo leitor simultâneo do mesmo código ou cancelamento simultâneo do evento).
     - Como o banco está em `READ COMMITTED` (padrão PostgreSQL), a consulta subsequente `const latest = await findTicketByCodeWithEvent(normalizedCode, client)` enxerga imediatamente o estado comitado pela transação vencedora.
     - Reavalia `evaluateCheckInEligibility(event.id, latest)` nas regras `1 → 4`:
       - Se outro leitor já marcou `checked_in = true` → retorna **`Ingresso já utilizado`** (`already_checked_in`).
       - Se o evento foi cancelado simultaneamente → retorna **`Evento cancelado`** (`event_cancelled`).
       - Se o status mudou para não confirmado → retorna **`Ingresso não confirmado`** (`ticket_not_confirmed`).
       - Fallback defensivo (se `latest` sumiu ou não pertence ao evento) → **`Ingresso inválido para este evento`** (`invalid_ticket`).
     - Resultado garantido: **jamais** libera entrada duas vezes para o mesmo ingresso.

### 4.1 Tipos Públicos de `src/services/checkin.ts`

```ts
export interface CheckInTicketSummary {
  ticketId: string;
  code: string;
  eventId: string;
  status: TicketStatus;
  checkedIn: boolean;
}

export interface CheckInResult {
  allowed: boolean;
  outcome: CheckInOutcome;
  message: string;
  code: string;
  event: EventRecord;
  ticket: CheckInTicketSummary | null;
}

export function normalizeCheckInCode(raw: unknown): string;

export function evaluateCheckInEligibility(
  eventId: string,
  ticket: Pick<TicketWithEventContext, "eventId" | "eventCancelled" | "status" | "checkedIn"> | null
): CheckInOutcome;

export function performCheckIn(input: {
  eventId: string;
  organizerId: string;
  code: unknown;
}): Promise<CheckInResult>;
```

---

## 5. Contrato HTTP e Interface Web (SSR)

### 5.1 Rota HTTP de Check-in (`src/routes/checkin.ts`)

| Método e Rota | Acesso | Corpo da requisição | Resposta HTML (navegador / form) | Resposta JSON (`Accept` ou `Content-Type: application/json`) |
|---|---|---|---|---|
| `POST /organizer/events/:id/check-in` | Organizador dono do evento (`organizerPrefixGuard` + `requireOrganizerContext` + `getOrganizerEventById`) | Form URL-encoded `code=<CODIGO>` ou JSON `{"code":"<CODIGO>"}` | **Avaliação `R10` (qualquer um dos 5 casos):** HTTP **`200 OK`** renderizando `renderEventManagePage(result.event, { auth: request.auth, checkInResult })` com a mensagem literal exata dentro de `#event-checkin`.<br>**Erros de acesso/existência:** `401` (visitante), `403` (participante ou outro organizador), `404` (evento inexistente) via `renderErrorPage` sem expor dados do evento. | **Avaliação `R10` (qualquer um dos 5 casos):** HTTP **`200 OK`** com `{ "allowed": boolean, "outcome": CheckInOutcome, "message": "<mensagem literal exata>", "code": "<código normalizado>", "ticket": CheckInTicketSummary \| null }`.<br>**Erros de acesso/existência:** `401` `{"error":"unauthorized",...}`, `403` `{"error":"forbidden",...}`, `404` `{"error":"not_found",...}`. |

> **Justificativa para HTTP `200` nos 5 vereditos de `R10`:** a rota `/organizer/events/:id/check-in` pertence à área interna do organizador (não à API fixa de parceiros). Retornar `200` para os 5 vereditos de domínio separa com nitidez falhas de autenticação/autorização/recurso (`401`/`403`/`404`) do resultado operacional da validação do código (`allowed: true|false`, `outcome`, `message`), além de renderizar a página de gestão completa no navegador sem telas de erro genéricas e sem precisar de redirecionamento com flash em sessão.

> **Comportamento quando a página de gestão é recarregada após cancelamento vs. envio direto:**
> - Em `GET /organizer/events/:id` com `event.status === "cancelled"`, a seção `#event-checkin` exibe `<p class="notice">Evento cancelado</p>` no lugar do formulário (substituição permitida por `R10`).
> - Em `POST /organizer/events/:id/check-in` com `event.status === "cancelled"` (ex.: organizador que já estava com a página aberta antes de cancelar o evento, ou chamada direta via `curl`), o backend executa rigorosamente a ordem `1 → 2 → 3 → 4 → 5` e exibe o resultado literal em `#event-checkin` (ou retorna em JSON):
>   - código inexistente ou de outro evento → `Ingresso inválido para este evento` (Regra 1 vence Regra 2);
>   - código de qualquer ingresso deste evento cancelado (`confirmed`, `refunded`, `cancelled`, `pending`, `declined`, com `checkedIn = false` ou `true`) → `Evento cancelado` (Regra 2 vence Regras 3 e 4).

### 5.2 Renderização da Seção `#event-checkin` (`src/views/checkin.ts`)

Para manter o código da Wave 2 desacoplado e minimizar conflitos de merge em `src/views/events.ts`, a renderização da seção de check-in fica isolada no novo arquivo **`src/views/checkin.ts`**:

```ts
export interface CheckInViewFeedback {
  outcome: CheckInOutcome;
  allowed: boolean;
  message: string;
  code: string;
}

export function renderCheckInSection(
  event: EventRecord,
  feedback?: CheckInViewFeedback
): string
```

Regras de renderização da seção `<section id="event-checkin" class="panel">`:

1. **Quando `event.status === "cancelled"`:**
   - Se `feedback` estiver presente (resultado de um `POST /organizer/events/:id/check-in` enviado antes de recarregar a página): exibe o banner de resultado com a mensagem literal exata (`escapeHtml(feedback.message)` — que será `Ingresso inválido para este evento` na Regra 1 ou `Evento cancelado` na Regra 2) **sem** renderizar o formulário de check-in.
   - Se `feedback` estiver ausente (carregamento normal `GET /organizer/events/:id`): exibe `<p class="notice" data-checkin-message="Evento cancelado">Evento cancelado</p>` no lugar do campo de check-in.
2. **Quando `event.status !== "cancelled"`:**
   - Renderiza o formulário:
     ```html
     <form method="POST" action="/organizer/events/${safeId}/check-in" class="checkin-form">
       <div class="field">
         <label for="checkin-code">Código do ingresso</label>
         <input
           id="checkin-code"
           name="code"
           type="text"
           autocomplete="off"
           placeholder="Ex.: K7Q2M9XA"
           required
           value="${escapeHtml(feedback && !feedback.allowed ? feedback.code : "")}"
         />
       </div>
       <button type="submit">Validar check-in</button>
     </form>
     ```
   - Quando `feedback` estiver presente: exibe o bloco de resultado logo acima ou abaixo do formulário com `role="status"` (se `allowed`) ou `role="alert"` (se `!allowed`), atributo `data-checkin-outcome="${feedback.outcome}"` e contendo **exatamente** `escapeHtml(feedback.message)` (`Entrada liberada`, `Ingresso inválido para este evento`, `Evento cancelado`, `Ingresso não confirmado` ou `Ingresso já utilizado`).
   - Quando `feedback.allowed === true`, limpa o campo `code` para facilitar a leitura do próximo ingresso; quando `feedback.allowed === false`, mantém o código digitado escapado no input para conferência do organizador.
3. **Integração mínima em `src/views/events.ts`:**
   - Adicionar a propriedade opcional `checkInResult?: CheckInViewFeedback` no parâmetro `options` de `renderEventManagePage`.
   - Substituir o bloco placeholder `checkinSection` por `const checkinSection = renderCheckInSection(event, options?.checkInResult);`.

---

## 6. Organização dos Arquivos da F5 (Wave 2 Paralela)

```text
src/
  services/
    checkin.ts                 # (novo) CHECKIN_MESSAGES, evaluateCheckInEligibility, performCheckIn (consome F3 e F1)
  views/
    checkin.ts                 # (novo) renderCheckInSection(event, feedback?) — HTML SSR da seção #event-checkin
    events.ts                  # (edição mínima) aceita checkInResult opcional em renderEventManagePage e delega #event-checkin
  routes/
    checkin.ts                 # (novo) plugin checkinRoutes: POST /organizer/events/:id/check-in
  app.ts                       # (edição mínima) importa e registra checkinRoutes

tests/
  checkin.unit.test.ts         # (novo) testes puros das 5 regras, mensagens literais e toda a matriz de precedência 1→5
  checkin.integration.test.ts  # (novo) testes HTTP + PostgreSQL: web + partner_api, cancelamento, R13, concorrência
```

> **Preservação de contratos da Wave 0 e Wave 1:** `src/services/tickets.ts`, `src/services/events.ts`, `src/services/authService.ts`, `src/middleware/auth.ts`, `src/middleware/organizerContext.ts`, `src/services/gateway/*` e `db/migrations/*` **não são modificados** pela `F5`.

> **Segurança para merge paralelo da Wave 2:** as únicas edições em arquivos compartilhados são 1 linha de import/register em `src/app.ts` e a delegação isolada da seção `checkinSection` em `src/views/events.ts` (enquanto `F6` atua na seção de cancelamento, `F7` na seção do painel e `F8` nas rotas `/api/partner/*`).

---

## 7. Rastreabilidade com o PRD

| Critério do PRD | Regra(s) | Como esta spec atende |
|---|---|---|
| **`F5-CA01`** | `R10` | Regra 1 (`!ticket \|\| ticket.eventId !== eventId`) avaliada em primeiro lugar: código inexistente (ex.: `ZZZZZZZZ`), vazio ou de outro evento retorna literalmente `Ingresso inválido para este evento`, com `ticket: null` e sem alterar nenhum registro no banco. |
| **`F5-CA02`** | `R10` | Em evento cancelado, `GET /organizer/events/:id` substitui o campo de check-in por `Evento cancelado`; em `POST /organizer/events/:id/check-in` para um ingresso deste evento (inclusive `refunded` ou `cancelled`), a Regra 2 precede as Regras 3 e 4 e retorna literalmente `Evento cancelado`, nunca liberando entrada nem retornando `Ingresso não confirmado`. |
| **`F5-CA03`** | `R10` | Em evento não cancelado, Regra 3 (`ticket.status !== 'confirmed'`) captura `pending`, `declined`, `cancelled` e `refunded`, retornando literalmente `Ingresso não confirmado` e preservando `checked_in = FALSE`. |
| **`F5-CA04`** | `R10` | Em evento não cancelado, Regra 5 chama `markTicketCheckedIn` (`F3`) para ingresso `confirmed` com `checked_in = FALSE` (independentemente de `channel = 'web'` ou `'partner_api'`), marcando `checked_in = TRUE`, mantendo `status = 'confirmed'` e exibindo literalmente `Entrada liberada`. |
| **`F5-CA05`** | `R10` | Na 2ª (ou subsequente) leitura de ingresso com `checked_in = TRUE` em evento não cancelado e `status = 'confirmed'`, a Regra 4 retorna literalmente `Ingresso já utilizado` sem alterar o banco nem duplicar a contagem de check-ins (`COUNT(*) FILTER (WHERE status = 'confirmed' AND checked_in = TRUE)`). |
| **`F5-CA06`** | `R10` | `evaluateCheckInEligibility` impõe a cascata determinística `1 → 2 → 3 → 4 → 5`: `1 > 2` (código inexistente/outro evento em evento cancelado → `Ingresso inválido para este evento`), `2 > 3` e `2 > 4` (ingresso estornado/cancelado/usado de evento cancelado → `Evento cancelado`) e `3 > 4` (ingresso não confirmado com `checkedIn = true` → `Ingresso não confirmado`). |
| **`CF-04`** | `R09`, `R10` | Integração ponta a ponta `D3: F3 → F5`: código único gerado por `F3` é reconhecido por `F5` (`pending`/`declined` → `Ingresso não confirmado`; após `confirmed` em `F3`, 1ª leitura → `Entrada liberada` gravando `checked_in = TRUE` em `tickets`; 2ª leitura → `Ingresso já utilizado`; código de outro evento gerado por `F3` → `Ingresso inválido para este evento`). |
| **`CF-13`** | `R10`, `R11` | Integração `F6 + F5 + F3`: após cancelamento do evento com ingresso `C6` (transicionado para `refunded` em `F3`), `GET /organizer/events/:id` exibe `Evento cancelado` no lugar do campo e `POST /organizer/events/:id/check-in` com `C6` retorna literalmente `Evento cancelado` — jamais `Entrada liberada` nem `Ingresso não confirmado`. |
| **`R13` (transversal)** | `R13` | `POST /organizer/events/:id/check-in` sob `/organizer` + `requireOrganizerContext` + `getOrganizerEventById(id, organizer.id)` bloqueia visitante (`401`), participante (`403`) e Organizador B (`403`) sem expor dados do evento ou dos ingressos. |

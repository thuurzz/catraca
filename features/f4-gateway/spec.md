# Spec — F4: Gateway de Pagamento

> **Feature:** `F4` — Gateway de Pagamento  
> **Wave:** 0 *(folha — sem dependências estruturais de outras features)*  
> **Regras do PRD suportadas:** `R06` (compra responde sem esperar o gateway), `R08` (aprovação confirma ingresso; recusa libera vaga)  
> **Dependência atendida no grafo:** `D2: F4 → F3` *(provê serviço consumido pela F3 na Wave 1)*  
> **Critérios de aceite cobertos:** `F4-CA01`, `F4-CA02`, `F4-CA03`, `F4-CA04`  
> **Stack:** Node.js 22, TypeScript (`strict`, CommonJS), Fastify 5, PostgreSQL 16 (`pg`)

---

## 1. Objetivo e Escopo

A feature **F4** implementa o **gateway de pagamento simulado** que opera como modo padrão da plataforma Catraca (`GATEWAY_MODE=simulated`), sem exigir credenciais, chaves secretas ou chamadas a serviços externos de rede.

Suas responsabilidades exatas são:

1. **Validar estritamente o número do cartão** (exatos 16 dígitos numéricos) antes que qualquer ingresso seja criado ou qualquer cobrança seja iniciada (`F4-CA01`).
2. **Decidir de forma determinística** o resultado (`approved` ou `declined`) e a faixa de atraso (2–5s ou 30–40s) exclusivamente a partir dos 4 últimos dígitos do cartão (`F4-CA02`, `F4-CA03`).
3. **Executar a cobrança de forma assíncrona e persistente**, retornando imediatamente sem bloquear a chamada HTTP e resolvendo a decisão apenas após o atraso simulado, sobrevivendo a reinícios da aplicação sem perder decisões pendentes (`F4-CA02`, `F4-CA03`, `F4-CA04`).
4. **Expor uma interface TypeScript limpa e desacoplada** para a `F3` (Compras e Vagas, Wave 1) consumir na fronteira `D2`, com suporte opcional a participação na transação SQL do chamador e notificação resiliente do desfecho.

### Fora de escopo da F4

- Integração com adquirentes ou gateways reais de pagamento.
- Criação, alteração de status ou gestão de ingressos (`tickets`) e vagas — responsabilidade exclusiva da `F3`.
- Cancelamento de eventos e guarda de status terminal do ingresso (`R11`) — responsabilidade da `F3`/`F6` (embora a F4 garanta que a entrega de decisões seja idempotente e não bloqueie nem corrompa o consumidor).
- Rotas HTTP públicas de compra ou consulta de ingressos — pertencem à `F3` e à `F8`.

---

## 2. Contrato de Validação de Cartão

### 2.1 Regra canônica

Um número de cartão é considerado válido **se e somente se** for uma `string` composta exclusivamente por **exatos 16 dígitos decimais ASCII (`0`–`9`)**:

```ts
export const CARD_NUMBER_REGEX = /^\d{16}$/;
```

Qualquer outro valor **deve ser rejeitado antes** de criar ingresso (na `F3`) ou de registrar qualquer cobrança no banco (na `F4`), incluindo:

- valores que não sejam `string` em runtime (`null`, `undefined`, `number`, objeto, array);
- `string` vazia (`""`);
- menos de 16 dígitos (ex.: `"123"`, `"400000000000001"`);
- mais de 16 dígitos (ex.: `"40000000000000001"`);
- caracteres não numéricos, espaços, hífens ou letras (ex.: `"4000-0000-0000-0001"`, `"4000 0000 0000 0001"`, `"abcd000000000001"`, `"4000000000000001 "` com espaço à direita).

> **Observação intencional:** **não** é aplicada higienização implícita (como remover espaços/hífens) nem validação de dígito verificador de Luhn, pois o brief define exatamente: *"O número do cartão tem 16 dígitos (ex.: 4000000000000001); fora disso, a compra é rejeitada antes de criar o ingresso"* — e cartões de teste como `4000000000000001`, `4000000000000002`, `4000000000000003` e `4000000000000004` não obedecem ao algoritmo de Luhn.

### 2.2 Assinatura e tipos da validação

Arquivo: `src/services/gateway/cardValidation.ts`

```ts
export type CardValidationErrorCode = "invalid_card_number";

export type CardValidationResult =
  | {
      valid: true;
      cardNumber: string;
      last4: string;
    }
  | {
      valid: false;
      code: CardValidationErrorCode;
      message: string;
    };

export class InvalidCardNumberError extends Error {
  public readonly code: CardValidationErrorCode = "invalid_card_number";

  constructor(message = "Número de cartão inválido: informe exatamente 16 dígitos numéricos.") {
    super(message);
    this.name = "InvalidCardNumberError";
  }
}

export function isValidCardNumber(cardNumber: unknown): cardNumber is string;
export function validateCardNumber(cardNumber: unknown): CardValidationResult;
```

### 2.3 Garantia de defesa em profundidade

- A `F3` (e `F8`, via `F3`) deve chamar `validateCardNumber(cardNumber)` no início do fluxo de compra, rejeitando entradas inválidas antes de abrir transação, reservar vaga ou criar ingresso (`R06`, `F3-CA02`, `F8-CA04`).
- Adicionalmente, `submitCharge` na própria `F4` sempre executa `validateCardNumber` como primeira instrução; se falhar, lança `InvalidCardNumberError` sem executar nenhuma query no PostgreSQL (`F4-CA01`).
- **Privacidade mínima:** o número completo do cartão (16 dígitos) **nunca** é persistido no banco de dados nem gravado em logs — apenas `card_last4` (os 4 últimos dígitos) é armazenado para rastreabilidade.

---

## 3. Tabela de Decisão por Final do Cartão e Atrasos

Transcrição integral da especificação do enunciado (`docs/enunciado.md` — seção *"Gateway de pagamento simulado"*) e do PRD (`prd/PRD.md` — seção `F4`):

| Final do cartão (4 últimos dígitos) | Decisão (`GatewayDecision`) | Atraso no modo padrão (`simulated`) | Faixa normativa (ms) | Faixa efetiva de sorteio (ms) |
|---|---|---|---|---|
| `0001` | `approved` (aprovado) | **2 a 5 segundos** | `2000`–`5000` ms | `2100`–`4000` ms |
| `0002` | `declined` (recusado) | **2 a 5 segundos** | `2000`–`5000` ms | `2100`–`4000` ms |
| `0003` | `approved` (aprovado) | **30 a 40 segundos** | `30000`–`40000` ms | `31000`–`38000` ms |
| `0004` | `declined` (recusado) | **30 a 40 segundos** | `30000`–`40000` ms | `31000`–`38000` ms |
| Qualquer outro final (16 dígitos válidos) | `declined` (recusado) | **2 a 5 segundos** | `2000`–`5000` ms | `2100`–`4000` ms |

### 3.1 Justificativa da faixa efetiva de sorteio (margem anti-jitter)

A faixa efetiva sorteada pelo gateway fica estritamente **contida** na faixa normativa do enunciado para absorver a granularidade do tick do worker em background (`500 ms` por padrão) e pequenas variações de agendamento de I/O:

- **Cartões rápidos (`0001`, `0002`, outros):** o atraso programado (`delayMs`) cai em `[2100, 4000]` ms. Assim, o tempo real observado pelo cliente/avaliador fica garantidamente **>= 2,0s** e **<= 4,6s** (nunca prematuro abaixo de 2s e nunca ultrapassando o teto de 5s exigido no fluxo do avaliador).
- **Cartões lentos (`0003`, `0004`):** o atraso programado (`delayMs`) cai em `[31000, 38000]` ms. Assim:
  - antes de completar 30 segundos (`t < 30s`), a cobrança permanece **100% garantidamente `pending`** (`F4-CA03`, passos 7 e 12 do avaliador);
  - a resolução efetiva ocorre sempre entre **31s e 38,6s**, confortavelmente dentro de **30 a 40 segundos** e bem antes da conferência aos 45 segundos (passos 8 e 14 do avaliador).

### 3.2 Função pura de mapeamento

Arquivo: `src/services/gateway/rules.ts`

```ts
export type GatewayDecision = "approved" | "declined";
export type GatewayDelayBand = "fast" | "slow";

export interface GatewayDelayConfig {
  fastMinMs: number; // default: 2100
  fastMaxMs: number; // default: 4000
  slowMinMs: number; // default: 31000
  slowMaxMs: number; // default: 38000
}

export interface CardDecisionPlan {
  last4: string;
  decision: GatewayDecision;
  delayBand: GatewayDelayBand;
  delayMs: number;
}

export function resolveCardDecisionPlan(
  cardNumber: string,
  delayConfig?: Partial<GatewayDelayConfig>,
  randomFn?: () => number
): CardDecisionPlan;
```

- A função valida o cartão (lançando `InvalidCardNumberError` se inválido), extrai `last4 = cardNumber.slice(-4)`, determina `decision` e `delayBand` pela tabela determinística e calcula `delayMs = Math.floor(min + randomFn() * (max - min + 1))` (limitado ao intervalo fechado `[min, max]`).
- Com `randomFn` injetável, testes unitários verificam o comportamento determinístico nos limites inferior, intermediário e superior de cada faixa.

### 3.3 Modo padrão e override exclusivo para testes automatizados

- Em `src/config.ts`, o modo padrão já é `gatewayMode: process.env.GATEWAY_MODE ?? "simulated"`.
- Nenhuma chave de API ou credencial externa é necessária; nenhuma chamada de rede externa é feita.
- **Variáveis de ambiente opcionais** (somente para acelerar suítes automatizadas locais quando desejado; **ausentes** no `.env.example`, no `docker-compose.yml` e no ambiente padrão do avaliador):
  - `GATEWAY_FAST_MIN_MS` (default `2100`)
  - `GATEWAY_FAST_MAX_MS` (default `4000`)
  - `GATEWAY_SLOW_MIN_MS` (default `31000`)
  - `GATEWAY_SLOW_MAX_MS` (default `38000`)
  - `GATEWAY_POLL_INTERVAL_MS` (default `500`)
- Se `GATEWAY_MODE` for diferente de `"simulated"`, a aplicação deve rejeitar explicitamente na inicialização com erro descritivo (pois gateway real está fora de escopo do MVP).

---

## 4. Decisão Arquitetural de Assincronia e Persistência

### 4.1 Por que não usar apenas `setTimeout` em memória

Agendar resoluções apenas com `setTimeout` em memória violaria `F4-CA04`:
- um restart do container `app` (`docker compose restart app`) ou crash do processo perderia todas as cobranças pendentes (especialmente cartões lentos de 30–40s);
- não haveria rastro persistido para auditoria ou entrega garantida (at-least-once) ao consumidor `F3`.

### 4.2 Modelo de persistência: tabela `payment_charges`

Como `F4` é uma folha da Wave 0 e a tabela `tickets` ainda será introduzida pela `F3` na Wave 1, a `F4` mantém sua própria tabela no PostgreSQL via migração idempotente `db/migrations/004_f4_payment_charges.sql`:

> **Convenção de numeração:** o prefixo `004_f4_...` evita colisão com migrações da `F1` (`001_...`) e da `F2` (`002_...`) na Wave 0. Como `scripts/up.sh` reaplica todas as migrações a cada subida, o SQL é estritamente idempotente (`IF NOT EXISTS`).

```sql
CREATE TABLE IF NOT EXISTS payment_charges (
  id TEXT PRIMARY KEY,
  reference_id TEXT NOT NULL UNIQUE,
  card_last4 CHAR(4) NOT NULL,
  planned_decision TEXT NOT NULL CHECK (planned_decision IN ('approved', 'declined')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined')),
  decide_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ NULL,
  callback_delivered_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_charges_pending_decide_at
  ON payment_charges (decide_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_payment_charges_undelivered
  ON payment_charges (resolved_at)
  WHERE status <> 'pending' AND callback_delivered_at IS NULL;
```

#### Semântica das colunas

| Coluna | Propósito |
|---|---|
| `id` | Identificador único da cobrança (ex.: `chg_<uuid/hex>`). |
| `reference_id` | Chave de correlação fornecida pelo consumidor (na `F3`, será o `ticketId`). Restrição `UNIQUE` evita duplicidade de cobrança para o mesmo ingresso. |
| `card_last4` | 4 últimos dígitos do cartão validado (rastreabilidade sem armazenar PAN). |
| `planned_decision` | Decisão determinística calculada na submissão (`approved` ou `declined`). **Interna ao gateway**: nunca é exposta nas APIs de leitura enquanto `status = 'pending'`. |
| `status` | Estado observável da cobrança: inicia em `pending`; só transiciona para `approved` ou `declined` quando `NOW() >= decide_at`. |
| `decide_at` | Instante exato (`TIMESTAMPTZ`) calculado com o relógio do PostgreSQL (`NOW() + ($delayMs * INTERVAL '1 millisecond')`) a partir do qual o gateway libera a decisão. Usar o relógio do próprio PostgreSQL elimina drift entre relógios de containers/host. |
| `resolved_at` | Timestamp em que a cobrança deixou o estado `pending`. |
| `callback_delivered_at` | Timestamp em que o handler registrado pelo consumidor (`F3`) processou a decisão com sucesso. Permite retomada segura após crash/restart entre a resolução e o processamento da `F3`. |

### 4.3 Fluxo de execução assíncrona (Resolvedor Híbrido)

1. **Submissão não bloqueante (`submitCharge`):**
   - Valida o cartão (`validateCardNumber`).
   - Calcula `plan = resolveCardDecisionPlan(cardNumber)`.
   - Executa `INSERT INTO payment_charges (...) VALUES (...) RETURNING id, reference_id, card_last4, status, decide_at, created_at` (usando o `dbClient` da transação do chamador se fornecido, ou o `pool` padrão).
   - **Retorna imediatamente** com `{ chargeId, referenceId, cardLast4, status: "pending", decideAt }` sem aguardar `delayMs` (`R06`).

2. **Dois gatilhos complementares de resolução (garantindo pontualidade e zero dependência de polling externo):**
   - **Gatilho A — Worker periódico em background (`GatewayWorker`):**
     - Roda a cada `GATEWAY_POLL_INTERVAL_MS` (padrão `500 ms`) enquanto o servidor estiver ativo.
     - Executa `resolveDueCharges()` para transicionar cobranças vencidas (`status = 'pending' AND decide_at <= NOW()`) e disparar entregas pendentes de callback (`status <> 'pending' AND callback_delivered_at IS NULL`).
     - Garante que aprovações e recusas aconteçam em segundo plano mesmo sem nenhuma leitura HTTP intermediária (ex.: liberação automática da vaga após recusa lenta de 30–40s).
   - **Gatilho B — Resolução preguiçosa (*lazy resolution*):**
     - As consultas `getChargeByReference(referenceId)` e `getChargeById(chargeId)` (assim como qualquer chamada direta de `resolveDueCharges()` pela `F3` antes de ler ingressos/vagas/painel) resolvem imediatamente as cobranças cujo `decide_at <= NOW()`.
     - Elimina qualquer atraso residual de tick no momento exato de uma consulta e facilita testes determinísticos em `Vitest` sem depender de `sleep` de polling.

3. **Segurança sob concorrência e idempotência do resolvedor:**
   - A transição de cobranças vencidas é feita de forma atômica no PostgreSQL com `FOR UPDATE SKIP LOCKED`:
     ```sql
     UPDATE payment_charges
        SET status = planned_decision,
            resolved_at = NOW()
      WHERE id IN (
        SELECT id
          FROM payment_charges
         WHERE status = 'pending'
           AND decide_at <= NOW()
         ORDER BY decide_at ASC
         FOR UPDATE SKIP LOCKED
      )
     RETURNING id, reference_id, status, decide_at, resolved_at;
     ```
   - Assim, execuções simultâneas do worker e de leituras preguiçosas nunca competem pela mesma linha, nunca geram deadlock e nunca disparam a transição duas vezes.
   - A entrega ao callback registrado (quando existir consumidor `F3`) ocorre em seguida para registros com `status <> 'pending' AND callback_delivered_at IS NULL`, protegida por lock por linha (`FOR UPDATE SKIP LOCKED`) dentro de transação ou marcação individual de `callback_delivered_at = NOW()` após a `Promise` do handler resolver com sucesso.
   - Se o handler lançar erro transitório (ex.: reinício durante processamento), `callback_delivered_at` permanece `NULL` e o próximo ciclo tenta novamente até obter sucesso.
   - Se **nenhum** handler estiver registrado (cenário da `F4` isolada na Wave 0), o resolvedor ainda conclui a transição `pending → approved | declined` e mantém `callback_delivered_at = NULL`, permitindo tanto validar a `F4` isoladamente quanto permitir que um consumidor registrado posteriormente drene eventos pendentes se necessário.
   - **Proteção contra reentrância no worker:** o loop em background usa `setTimeout` encadeado (ou flag `isTickRunning`) em vez de `setInterval` cego, impedindo acúmulo de ticks sobrepostos caso o banco esteja momentaneamente lento.

4. **Sobrevivência a restart (`F4-CA04`):**
   - Ao reiniciar o container `app` (`docker compose restart app`), o PostgreSQL preserva todas as linhas de `payment_charges` (incluindo `decide_at`).
   - Quando a aplicação sobe novamente, o `GatewayWorker` inicia no hook `onReady` do Fastify e imediatamente processa:
     - cobranças que já venceram durante o restart (`decide_at <= NOW()`);
     - cobranças cujo `decide_at` ainda está no futuro, no instante em que vencerem;
     - cobranças resolvidas cujo `callback_delivered_at` ainda estava `NULL`.

---

## 5. Encaixe no Fastify + `pg` e Interface para a F3 (`D2`)

### 5.1 Estrutura de arquivos proposta

```text
db/
└── migrations/
    └── 004_f4_payment_charges.sql       # Tabela payment_charges e índices parciais (idempotente)

src/
├── config.ts                            # Adiciona parâmetros opcionais de latência/polling do gateway
├── app.ts                               # Registra plugin Fastify do gateway (decoração app.gateway + lifecycle)
├── server.ts                            # Mantém startup/shutdown gracioso (app.close() encerra o worker)
└── services/
    └── gateway/
        ├── index.ts                     # Barrel export público consumido pela F3
        ├── types.ts                     # Interfaces e tipos de domínio da F4
        ├── cardValidation.ts            # Validação estrita de 16 dígitos + InvalidCardNumberError
        ├── rules.ts                     # Tabela determinística 0001/0002/0003/0004/outros + faixas de atraso
        ├── paymentGateway.ts            # Implementação SimulatedPaymentGateway (pg Pool / PoolClient)
        └── worker.ts                    # Loop periódico de resolução com shutdown gracioso e plugin Fastify

tests/
├── gateway.unit.test.ts                 # Testes determinísticos (validação, regras, faixas, erros)
└── gateway.integration.test.ts          # Testes contra PostgreSQL (persistência, lazy/worker, concorrência, callback)
```

### 5.2 Interface pública exposta para a F3

Arquivo: `src/services/gateway/types.ts` (reexportado em `src/services/gateway/index.ts`)

```ts
import type { Pool, PoolClient } from "pg";

export type GatewayDecision = "approved" | "declined";
export type ChargeStatus = "pending" | GatewayDecision;

export interface SubmitChargeInput {
  referenceId: string; // Na F3: ticketId
  cardNumber: string;  // 16 dígitos numéricos
}

export interface ChargeSubmission {
  chargeId: string;
  referenceId: string;
  cardLast4: string;
  status: "pending";
  decideAt: Date;
  createdAt: Date;
}

export interface ChargeState {
  chargeId: string;
  referenceId: string;
  cardLast4: string;
  status: ChargeStatus;
  decideAt: Date;
  resolvedAt: Date | null;
  createdAt: Date;
}

export interface PaymentDecisionEvent {
  chargeId: string;
  referenceId: string;
  decision: GatewayDecision;
  resolvedAt: Date;
}

export type PaymentDecisionHandler = (event: PaymentDecisionEvent) => Promise<void>;

export interface PaymentGateway {
  validateCard(cardNumber: unknown): CardValidationResult;
  submitCharge(input: SubmitChargeInput, dbClient?: PoolClient): Promise<ChargeSubmission>;
  getChargeByReference(referenceId: string): Promise<ChargeState | null>;
  getChargeById(chargeId: string): Promise<ChargeState | null>;
  resolveDueCharges(now?: Date): Promise<PaymentDecisionEvent[]>;
  registerDecisionHandler(handler: PaymentDecisionHandler): void;
}

export interface CreateGatewayOptions {
  delayConfig?: Partial<GatewayDelayConfig>;
  randomFn?: () => number;
}

export function createSimulatedPaymentGateway(
  pool: Pool,
  options?: CreateGatewayOptions
): PaymentGateway;
```

> **Símbolos públicos obrigatórios em `src/services/gateway/index.ts`:** `validateCardNumber`, `isValidCardNumber`, `InvalidCardNumberError`, `resolveCardDecisionPlan`, `SimulatedPaymentGateway`, `createSimulatedPaymentGateway`, `GatewayWorker`, `registerGateway` e todos os tipos de `types.ts`.

### 5.3 Como a F3 vai consumir a F4 (Handoff da Wave 0 → Wave 1)

Na Wave 1, a `F3` integrará com a `F4` sem precisar alterar nada do contrato da `F4`:

1. **Na inicialização do app (`F3`):** registra um único handler via `app.gateway.registerDecisionHandler(async ({ referenceId: ticketId, decision }) => { ... })`.
   - Esse handler da `F3` executará a mutação transacional condicionada a `WHERE id = $1 AND status = 'pending'` (confirmando ou recusando + liberando vaga) — o que também blinda automaticamente `R11` (`F6`), descartando decisões tardias de cartões `0003`/`0004` caso o ingresso já tenha sido cancelado.
2. **No fluxo de compra (`F3`):**
   - Chama `app.gateway.validateCard(cardNumber)` **antes** de abrir transação ou verificar vagas (garantindo a precedência de erro `422 invalid_request` na `F8` e `F3-CA02`).
   - Dentro da mesma transação SQL em que reserva a vaga e insere o ingresso `pending`, chama `await app.gateway.submitCharge({ referenceId: ticketId, cardNumber }, txClient)`.
   - Comita a transação e responde imediatamente ao usuário/parceiro com o ingresso `pending` (`R06`).
3. **Nas consultas de ingressos/painel/vagas (`F3`/`F7`/`F8`):**
   - Pode opcionalmente chamar `await app.gateway.resolveDueCharges()` antes da leitura (além do worker em background), garantindo estado sempre atualizado no momento exato do recarregamento da página ou consulta na API.

### 5.4 Integração com o ciclo de vida do Fastify

Em `src/app.ts` (`BuildAppOptions`):
```ts
export interface BuildAppOptions {
  logger?: boolean;
  startGatewayWorker?: boolean; // default: true em produção/server.ts; pode ser false em testes unitários isolados
  gateway?: PaymentGateway;     // permite injeção em testes se necessário
}
```

- O plugin `gatewayPlugin` decora a instância Fastify com `app.gateway`.
- No hook `onReady`: quando `startGatewayWorker !== false`, inicia o `GatewayWorker` com intervalo `config.gatewayPollIntervalMs` (default `500 ms`), logando eventuais erros de tick sem derrubar o processo.
- No hook `onClose`: interrompe o timer do `GatewayWorker` e aguarda o tick em andamento concluir antes de encerrar o `pool` do PostgreSQL em `src/server.ts`, garantindo shutdown limpo (`./scripts/down.sh`, `SIGINT`, `SIGTERM`).

---

## 6. Rastreabilidade com o PRD

| Critério do PRD | Regra | Como esta spec atende |
|---|---|---|
| **`F4-CA01`** | `R06` | `validateCardNumber` com `/^\d{16}$/` (somente `string` de 16 dígitos) chamado antes de qualquer operação de banco e reforçado dentro de `submitCharge`. |
| **`F4-CA02`** | `R06`, `R08` | Modo padrão `simulated` sem chaves externas; `submitCharge` retorna imediatamente `pending`; tabela determinística resolve `0001 → approved`, `0002 → declined` e qualquer outro final `→ declined` entre 2 e 5s (faixa efetiva 2,1–4,0s). |
| **`F4-CA03`** | `R06`, `R08` | Tabela determinística resolve `0003 → approved` e `0004 → declined` entre 30 e 40s (faixa efetiva 31,0–38,0s), permanecendo `pending` antes de 30s. |
| **`F4-CA04`** | `R06`, `R08` | Agendamento persistido em PostgreSQL (`payment_charges.decide_at`), zero chamadas externas de rede, resolvedor híbrido (worker periódico + lazy) com `FOR UPDATE SKIP LOCKED` e `callback_delivered_at` sobrevivendo a restart. |

# Plano de Implementação — F4: Gateway de Pagamento

> **Feature:** `F4` — Gateway de Pagamento  
> **Wave:** 0 *(folha)*  
> **Referência técnica:** [spec.md](file:///home/hermes/catraca/features/f4-gateway/spec.md)  
> **Referência de verificação:** [contrato.md](file:///home/hermes/catraca/features/f4-gateway/contrato.md)

---

## Visão Geral das Etapas

A implementação segue uma sequência incremental de **7 etapas**, indo da persistência e regras puras até o resolvedor concorrente, integração com Fastify e suíte completa de testes automatizados. Nenhuma etapa altera o contrato das demais features da Wave 0 (`F1` e `F2`).

---

## Etapa 1 — Migração SQL idempotente e configuração do gateway

**Objetivo:** criar a estrutura de persistência da `F4` no PostgreSQL e expor os parâmetros opcionais de configuração mantendo o modo simulado padrão intacto.

**Arquivos envolvidos:**
- `db/migrations/004_f4_payment_charges.sql` *(novo)*
- `src/config.ts` *(alterado)*

**Ações:**
1. Criar `db/migrations/004_f4_payment_charges.sql` com `CREATE TABLE IF NOT EXISTS payment_charges (...)` contendo `id`, `reference_id` (`UNIQUE`), `card_last4`, `planned_decision`, `status`, `decide_at`, `resolved_at`, `callback_delivered_at`, `created_at` e os dois índices parciais (`idx_payment_charges_pending_decide_at` e `idx_payment_charges_undelivered`).
2. Atualizar `src/config.ts` para ler, com defaults seguros conformes à spec:
   - `gatewayMode`: `process.env.GATEWAY_MODE ?? "simulated"` (já existente);
   - `gatewayFastMinMs`: default `2100`;
   - `gatewayFastMaxMs`: default `4000`;
   - `gatewaySlowMinMs`: default `31000`;
   - `gatewaySlowMaxMs`: default `38000`;
   - `gatewayPollIntervalMs`: default `500`.
3. Garantir que `docker-compose.yml` e `.env.example` **não** definam overrides de latência (preservando o modo padrão do produto).

**Verificação da etapa:**
- `./scripts/up.sh` aplica `004_f4_payment_charges.sql` sem erros e pode ser executado duas vezes seguidas (idempotência).
- `docker compose exec -T db psql -U catraca -d catraca -c "\d payment_charges"` exibe a tabela e os índices esperados.

---

## Etapa 2 — Tipos públicos e validação estrita de cartão

**Objetivo:** implementar o contrato de tipos da `F4` e a validação estrita de cartões de 16 dígitos numéricos (`F4-CA01`).

**Arquivos envolvidos:**
- `src/services/gateway/types.ts` *(novo)*
- `src/services/gateway/cardValidation.ts` *(novo)*

**Ações:**
1. Definir em `types.ts` todos os tipos públicos (`GatewayDecision`, `ChargeStatus`, `SubmitChargeInput`, `ChargeSubmission`, `ChargeState`, `PaymentDecisionEvent`, `PaymentDecisionHandler`, `PaymentGateway`, `GatewayDelayConfig`, `CardDecisionPlan`).
2. Implementar em `cardValidation.ts`:
   - constante `CARD_NUMBER_REGEX = /^\d{16}$/`;
   - classe `InvalidCardNumberError` com `code = "invalid_card_number"`;
   - `isValidCardNumber(cardNumber: unknown): cardNumber is string` verificando `typeof cardNumber === "string" && CARD_NUMBER_REGEX.test(cardNumber)`;
   - `validateCardNumber(cardNumber: unknown): CardValidationResult` retornando `{ valid: true, cardNumber, last4 }` ou `{ valid: false, code: "invalid_card_number", message }`.

**Verificação da etapa:**
- `npm run typecheck` passa sem erros.
- Casos válidos (`"4000000000000001"`, `"0000000000009999"`) retornam `valid: true` com `last4` correto; casos inválidos (`""`, `"123"`, `"40000000000000001"`, `"4000-0000-0000-0001"`, `"abcd000000000001"`, `null`, `4000000000000001`) retornam `valid: false`.

---

## Etapa 3 — Regras determinísticas de decisão e cálculo de atraso

**Objetivo:** implementar a tabela determinística por final do cartão (`0001`, `0002`, `0003`, `0004` e outros) e o cálculo das faixas de atraso (`F4-CA02`, `F4-CA03`).

**Arquivos envolvidos:**
- `src/services/gateway/rules.ts` *(novo)*

**Ações:**
1. Implementar `resolveCardDecisionPlan(cardNumber, delayConfig?, randomFn?)`:
   - validar o cartão com `validateCardNumber` (lançando `InvalidCardNumberError` se inválido);
   - mapear `last4`:
     - `"0001"` → `decision: "approved"`, `delayBand: "fast"`;
     - `"0002"` → `decision: "declined"`, `delayBand: "fast"`;
     - `"0003"` → `decision: "approved"`, `delayBand: "slow"`;
     - `"0004"` → `decision: "declined"`, `delayBand: "slow"`;
     - qualquer outro final → `decision: "declined"`, `delayBand: "fast"`.
   - calcular `delayMs` inteiro dentro de `[minMs, maxMs]` conforme `delayBand`, usando `randomFn` (default `Math.random`) e validando `minMs >= 0 && maxMs >= minMs`.

**Verificação da etapa:**
- Com `randomFn = () => 0` e `randomFn = () => 0.999999`, todos os finais geram decisões exatas e atrasos estritamente dentro de `[2100, 4000]` ms (rápidos) e `[31000, 38000]` ms (lentos).

---

## Etapa 4 — Serviço persistente de cobrança assíncrona (`SimulatedPaymentGateway`)

**Objetivo:** implementar o núcleo de persistência e consulta da `F4` usando `pg`, garantindo submissão não bloqueante, suporte a transação externa (`PoolClient`) e resolução preguiçosa (`F4-CA01`–`F4-CA04`).

**Arquivos envolvidos:**
- `src/services/gateway/paymentGateway.ts` *(novo)*

**Ações:**
1. Implementar a classe `SimulatedPaymentGateway implements PaymentGateway` recebendo `pool: Pool`, `delayConfig` e opcionalmente `randomFn`.
2. Validar no construtor que `config.gatewayMode === "simulated"` (falha rápida se configurado modo não suportado).
3. Implementar `submitCharge(input, dbClient?)`:
   - validar `cardNumber` antes de qualquer query (lança `InvalidCardNumberError`);
   - resolver o plano (`planned_decision` e `delayMs`) via `resolveCardDecisionPlan`;
   - gerar `id` único (`chg_${crypto.randomBytes(8).toString("hex")}`);
   - executar `INSERT INTO payment_charges` gravando `status = 'pending'`, `card_last4`, `planned_decision` e `decide_at = NOW() + ($5 * INTERVAL '1 millisecond')`;
   - retornar imediatamente `{ chargeId, referenceId, cardLast4, status: "pending", decideAt, createdAt }` **sem** expor `planned_decision`.
4. Implementar `resolveDueCharges(now?: Date)`:
   - executar o `UPDATE ... WHERE id IN (SELECT id FROM payment_charges WHERE status = 'pending' AND decide_at <= $now ORDER BY decide_at ASC FOR UPDATE SKIP LOCKED) RETURNING ...` (usando `NOW()` do banco quando `now` for omitido);
   - se houver `decisionHandler` registrado, buscar e entregar de forma resiliente os eventos pendentes de entrega (`status <> 'pending' AND callback_delivered_at IS NULL`) com `FOR UPDATE SKIP LOCKED`, marcando `callback_delivered_at = NOW()` somente após o handler concluir com sucesso.
5. Implementar `getChargeByReference(referenceId)` e `getChargeById(chargeId)`:
   - acionar `resolveDueCharges()` (resolução preguiçosa) antes do `SELECT`;
   - retornar `ChargeState | null` sem jamais expor `planned_decision`.
6. Implementar `registerDecisionHandler(handler)` permitindo à `F3` plugar sua função de reconciliação na Wave 1, e exportar a factory `createSimulatedPaymentGateway(pool, options?)` que instancia `SimulatedPaymentGateway` com os defaults de `src/config.ts`.

**Verificação da etapa:**
- Chamada `submitCharge` com cartão inválido lança erro e deixa `SELECT count(*) FROM payment_charges` inalterado.
- Chamada `submitCharge` com cartão válido retorna em poucos milissegundos com `status: "pending"` e grava linha persistida no banco.
- `getChargeByReference` retorna `status: "pending"` antes de `decide_at` e `approved`/`declined` após `decide_at`.

---

## Etapa 5 — Resolvedor em background (`GatewayWorker`) e plugin Fastify

**Objetivo:** garantir que cobranças sejam resolvidas automaticamente em segundo plano sem depender de polling HTTP, com retomada automática após restart e desligamento gracioso (`F4-CA04`).

**Arquivos envolvidos:**
- `src/services/gateway/worker.ts` *(novo)*
- `src/services/gateway/index.ts` *(novo)*
- `src/app.ts` *(alterado)*

**Ações:**
1. Implementar `GatewayWorker` com loop baseado em `setTimeout` encadeado (sem sobreposição de ticks):
   - `start()`: agenda o primeiro ciclo imediato (para drenar cobranças vencidas durante um restart) e segue a cada `pollIntervalMs`;
   - `stop()`: cancela o timer agendado e aguarda eventual ciclo em execução finalizar;
   - captura e registra erros de tick no logger do Fastify sem derrubar o servidor.
2. Criar plugin/helper `registerGateway(app, options)` que:
   - instancia `SimulatedPaymentGateway` usando `pool` e `config`;
   - decora a instância Fastify com `app.gateway` (com augmentação de tipo `FastifyInstance` em TypeScript);
   - inicia o `GatewayWorker` no hook `onReady` (quando `startGatewayWorker !== false`);
   - encerra o `GatewayWorker` no hook `onClose`.
3. Exportar a API limpa em `src/services/gateway/index.ts` (`validateCardNumber`, `isValidCardNumber`, `InvalidCardNumberError`, `resolveCardDecisionPlan`, `SimulatedPaymentGateway`, `createSimulatedPaymentGateway`, `GatewayWorker`, `registerGateway` e tipos públicos) para consumo direto pela `F3` e verificação pelo avaliador.
4. Registrar o plugin em `src/app.ts` mantendo `healthRoutes` e demais rotas intactas.

**Verificação da etapa:**
- `src/server.ts` sobe com o worker ativo e encerra limpo em `SIGINT`/`SIGTERM` sem handles abertos.
- `GET /health` continua retornando `200 {"ok":true}`.

---

## Etapa 6 — Suíte de testes automatizados (determinísticos e de integração)

**Objetivo:** cobrir integralmente validação, regras determinísticas, assincronia, concorrência de resolução, entrega de callback e resiliência contra PostgreSQL real.

**Arquivos envolvidos:**
- `tests/gateway.unit.test.ts` *(novo)*
- `tests/gateway.integration.test.ts` *(novo)*

**Ações:**
1. **`tests/gateway.unit.test.ts` (rápidos e 100% determinísticos, sem banco):**
   - `F4-CA01`: testar todos os formatos inválidos de cartão (`""`, `"123"`, 15 dígitos, 17 dígitos, hífens, espaços, letras, `null`, `undefined`, número) e válidos (16 dígitos).
   - `F4-CA02` e `F4-CA03`: testar `resolveCardDecisionPlan` para `0001`, `0002`, `0003`, `0004` e outros finais (`9999`, `0000`, `1234`, `0005`), verificando decisão exata e limites mínimo/máximo de atraso com `randomFn` controlada (`0`, `0.5`, `0.9999`).
   - Confirmar que os defaults de configuração correspondem ao modo simulado (`2000–5000 ms` e `30000–40000 ms`) sem exigir chaves externas.
2. **`tests/gateway.integration.test.ts` (contra PostgreSQL, usando override curto ou relógio explícito `now` para rodar rápido nos gates):**
   - Submissão com cartão inválido não grava nada em `payment_charges`.
   - Submissão com cartão válido retorna imediatamente `pending`, grava `card_last4` (nunca o número completo) e persiste `decide_at`.
   - Antes de `decide_at`, `getChargeByReference` e `resolveDueCharges` mantêm status `pending`.
   - A partir de `decide_at`, `resolveDueCharges` transiciona para `approved` (`0001`/`0003`) ou `declined` (`0002`/`0004`/`9999`), preenche `resolved_at` e entrega ao `decisionHandler` exatamente uma vez.
   - Concorrência: duas chamadas simultâneas de `resolveDueCharges` (`Promise.all`) resolvem cada cobrança exatamente uma vez (sem duplicidade de callback).
   - Resiliência de callback: falha transitória no handler deixa `callback_delivered_at = NULL`, e uma nova execução reentrega com sucesso.
   - Simulação de restart: criar uma nova instância de `SimulatedPaymentGateway` apontando para o mesmo banco encontra e resolve cobranças criadas pela instância anterior.
   - Limpeza dos registros de teste ao final (`afterEach`/`afterAll`) usando prefixo exclusivo (ex.: `test_f4_%`) para não interferir em dados de outros testes.

**Verificação da etapa:**
- `./scripts/gates.sh` passa integralmente (`typecheck` → `lint` → `vitest run`).

---

## Etapa 7 — Verificação ponta a ponta no modo padrão (sem overrides)

**Objetivo:** validar no container Docker em modo padrão (`./scripts/up.sh`) que os atrasos reais de 2–5s e 30–40s e a sobrevivência a restart do container `app` funcionam conforme o [contrato.md](file:///home/hermes/catraca/features/f4-gateway/contrato.md).

**Ações:**
1. Subir o ambiente limpo com `./scripts/up.sh`.
2. Executar a checagem de gates (`./scripts/gates.sh`).
3. Confirmar que não há variáveis de override ativas no container `app` (`GATEWAY_MODE=simulated`) e preparar o commit da implementação (`feat(f4): ...`) pronto para o avaliador independente exercitar o `contrato.md`.

**Critério de conclusão:**
- Todas as 7 etapas concluídas, `./scripts/gates.sh` verde, `./scripts/up.sh` saudável e código commitado sem alterar nenhum arquivo fora do escopo da `F4`.

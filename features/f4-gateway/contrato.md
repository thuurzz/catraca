# Contrato de Avaliação — F4: Gateway de Pagamento

> **Feature:** `F4` — Gateway de Pagamento  
> **Wave:** 0 *(folha — avaliada de forma independente antes da implementação da `F3`)*  
> **Regras do PRD:** `R06`, `R08`  
> **Critérios do PRD cobertos:** `F4-CA01`, `F4-CA02`, `F4-CA03`, `F4-CA04`  
> **Spec de referência:** [spec.md](file:///home/hermes/catraca/features/f4-gateway/spec.md)  
> **Plano de referência:** [plano.md](file:///home/hermes/catraca/features/f4-gateway/plano.md)

Este documento é o **acordo formal entre implementador e avaliador independente**. Todos os itens abaixo são verificáveis por comando concreto e/ou efeito observável no ambiente padrão do produto.

---

## 1. Pré-requisitos de Ambiente

Antes de iniciar a avaliação dos itens, o avaliador deve garantir o ambiente limpo no modo padrão:

1. **Repositório na raiz do projeto** (`/home/hermes/catraca` ou clone limpo) no commit a ser avaliado.
2. **Nenhuma variável de override de gateway ou chave externa configurada** no shell nem no `.env` (`GATEWAY_MODE` ausente ou igual a `simulated`; nenhuma variável `GATEWAY_*_MS` definida).
3. **Subir o harness com o comando oficial:**
   ```bash
   ./scripts/up.sh
   ```
4. **Confirmar serviços ativos e modo simulado no container `app`:**
   ```bash
   curl -fsS http://localhost:3000/health
   # Esperado: {"ok":true}

   docker compose exec -T app printenv GATEWAY_MODE
   # Esperado: simulated

   docker compose exec -T db psql -U catraca -d catraca -c "\d payment_charges"
   # Esperado: tabela payment_charges existente com colunas id, reference_id, card_last4, planned_decision, status, decide_at, resolved_at, callback_delivered_at, created_at
   ```

> **Nota sobre execução de comandos de verificação no container `app`:** como o código compilado está em `/app/dist` dentro do container `app` (conectado diretamente ao PostgreSQL `db` com o modo padrão ativo e o worker rodando em background), os comandos de verificação abaixo executam `node` dentro do container `app` (ou `npx tsx` no host apontando para o mesmo PostgreSQL), exercitando exatamente o artefato entregue em modo padrão.

---

## 2. Itens Verificáveis

### `F4-V01` — Validação estrita de cartão de 16 dígitos rejeita entradas inválidas antes de qualquer cobrança

- **Objetivo:** comprovar que números de cartão inválidos são rejeitados na validação e também bloqueados por `submitCharge` sem gravar nenhum registro em `payment_charges`.
- **Comando concreto:**
  ```bash
  docker compose exec -T app node -e '
  const { validateCardNumber, createSimulatedPaymentGateway } = require("./dist/services/gateway");
  const { pool } = require("./dist/db/pool");

  (async () => {
    const invalidInputs = [
      "",
      "123",
      "400000000000001",       // 15 dígitos
      "40000000000000001",     // 17 dígitos
      "4000-0000-0000-0001",   // hífens
      "4000 0000 0000 0001",   // espaços
      "abcd000000000001",      // letras
      null,
      undefined,
      4000000000000001         // number, não string
    ];

    const gw = createSimulatedPaymentGateway(pool);
    const before = await pool.query("SELECT count(*)::int AS c FROM payment_charges WHERE reference_id LIKE $1", ["eval_v01_%"]);

    for (let i = 0; i < invalidInputs.length; i++) {
      const input = invalidInputs[i];
      const res = validateCardNumber(input);
      if (res.valid !== false) {
        throw new Error(`Entrada inválida foi aceita em validateCardNumber: ${JSON.stringify(input)}`);
      }
      let rejected = false;
      try {
        await gw.submitCharge({ referenceId: `eval_v01_${i}`, cardNumber: input });
      } catch (err) {
        rejected = err && err.code === "invalid_card_number";
      }
      if (!rejected) {
        throw new Error(`submitCharge não rejeitou entrada inválida: ${JSON.stringify(input)}`);
      }
    }

    const after = await pool.query("SELECT count(*)::int AS c FROM payment_charges WHERE reference_id LIKE $1", ["eval_v01_%"]);
    console.log(JSON.stringify({ tested: invalidInputs.length, before: before.rows[0].c, after: after.rows[0].c }));
    await pool.end();
  })().catch((e) => { console.error(e); process.exit(1); });
  '
  ```
- **Efeito observável esperado:**
  - Exit code `0`.
  - Saída JSON com `tested: 10`, `before: 0`, `after: 0`.
  - Nenhuma cobrança criada no banco para entradas inválidas.

---

### `F4-V02` — Submissão com cartão válido retorna imediatamente sem aguardar decisão do gateway

- **Objetivo:** comprovar que `submitCharge` não bloqueia a chamada, retorna `status: "pending"` imediatamente e não expõe `plannedDecision` nem armazena o número completo do cartão.
- **Comando concreto:**
  ```bash
  docker compose exec -T app node -e '
  const { createSimulatedPaymentGateway } = require("./dist/services/gateway");
  const { pool } = require("./dist/db/pool");

  (async () => {
    const gw = createSimulatedPaymentGateway(pool);
    const ref = `eval_v02_${Date.now()}`;
    const t0 = Date.now();
    const submission = await gw.submitCharge({ referenceId: ref, cardNumber: "4000000000000003" });
    const elapsedMs = Date.now() - t0;

    const dbRow = await pool.query("SELECT id, reference_id, card_last4, status FROM payment_charges WHERE reference_id = $1", [ref]);
    console.log(JSON.stringify({
      elapsedMs,
      status: submission.status,
      hasPlannedDecisionProp: "plannedDecision" in submission,
      cardLast4: submission.cardLast4,
      dbStatus: dbRow.rows[0].status,
      dbLast4: dbRow.rows[0].card_last4
    }));

    if (elapsedMs >= 1000) throw new Error(`submitCharge bloqueou por ${elapsedMs}ms`);
    if (submission.status !== "pending") throw new Error(`Status inicial inesperado: ${submission.status}`);
    if ("plannedDecision" in submission) throw new Error("plannedDecision não deve ser exposto");
    if (dbRow.rows[0].card_last4 !== "0003") throw new Error("card_last4 incorreto");

    await pool.query("DELETE FROM payment_charges WHERE reference_id = $1", [ref]);
    await pool.end();
  })().catch((e) => { console.error(e); process.exit(1); });
  '
  ```
- **Efeito observável esperado:**
  - Exit code `0`.
  - `elapsedMs < 1000` (tipicamente `< 100ms`), mesmo para o cartão lento `0003`.
  - `status: "pending"`, `hasPlannedDecisionProp: false`, `dbLast4: "0003"`.

---

### `F4-V03` — Cartões rápidos no modo padrão (`0001`, `0002` e outro final `9999`) resolvem entre 2 e 5 segundos

- **Objetivo:** cronometrar em tempo real no modo padrão (sem overrides e sem chaves externas) que:
  - `4000000000000001` (`0001`) resolve para `approved` entre `2.0s` e `5.0s`;
  - `4000000000000002` (`0002`) resolve para `declined` entre `2.0s` e `5.0s`;
  - `4000000000009999` (outro final) resolve para `declined` entre `2.0s` e `5.0s`.
- **Comando concreto:**
  ```bash
  docker compose exec -T app node -e '
  const { createSimulatedPaymentGateway } = require("./dist/services/gateway");
  const { pool } = require("./dist/db/pool");

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  (async () => {
    const gw = createSimulatedPaymentGateway(pool);
    const cases = [
      { card: "4000000000000001", expected: "approved" },
      { card: "4000000000000002", expected: "declined" },
      { card: "4000000000009999", expected: "declined" }
    ];
    const results = [];

    for (const c of cases) {
      const ref = `eval_v03_${c.card.slice(-4)}_${Date.now()}`;
      const t0 = Date.now();
      await gw.submitCharge({ referenceId: ref, cardNumber: c.card });

      // Conferir que antes de 1.5s ainda está pending
      await sleep(1500);
      const early = await pool.query("SELECT status FROM payment_charges WHERE reference_id = $1", [ref]);
      if (early.rows[0].status !== "pending") {
        throw new Error(`Cartão ${c.card} resolveu cedo demais (${Date.now() - t0}ms): ${early.rows[0].status}`);
      }

      // Aguardar o worker em background do servidor resolver (sem chamar resolveDueCharges manualmente)
      let finalStatus = "pending";
      let resolvedAfterMs = 0;
      while (Date.now() - t0 <= 6000) {
        const row = await pool.query("SELECT status FROM payment_charges WHERE reference_id = $1", [ref]);
        if (row.rows[0].status !== "pending") {
          finalStatus = row.rows[0].status;
          resolvedAfterMs = Date.now() - t0;
          break;
        }
        await sleep(150);
      }

      results.push({ last4: c.card.slice(-4), expected: c.expected, actual: finalStatus, resolvedAfterMs });
      await pool.query("DELETE FROM payment_charges WHERE reference_id = $1", [ref]);

      if (finalStatus !== c.expected) {
        throw new Error(`Decisão incorreta para ${c.card}: esperado ${c.expected}, obtido ${finalStatus}`);
      }
      if (resolvedAfterMs < 2000 || resolvedAfterMs > 5000) {
        throw new Error(`Tempo fora da janela 2-5s para ${c.card}: ${resolvedAfterMs}ms`);
      }
    }

    console.log(JSON.stringify(results, null, 2));
    await pool.end();
  })().catch((e) => { console.error(e); process.exit(1); });
  '
  ```
- **Efeito observável esperado:**
  - Exit code `0`.
  - Todos os 3 cartões ainda estão `pending` em `t = 1,5s`.
  - O worker em background resolve todos os 3 entre `2000 ms` e `5000 ms`:
    - `0001` → `approved`;
    - `0002` → `declined`;
    - `9999` → `declined`.

---

### `F4-V04` — Cartões lentos no modo padrão (`0003` e `0004`) permanecem pendentes antes de 30s e resolvem entre 30 e 40 segundos

- **Objetivo:** cronometrar em paralelo no modo padrão (execução total ~40s) que:
  - `4000000000000003` (`0003`) permanece `pending` até pelo menos `29s` e resolve para `approved` entre `30.0s` e `40.0s`;
  - `4000000000000004` (`0004`) permanece `pending` até pelo menos `29s` e resolve para `declined` entre `30.0s` e `40.0s`.
- **Comando concreto:**
  ```bash
  docker compose exec -T app node -e '
  const { createSimulatedPaymentGateway } = require("./dist/services/gateway");
  const { pool } = require("./dist/db/pool");

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  (async () => {
    const gw = createSimulatedPaymentGateway(pool);
    const ts = Date.now();
    const ref3 = `eval_v04_0003_${ts}`;
    const ref4 = `eval_v04_0004_${ts}`;

    const t0 = Date.now();
    await Promise.all([
      gw.submitCharge({ referenceId: ref3, cardNumber: "4000000000000003" }),
      gw.submitCharge({ referenceId: ref4, cardNumber: "4000000000000004" })
    ]);

    // Conferir em t = 28s que ambos ainda estão pending
    await sleep(28000);
    const mid = await pool.query(
      "SELECT reference_id, status FROM payment_charges WHERE reference_id IN ($1, $2)",
      [ref3, ref4]
    );
    for (const row of mid.rows) {
      if (row.status !== "pending") {
        throw new Error(`Cartão lento ${row.reference_id} resolveu antes de 30s (${Date.now() - t0}ms): ${row.status}`);
      }
    }

    const observed = { [ref3]: null, [ref4]: null };
    while (Date.now() - t0 <= 42000 && (!observed[ref3] || !observed[ref4])) {
      const rows = await pool.query(
        "SELECT reference_id, status FROM payment_charges WHERE reference_id IN ($1, $2)",
        [ref3, ref4]
      );
      for (const row of rows.rows) {
        if (row.status !== "pending" && !observed[row.reference_id]) {
          observed[row.reference_id] = { status: row.status, elapsedMs: Date.now() - t0 };
        }
      }
      await sleep(250);
    }

    await pool.query("DELETE FROM payment_charges WHERE reference_id IN ($1, $2)", [ref3, ref4]);
    console.log(JSON.stringify(observed, null, 2));

    const r3 = observed[ref3];
    const r4 = observed[ref4];
    if (!r3 || r3.status !== "approved" || r3.elapsedMs < 30000 || r3.elapsedMs > 40000) {
      throw new Error(`Falha no cartão 0003: ${JSON.stringify(r3)}`);
    }
    if (!r4 || r4.status !== "declined" || r4.elapsedMs < 30000 || r4.elapsedMs > 40000) {
      throw new Error(`Falha no cartão 0004: ${JSON.stringify(r4)}`);
    }

    await pool.end();
  })().catch((e) => { console.error(e); process.exit(1); });
  '
  ```
- **Efeito observável esperado:**
  - Exit code `0`.
  - Em `t = 28s`, ambos os registros estão `pending`.
  - `0003` resolve para `approved` com `elapsedMs` entre `30000` e `40000`.
  - `0004` resolve para `declined` com `elapsedMs` entre `30000` e `40000`.

---

### `F4-V05` — Sobrevivência a restart do container `app` sem perda de decisões pendentes

- **Objetivo:** comprovar que o agendamento é persistido no PostgreSQL e que reiniciar o container `app` enquanto uma cobrança está `pending` **não** perde sua decisão.
- **Comando concreto:**
  ```bash
  REF="eval_v05_$(date +%s)"

  # 1. Submete cobrança lenta (0003, 30-40s)
  docker compose exec -T app node -e '
  const { createSimulatedPaymentGateway } = require("./dist/services/gateway");
  const { pool } = require("./dist/db/pool");
  (async () => {
    const gw = createSimulatedPaymentGateway(pool);
    const sub = await gw.submitCharge({ referenceId: process.argv[1], cardNumber: "4000000000000003" });
    console.log(JSON.stringify(sub));
    await pool.end();
  })().catch((e) => { console.error(e); process.exit(1); });
  ' "$REF"

  # 2. Reinicia o container app enquanto a cobrança ainda está pending
  docker compose restart app

  # 3. Aguarda app ficar saudável novamente
  for i in $(seq 1 30); do
    curl -fsS http://localhost:3000/health >/dev/null 2>&1 && break
    sleep 1
  done

  # 4. Aguarda até 42s e confirma que o worker do novo processo resolveu a cobrança para approved
  for i in $(seq 1 42); do
    STATUS=$(docker compose exec -T db psql -tA -U catraca -d catraca -c "SELECT status FROM payment_charges WHERE reference_id = '${REF}';")
    if [ "$STATUS" != "pending" ]; then
      echo "Resolvido após restart em ~${i}s: status=${STATUS}"
      break
    fi
    sleep 1
  done

  # 5. Validação final e limpeza
  FINAL_STATUS=$(docker compose exec -T db psql -tA -U catraca -d catraca -c "SELECT status FROM payment_charges WHERE reference_id = '${REF}';")
  docker compose exec -T db psql -U catraca -d catraca -c "DELETE FROM payment_charges WHERE reference_id = '${REF}';" >/dev/null
  test "$FINAL_STATUS" = "approved" && echo "OK: sobreviveu ao restart ($FINAL_STATUS)"
  ```
- **Efeito observável esperado:**
  - `docker compose restart app` conclui com sucesso e `GET /health` volta a responder `{"ok":true}`.
  - Mesmo após o restart da aplicação, o novo processo resolve a cobrança pendente no PostgreSQL para `approved`.
  - Saída final contém `OK: sobreviveu ao restart (approved)` e exit code `0`.

---

### `F4-V06` — Operação 100% local (sem chaves externas e sem dependência de chamadas de rede externas)

- **Objetivo:** comprovar que o modo padrão não depende de chaves externas nem realiza chamadas HTTP/rede externas na implementação da `F4`.
- **Comando concreto:**
  ```bash
  # 1. Conferir ausência de chamadas de rede externas nos arquivos do gateway
  grep -rnE "fetch\(|axios|http\.request|https\.request|net\.connect" src/services/gateway/ || echo "OK: nenhuma chamada externa de rede encontrada"

  # 2. Conferir que o produto sobe sem nenhuma chave de pagamento configurada no ambiente
  docker compose exec -T app node -e '
  const { config } = require("./dist/config");
  console.log(JSON.stringify({ gatewayMode: config.gatewayMode }));
  if (config.gatewayMode !== "simulated") process.exit(1);
  '
  ```
- **Efeito observável esperado:**
  - Nenhuma chamada externa de rede em `src/services/gateway/`.
  - `gatewayMode` igual a `"simulated"` sem nenhuma variável/chave de pagamento configurada.

---

### `F4-V07` — Suíte de gates do projeto e testes automatizados da F4 passam sem erros

- **Objetivo:** comprovar qualidade de código (TypeScript `strict`, ESLint) e execução verde dos testes unitários e de integração da `F4` (incluindo determinismo das regras, concorrência de resolução com `FOR UPDATE SKIP LOCKED` e entrega resiliente de callbacks para `F3`).
- **Comando concreto:**
  ```bash
  ./scripts/gates.sh
  ```
- **Efeito observável esperado:**
  - Exit code `0`.
  - Etapas `1/3 Typecheck`, `2/3 Lint` e `3/3 Testes` (`vitest run`) passam integralmente, incluindo `tests/gateway.unit.test.ts` e `tests/gateway.integration.test.ts`.

---

## 3. Mapeamento Critérios do PRD → Itens Verificáveis

Todos os critérios exatos da feature `F4` definidos em [prd/PRD.md](file:///home/hermes/catraca/prd/PRD.md) estão mapeados abaixo:

| Critério do PRD | Regra(s) | Descrição resumida (PRD) | Itens verificáveis no contrato |
|---|---|---|---|
| **`F4-CA01`** | `R06` | Números de cartão com menos ou mais de 16 dígitos, vazios ou contendo caracteres não numéricos são rejeitados na validação antes de iniciar qualquer cobrança. | `F4-V01`, `F4-V07` |
| **`F4-CA02`** | `R06`, `R08` | No modo padrão (sem chaves externas), cobrança com cartão válido retorna imediatamente sem aguardar o gateway e resolve assincronamente: `0001` → `approved` (2–5s), `0002` → `declined` (2–5s), outro final válido → `declined` (2–5s). | `F4-V02`, `F4-V03`, `F4-V06`, `F4-V07` |
| **`F4-CA03`** | `R06`, `R08` | No modo padrão, cartões lentos respeitam os atrasos especificados: `0003` → `approved` (30–40s) e `0004` → `declined` (30–40s), permanecendo sem decisão antes de decorridos os 30 segundos. | `F4-V02`, `F4-V04`, `F4-V07` |
| **`F4-CA04`** | `R06`, `R08` | O agendamento/estado de resolução assíncrona do gateway funciona de forma determinística e resiliente (não perde decisões pendentes nem depende de chamadas externas de rede). | `F4-V05`, `F4-V06`, `F4-V07` |

> **Rastreabilidade cross-feature (`D2: F4 → F3`):** conforme seção 6.1 do [prd/PRD.md](file:///home/hermes/catraca/prd/PRD.md), o critério cross-feature **`CF-03`** (`D2: F4 → F3`) tem como contrato responsável a **`F3`**, pois depende do fluxo de compras e da tela "Meus ingressos" ainda não existentes na Wave 0. Os itens `F4-V01` a `F4-V07` validam integralmente a ponta provedora da aresta `D2`.

---

## 4. Diretrizes para o Relatório de Avaliação

- O avaliador deve ser um **agente independente** em contexto separado do implementador (quem implementou a `F4` nunca a avalia).
- Cada rodada de avaliação gera um **novo arquivo imutável** em `features/f4-gateway/relatorios/` (ex.: `features/f4-gateway/relatorios/avaliacao-01.md`), commitado uma única vez (`git log -- <arquivo>` com exatamente 1 commit).
- O relatório deve registrar obrigatoriamente:
  - data da avaliação;
  - hash do commit avaliado;
  - ferramenta e modelo utilizados pelo avaliador;
  - veredito (`APROVADO` ou `REPROVADO`) para **cada item `F4-V01` a `F4-V07`** e para cada critério `F4-CA01` a `F4-CA04`, acompanhado de evidência concreta (saída dos comandos executados e tempos medidos).
- A feature só é considerada concluída quando o relatório mais recente aprovar **100% dos itens** (`F4-V01` a `F4-V07`).

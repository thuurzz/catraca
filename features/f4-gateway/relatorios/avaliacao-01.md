# Relatório de Avaliação — F4: Gateway de Pagamento

- **Data:** 2026-12-17T12:05:32-03:00
- **Commit avaliado:** 24579a75d73bdb568c614db9b4a061b3b30204a5
- **Ferramenta:** Claude Code CLI 2.1.319
- **Modelo:** deepseek-v4-pro (via LiteLLM bridge / Ollama Cloud)
- **Implementador (contexto separado):** Antigravity CLI (gemini-4-neon-high)

---

## Nota de método (ambiente local)

A porta `3000` está ocupada nesta máquina, então o ambiente foi levantado em `PORT=3004` (todos os `curl`/`node` abaixo usam `localhost:3004`). A `main` atual já contém a F2 (Contas) integrada, portanto a autenticação usada foi por sessão (`POST /login`) — sem uso do cabeçalho legado `X-Organizer-Id`.

Quanto aos atrasos do gateway: os itens `F4-V03`, `F4-V04` e `F4-V05` exigem explicitamente o **modo padrão sem overrides** (seção 1 do contrato: *"Nenhuma variável de override de gateway ... definida"*). Por isso o ambiente foi subido **sem** `GATEWAY_*_MS`, de modo que as janelas de tempo (2–5 s e 30–40 s) pudessem ser verificadas fielmente contra o critério de aprovação. Os valores padrão ativos no container foram confirmados: `GATEWAY_FAST_MIN_MS=2100`, `GATEWAY_FAST_MAX_MS=4000`, `GATEWAY_SLOW_MIN_MS=31000`, `GATEWAY_SLOW_MAX_MS=38000`, `GATEWAY_MODE=simulated`.

---

## Pré-requisitos de ambiente (seção 1 do contrato)

- `GET /health` → `{"ok":true}` ✅
- `GATEWAY_MODE` no container `app` → `simulated` ✅
- Tabela `payment_charges` presente com colunas `id`, `reference_id`, `card_last4`, `planned_decision`, `status`, `decide_at`, `resolved_at`, `callback_delivered_at`, `created_at` ✅

Evidência:

```
$ curl -fsS http://localhost:3004/health
{"ok":true}

$ docker compose exec -T app printenv GATEWAY_MODE
simulated

$ docker compose exec -T app printenv GATEWAY_FAST_MIN_MS GATEWAY_FAST_MAX_MS GATEWAY_SLOW_MIN_MS GATEWAY_SLOW_MAX_MS
2100
4000
31000
38000

$ docker compose exec -T db psql -U catraca -d catraca -c "\d payment_charges"
                          Table "public.payment_charges"
        Column         |           Type           | Collation | Nullable | Default
-----------------------+--------------------------+-----------+----------+---------
 id                    | text                     |           | not null |
 reference_id          | text                     |           | not null |
 card_last4            | character(4)             |           | not null |
 planned_decision      | text                     |           | not null |
 status                | text                     |           | not null |
 decide_at             | timestamp with time zone |           | not null |
 resolved_at           | timestamp with time zone |           |          |
 callback_delivered_at | timestamp with time zone |           |          |
 created_at            | timestamp with time zone |           | not null | now()
```

---

## F4-V01 — Validação estrita de cartão de 16 dígitos — **PASS**

**Evidência (comando `node` no container `app`):**

```json
{"tested":10,"before":0,"after":0}
```

Exit code `0`. As 10 entradas inválidas (`""`, `"123"`, 15 dígitos, 17 dígitos, hífens, espaços, letras, `null`, `undefined`, `number`) foram rejeitadas tanto por `validateCardNumber` (retornando `valid: false`) quanto por `submitCharge` (lançando `InvalidCardNumberError` com `code === "invalid_card_number"`), e **nenhum** registro foi gravado em `payment_charges` (`before: 0`, `after: 0`).

---

## F4-V02 — Submissão com cartão válido retorna imediatamente sem aguardar decisão — **PASS**

**Evidência:**

```json
{"elapsedMs":21,"status":"pending","hasPlannedDecisionProp":false,"cardLast4":"0003","dbStatus":"pending","dbLast4":"0003"}
```

Exit code `0`. `elapsedMs=21` (< 1000 ms), `status:"pending"`, `hasPlannedDecisionProp:false` (o `plannedDecision` não é exposto na resposta), `cardLast4:"0003"` e `dbLast4:"0003"` (apenas os 4 últimos dígitos persistem, nunca o número completo).

---

## F4-V03 — Cartões rápidos no modo padrão resolvem entre 2 e 5 segundos — **PASS**

**Evidência:**

```json
[
  { "last4": "0001", "expected": "approved", "actual": "approved", "resolvedAfterMs": 3650 },
  { "last4": "0002", "expected": "declined", "actual": "declined", "resolvedAfterMs": 3471 },
  { "last4": "9999", "expected": "declined", "actual": "declined", "resolvedAfterMs": 2565 }
]
```

Exit code `0`. Os três cartões permaneceram `pending` em `t = 1,5 s` e resolveram pelo worker em background dentro da janela 2–5 s, com decisões corretas (`0001`→`approved`, `0002`→`declined`, `9999`→`declined`).

---

## F4-V04 — Cartões lentos no modo padrão permanecem pendentes antes de 30 s e resolvem entre 30 e 40 s — **PASS**

**Evidência:**

```json
{
  "eval_v04_0003_1797519829422": { "status": "approved", "elapsedMs": 37128 },
  "eval_v04_0004_1797519829422": { "status": "declined", "elapsedMs": 33611 }
}
```

Exit code `0`. Em `t = 28 s` ambos os registros ainda estavam `pending`; resolveram entre 30–40 s: `0003`→`approved` (37128 ms) e `0004`→`declined` (33611 ms).

---

## F4-V05 — Sobrevivência a restart do container `app` sem perda de decisões pendentes — **PASS**

**Evidência:**

```
REF=eval_v05_1797519872
{"chargeId":"chg_c9e0a5d4e7e54a0f","referenceId":"eval_v05_1797519872","cardLast4":"0003","status":"pending","decideAt":"2026-12-17T15:05:03.258Z","createdAt":"2026-12-17T15:04:32.165Z"}
=== restarting app ===
 Container catraca-av-f4-app-1 Restarting
 Container catraca-av-f4-app-1 Started
health after restart:
{"ok":true}
Resolvido após restart em ~27s: status=approved
OK: sobreviveu ao restart (approved)
```

Exit code `0`. O `docker compose restart app` concluiu com sucesso, `GET /health` voltou a responder `{"ok":true}`, e o novo processo resolveu a cobrança pendente persistida no PostgreSQL para `approved`. Saída final `OK: sobreviveu ao restart (approved)`.

---

## F4-V06 — Operação 100% local (sem chaves externas e sem chamadas de rede externas) — **PASS**

**Evidência:**

```
$ grep -rnE "fetch\(|axios|http\.request|https\.request|net\.connect" src/services/gateway/
OK: nenhuma chamada externa de rede encontrada

$ docker compose exec -T app node -e '...'
{"gatewayMode":"simulated"}
```

Nenhuma chamada de rede externa em `src/services/gateway/`, e `gatewayMode === "simulated"` sem nenhuma chave de pagamento configurada no ambiente.

---

## F4-V07 — Suíte de gates e testes automatizados da F4 passam sem erros — **PASS**

**Evidência (`./scripts/gates.sh`):**

```
[gates] 1/3 Typecheck...  (tsc --noEmit)  ✔
[gates] 2/3 Lint...       (eslint src tests)  ✔
[gates] 3/3 Testes...     (vitest run)  ✔

 Test Files  14 passed (14)
      Tests  103 passed (103)
```

Exit code `0`. Typecheck, lint e `vitest run` passam integralmente, incluindo `tests/gateway.unit.test.ts` (9 testes) e `tests/gateway.integration.test.ts` (9 testes), que cobrem determinismo das regras, concorrência de resolução com `FOR UPDATE SKIP LOCKED` e entrega resiliente de callbacks para a F3.

---

## Mapeamento Critérios do PRD → Veredito

| Critério | Veredito | Itens |
|---|---|---|
| **F4-CA01** | APROVADO | `F4-V01`, `F4-V07` |
| **F4-CA02** | APROVADO | `F4-V02`, `F4-V03`, `F4-V06`, `F4-V07` |
| **F4-CA03** | APROVADO | `F4-V02`, `F4-V04`, `F4-V07` |
| **F4-CA04** | APROVADO | `F4-V05`, `F4-V06`, `F4-V07` |

---

## Conclusão

**APROVADO.** Todos os itens verificáveis (`F4-V01` a `F4-V07`) obtiveram `PASS` com evidência concreta (saídas HTTP/JSON/SQL e tempos medidos). A feature F4 — Gateway de Pagamento simulado — atende integralmente ao contrato em modo padrão, incluindo validação estrita de cartão, resolução assíncrona determinística com janelas de tempo corretas, persistência resiliente a restart e ausência de dependências externas.

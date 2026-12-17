# Catraca — MVP de venda de ingressos

Produto construído **do zero por agentes** sob metodologia **SDD (Spec-Driven Development)**, como entrega do módulo *Desenvolvimento em modo agente*. O repositório contém o produto, o PRD, a spec/plano/contrato de cada feature, os relatórios de avaliação independente, o arquivo de estado e o harness (subir/derrubar/gates).

## Como rodar

**Pré-requisitos:** Docker, Git e Node.js LTS (a stack roda em container; só o Node é usado fora dele para os gates).

A partir da raiz do repositório:

```bash
# Subir o ambiente (PostgreSQL 16 + aplicação, com a seed carregada)
./scripts/up.sh

# Rodar os gates (typecheck + lint + testes)
./scripts/gates.sh

# Derrubar o ambiente (containers + volumes)
./scripts/down.sh
```

O `up.sh` é idempotente: aplica `db/schema.sql`, as migrações em `db/migrations/*.sql` e a seed, e confirma `GET /health` antes de terminar. Um clone limpo sobe sem nenhum outro passo.

## Endereços

| O quê | Endereço |
|---|---|
| Produto (web) — `$WEB` | `http://localhost:3000` |
| API de parceiros — `$API` | `http://localhost:3000` (mesmo processo; rotas sob `/api/partner/*`) |
| Healthcheck | `GET http://localhost:3000/health` → `{"ok":true}` |

> A porta pode ser trocada com `PORT=3001 ./scripts/up.sh`. Os atrasos do gateway simulado são configuráveis via `GATEWAY_FAST_MIN_MS`, `GATEWAY_FAST_MAX_MS`, `GATEWAY_SLOW_MIN_MS` e `GATEWAY_SLOW_MAX_MS` (úteis para acelerar testes locais; os padrões seguem a tabela do enunciado).

## Credenciais (seed)

| Papel | E-mail | Senha |
|---|---|---|
| Organizador A | `orga@catraca.test` | `senha-orga` |
| Organizador B | `orgb@catraca.test` | `senha-orgb` |
| Participante | `part@catraca.test` | `senha-part` |

**Chave de parceiro (API):** `partner-key-catraca-123`

## Mapa dos artefatos

- **PRD:** `prd/PRD.md` — 8 features (F1–F8), grafo de dependências (D1–D9), 3 waves, critérios de aceite (CA) e cross-feature (CF), rastreabilidade R01–R13.
- **Features** (cada pasta tem `spec.md`, `plano.md`, `contrato.md` e `relatorios/avaliacao-NN.md`):

  | Feature | Pasta | Wave |
  |---|---|---|
  | F1 — Eventos | `features/f1-eventos/` | 0 |
  | F2 — Contas e Acesso | `features/f2-contas/` | 0 |
  | F3 — Compras e Vagas | `features/f3-compras/` | 1 |
  | F4 — Gateway de Pagamento | `features/f4-gateway/` | 0 |
  | F5 — Check-in | `features/f5-check-in/` | 2 (paralela) |
  | F6 — Cancelamento | `features/f6-cancelamento/` | 2 (paralela) |
  | F7 — Painel | `features/f7-painel/` | 2 (paralela) |
  | F8 — API de Parceiros | `features/f8-api-parceiros/` | 2 (paralela) |

- **Arquivo de estado:** `estado.json` — status e caminho do relatório de avaliação mais recente por feature.
- **Guia dos agentes:** `AGENTS.md` — comandos do harness, convenções e pontos de integração.
- **Estratégia:** `docs/estrategia.md` — decisões, orquestração de agentes e regras de commit.

**PRs da wave paralela (Wave 2 — F5, F6, F7, F8):**

- [PR #1 — F5 Check-in](https://github.com/thuurzz/catraca/pull/1)
- [PR #2 — F6 Cancelamento](https://github.com/thuurzz/catraca/pull/2)
- [PR #3 — F7 Painel](https://github.com/thuurzz/catraca/pull/3)
- [PR #4 — F8 API de Parceiros](https://github.com/thuurzz/catraca/pull/4)

## Decisões

- **Stack:** Node.js + TypeScript + Fastify, PostgreSQL 16 em Docker, driver `pg`, testes com Vitest, SSR simples sem framework de frontend. Escolhida porque é o runtime nativo da máquina do avaliador (só Linux/macOS + Docker + Node LTS) e porque o row-lock/`UPDATE` atômico do Postgres é a prova forte da regra de concorrência.
- **R07 (não vender além da lotação sob concorrência):** a reserva de vaga é feita por um único `UPDATE ... SET occupied_seats = occupied_seats + 1 WHERE status = 'published' AND cancelled = false AND occupied_seats < capacity RETURNING id`, com `rowcount = 0` convertido em `409 sold_out` — sem leitura prévia, eliminando o TOCTOU (a primeira tentativa vendeu 112 ingressos em 100 lugares).
- **Gateway assíncrono:** a compra nasce `pending` com um instante de decisão (`decide_at`) calculado conforme o final do cartão; um resolvedor preguiçoso + worker em background decidem a cobrança e o estado persiste no banco (sobrevive a restart). Uma resposta tardia do gateway não sobrescreve o estado: a transição é condicionada (`WHERE status = 'pending'`).
- **Preço como snapshot:** `price_cents` fica imutável no ingresso (`tickets.price_cents`), então estorno (`refunded`) nunca entra na receita do painel (R12).
- **Avaliação isolada do implementador:** quem implementou não avalia. Cada feature foi implementada por um agente (Antigravity CLI) e avaliada por **outro agente, de contexto vazio** (Claude Code CLI), contra o `contrato.md` da feature; cada relatório é commitado uma vez e nunca editado.

## Fluxo do avaliador

O fluxo público de 18 passos (clone limpo → subir → criar/publicar → comprar com cartões lentos → cancelar → rajada concorrente → gates → derrubar) está descrito em `docs/enunciado.md` e foi exercitado na íntegra contra a `main`.

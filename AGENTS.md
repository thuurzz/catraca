# AGENTS.md — Guia Operacional do Projeto Catraca

Este arquivo é a porta de entrada obrigatória para qualquer agente que atue neste repositório. Leia-o antes de planejar, implementar ou avaliar qualquer entrega.

---

## 1. Comandos do Harness

Todos os comandos devem ser executados a partir da raiz do repositório (mas os scripts também funcionam se invocados de outros diretórios):

| Ação | Comando exato | O que faz |
|---|---|---|
| **Subir ambiente** | `./scripts/up.sh` | Sobe PostgreSQL 16 + aplicação Fastify via `docker compose up -d --build`, aguarda o banco ficar saudável, aplica `db/schema.sql`, eventuais `db/migrations/*.sql` e `db/seed.sql` (idempotente), e verifica `GET /health`. |
| **Derrubar ambiente** | `./scripts/down.sh` | Executa `docker compose down -v --remove-orphans`, encerrando todos os containers e volumes do projeto. |
| **Rodar gates** | `./scripts/gates.sh` | Instala dependências se necessário e executa em ordem: `npm run typecheck` → `npm run lint` → `npm test` (`vitest run`). Falha com exit code `!= 0` se qualquer etapa falhar. |

### Endereços locais padrão

- **Aplicação Web e API:** `http://localhost:3000`
- **Healthcheck:** `GET http://localhost:3000/health` → `{"ok":true}`
- **API de Parceiros:** `http://localhost:3000/api/partner/...`

---

## 2. Stack e Restrições Técnicas

- **Runtime / Linguagem:** Node.js 22 + TypeScript (`strict`, CommonJS, ES2022).
- **HTTP:** Fastify (`src/app.ts`, `src/server.ts`).
- **Banco de Dados:** PostgreSQL 16 em container Docker, acessado via `pg` (`src/db/pool.ts`).
- **Testes:** Vitest (`npm test` → `vitest run`).
- **Interface Web:** Server-Side Rendering simples (template strings ou motor leve em `src/views/`). **Não** adicione framework de frontend (React, Vue, etc.).
- **Gateway de pagamento:** o modo padrão é sempre **simulado** (`GATEWAY_MODE=simulated`), sem chaves nem serviços externos.

---

## 3. Credenciais Fixas da Seed (`db/seed.sql`)

A seed é **idempotente** (`ON CONFLICT DO NOTHING`) e cria automaticamente:

| Papel | Nome | E-mail / Chave | Senha | ID |
|---|---|---|---|---|
| Organizador A | Organizador A | `orga@catraca.test` | `senha-orga` | `acc_orga` |
| Organizador B | Organizador B | `orgb@catraca.test` | `senha-orgb` | `acc_orgb` |
| Participante | Participante Seed | `part@catraca.test` | `senha-part` | `acc_part` |
| Parceiro (`X-Api-Key`) | Parceiro Padrão | `partner-key-catraca-123` | *(header `X-Api-Key`)* | `pkey_default` |

> **Nota sobre senhas neste MVP de estudo:** para manter a seed SQL simples e determinística entre agentes, a coluna `accounts.password_hash` armazena a senha em **texto claro**. A feature `F2` deve manter compatibilidade direta com essas contas da seed.

---

## 4. Regras do Projeto (SDD e Governança)

1. **Spec-Driven Development (spec antes do código):**
   - Nenhuma feature é implementada sem antes ter `spec.md`, `plano.md` e `contrato.md` aprovados e commitados em `features/fN-<nome>/`.
   - Toda regra de negócio (`R01`–`R13`) e todo critério cross-feature (`CF-01`–`CF-15`) definidos em `prd/PRD.md` devem estar mapeados nos contratos correspondentes.
   - **Regra de ouro do handoff:** nenhuma feature da Wave *N+1* pode redefinir unilateralmente um contrato provido pela Wave *N*. Qualquer mudança exige atualização explícita da spec/contrato e revalidação de regressão.

2. **Separação estrita: quem implementa não avalia:**
   - Um agente que escreveu código ou spec de uma feature **nunca** pode avaliá-la.
   - Cada feature é avaliada contra o seu `contrato.md` por um agente independente em contexto separado (no fluxo do projeto: Antigravity implementa, Claude Code avalia).

3. **Relatório de avaliação imutável (commit único):**
   - Cada avaliação gera um **novo arquivo** em `features/fN-<nome>/relatorios/` com data, commit avaliado, ferramenta, modelo e veredito por item com evidência (saída de comando, resposta HTTP, etc.).
   - Um relatório commitado **jamais pode ser editado ou sobrescrito** (`git log -- <relatorio>` deve mostrar exatamente **1 commit**).
   - Se algum item for reprovado, corrige-se o código e executa-se uma nova avaliação gerando um **novo arquivo** de relatório até que o relatório mais recente aprove todos os itens.

4. **Commits fase a fase com mensagens claras:**
   - Respeite a ordem de commits: `PRD` → `spec / plano / contrato` → `implementação` → `relatório de avaliação` → `atualização de estado.json`.
   - Use mensagens claras e descritivas indicando a fase e a feature (ex.: `spec(f1): spec, plano e contrato de eventos`, `feat(f1): CRUD de eventos e vitrine`, `eval(f1): relatório de avaliação #1`).

5. **Waves e paralelismo real na Wave 2:**
   - Ordem das waves conforme `prd/PRD.md`:
     - **Wave 0:** `F1`, `F2`, `F4`
     - **Wave 1:** `F3` (após integração da Wave 0 na `main`)
     - **Wave 2 (paralela):** `F5`, `F6`, `F7`, `F8` — cada uma em sua branch/worktree simultaneamente, com commits intercalados no tempo, integradas à `main` por PRs próprios.

6. **Gates obrigatórios antes de concluir qualquer entrega:**
   - `./scripts/gates.sh` deve passar sem erros antes de abrir/mergear qualquer PR ou entregar uma feature para avaliação.

---

## 5. Mapa dos Artefatos

```text
catraca/
├── AGENTS.md                 # Este arquivo (porta de entrada dos agentes)
├── README.md                 # Guia de execução, credenciais, mapa e decisões (entrega final)
├── estado.json               # Memória do projeto: status de cada feature e relatório mais recente
├── docker-compose.yml        # Orquestração dos serviços db (postgres:16) e app (Fastify)
├── Dockerfile                # Build multi-stage Node 22 Alpine
├── package.json              # Scripts (dev, build, start, test, typecheck, lint) e dependências
├── tsconfig.json             # Configuração TypeScript (typecheck em src/ e tests/)
├── tsconfig.build.json       # Configuração de build (compila src/ para dist/)
├── eslint.config.mjs         # Configuração ESLint para TypeScript
├── .env.example              # Variáveis de ambiente de exemplo (nunca commitar .env real)
├── prd/
│   └── PRD.md                # PRD completo: F1–F8, grafo D1–D9, waves, R01–R13, CF-01–CF-15
├── docs/
│   ├── enunciado.md          # Brief e critérios de aceite do desafio
│   └── estrategia.md         # Estratégia técnica e orquestração de agentes
├── features/                 # Especificações, planos, contratos e relatórios por feature
│   ├── f1-eventos/           #   {spec.md, plano.md, contrato.md, relatorios/*.md}
│   ├── f2-contas/
│   ├── f3-compras/
│   ├── f4-gateway/
│   ├── f5-check-in/
│   ├── f6-cancelamento/
│   ├── f7-painel/
│   └── f8-api-parceiros/
├── db/
│   ├── schema.sql            # Schema inicial idempotente (accounts, partner_keys)
│   ├── seed.sql              # Seed idempotente (2 organizadores, 1 participante, 1 partner key)
│   └── migrations/           # (Opcional) Migrações SQL idempotentes adicionadas pelas features
├── scripts/
│   ├── up.sh                 # Sobe ambiente completo + schema + seed
│   ├── down.sh               # Derruba containers e volumes
│   └── gates.sh              # Executa typecheck + lint + test
├── src/
│   ├── server.ts             # Entrypoint HTTP + conexão PostgreSQL + shutdown gracioso
│   ├── app.ts                # Factory buildApp() do Fastify
│   ├── config.ts             # Leitura de variáveis de ambiente com defaults seguros
│   ├── db/pool.ts            # Pool de conexões pg e helpers de query
│   ├── routes/               # Rotas HTTP (health.ts + rotas das features)
│   ├── services/             # Regras de negócio e serviços transacionais
│   ├── middleware/           # Guardas de sessão, autorização (R13) e X-Api-Key
│   └── views/                # Templates SSR simples das páginas HTML
└── tests/
    └── health.test.ts        # Teste smoke inicial + suítes das features (Vitest)
```

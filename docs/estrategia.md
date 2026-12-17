# Catraca — Estratégia de implementação

> Módulo: Desenvolvimento em modo agente (MBA IA).
> Status: planejamento — execução ainda não iniciada.
> Data do plano: 2026-12-17.

---

## 1. O desafio em uma frase

Construir, do zero e em modo agente, o MVP do **Catraca** (venda de ingressos para eventos pequenos), seguindo o SDD do curso: PRD conectando features, spec/plano/contrato por feature, avaliação independente por agente separado, uma wave em paralelo via PRs, harness mínimo e README. **O avaliador roda um fluxo público de 18 passos; se qualquer passo de 1 a 17 falhar, a entrega está incompleta.**

A tensão central do enunciado: *features que funcionam sozinhas e quebram quando se encontram, e agentes que dão o próprio trabalho como pronto.*

---

## 2. Decisões fechadas

| Decisão | Escolha |
|---|---|
| Stack | Node.js + TypeScript + PostgreSQL (via Docker) |
| Agentes de código | **Claude Code + Gemini CLI** (combinados) |
| Nº de features | **8** |
| Forma de entrega | Repo público no GitHub, branch `main` |

Pendências a confirmar na execução:
- Autenticação do Gemini CLI (exportar `GEMINI_API_KEY` na hora de rodar — Arthur já tem a chave).

---

## 3. Divisão em features

Cada regra R01–R13 cai em pelo menos uma feature.

| ID | Feature | Provê | Consome | Regras |
|---|---|---|---|---|
| F1 | Eventos | entidade evento, estados (rascunho/publicado/cancelado), edição, página de gestão | — | R01, R02, R03, R04 |
| F2 | Contas e Acesso | identidade (visitante/participante/organizador), cadastro de participante, isolamento | — | R13 |
| F3 | Compras e Vagas | compra de 1 ingresso, ocupação de vaga, sold out, código único, "Meus ingressos" | F1 (evento), F4 (gateway) | R05, R06, R07, R08, R09 |
| F4 | Gateway de Pagamento | decisão de pagamento assíncrona (final do cartão + atrasos) | — | suporte R06/R08 |
| F5 | Check-in | as 5 mensagens em ordem exata | F3 (ingresso) | R10 |
| F6 | Cancelamento | transição estorno/cancelado em 10s, irreversível, ignora resposta tardia | F1 (evento), F3 (ingresso) | R11 |
| F7 | Painel | os 6 números do painel | F1 (evento), F3 (ingressos) | R12 |
| F8 | API de Parceiros | contrato fixo, 3 rotas, `X-Api-Key` | F1 (evento), F3 (compra) | contrato fixo |

### Grafo de dependências

```mermaid
flowchart LR
    F1[F1 Eventos] --> F3[F3 Compras]
    F4[F4 Gateway] --> F3
    F3 --> F5[F5 Check-in]
    F1 --> F6[F6 Cancelamento]
    F3 --> F6
    F1 --> F7[F7 Painel]
    F3 --> F7
    F1 --> F8[F8 API Parceiros]
    F3 --> F8
    F2[F2 Contas] --- F3
```

### Waves

- **Wave 0** — F1, F2, F4 (folhas, 3 features)
- **Wave 1** — F3 (depende de F1 + F4)
- **Wave 2** — F5, F6, F7, F8 (4 features, **candidata à implementação paralela**)

Duas waves têm 2+ features em paralelo; a Wave 2 é onde provamos o paralelismo real (branches separadas em worktrees, PRs sobrepostos no tempo).

---

## 4. Decisões técnicas dos pontos críticos

### R07 — concorrência (garantir lotação)

Bug clássico a evitar: *ler vaga disponível → checar `> 0` → inserir* (race de TOCTOU).

Solução: **UPDATE atômico com guarda**, sem leitura prévia. O row-lock do Postgres serializa as requisições na linha do evento:

```sql
UPDATE events
   SET occupied = occupied + 1
 WHERE id = $1
   AND status = 'published'
   AND cancelled = false
   AND occupied < capacity
RETURNING id;
```

`rowcount = 0` → `sold_out` (409). Recusa do gateway libera a vaga com decremento simétrico.
Prova: passo 15 do avaliador (`seq 30 | xargs -P 30`) + teste nosso (`Promise.all` de 30), rodado várias vezes em eventos novos.

### Gateway assíncrono

Compra nasce `pending` e responde **sem esperar** o gateway. Cada ticket guarda `decideAt` (timestamp de resolução). Dois disparadores de transição `pending → confirmed/declined` quando `now >= decideAt`:
1. resolução preguiçosa (qualquer leitura de ticket/painel resolve antes);
2. interval em background.

Estado no DB → sobrevive a restart.

### R11 — resposta tardia do gateway ignorada

Cancelamento transiciona `pending→cancelled` e `confirmed→refunded`. O resolver só transiciona se o status ainda for o original:

```sql
UPDATE tickets SET status = 'confirmed'
 WHERE id = $1 AND status = 'pending';
```

`rowcount = 0` → resultado do gateway descartado (o ticket já mudou).

### R12 — receita correta (bug "estorno como receita")

Cada ticket armazena o **preço no momento da compra** (snapshot de `priceCents`). Receita = soma do preço dos ingressos `confirmed` apenas (não `refunded`). Mudança de preço no evento afeta só compras futuras (R03).

---

## 5. Estrutura do repo + harness

```
catraca/
  README.md            # como rodar + endereços + credenciais + mapa + decisões
  AGENTS.md            # porta de entrada dos agentes (comandos, regras, mapa)
  docker-compose.yml   # db (postgres) + app (Node/TS)
  package.json
  prd/PRD.md
  features/
    f1-eventos/{spec.md, plano.md, contrato.md, relatorios/*.md}
    f2-contas/...
    f3-compras/...
    f4-gateway/...
    f5-check-in/...
    f6-cancelamento/...
    f7-painel/...
    f8-api-parceiros/...
  src/                 # código: api, web (SSR), domínio
  db/{migrations, seed}
  scripts/{up.sh, down.sh, gates.sh}
  estado.json          # arquivo de estado do projeto
```

- **Produto**: app único Node/TS (Fastify ou Express) servindo API interna + API de parceiros + páginas renderizadas no servidor (vitrine, "Meus ingressos", gestão). Sem build de frontend separado — design não é avaliado.
- **Um comando sobe tudo**: `docker compose up -d --build` + seed automático (entrypoint ou `make up`). Postgres + app em container → avaliador só precisa de Docker.
- **Gates**: typecheck + lint + testes (incluindo teste de concorrência) num script único.
- **Seed**: 2 organizadores + 1 participante + chave de parceiro, idempotente, credenciais no README.

---

## 6. Orquestração dos agentes

- **Implementadores**: Claude Code e Gemini CLI, alternando por feature. Na Wave 2, os dois rodam **simultaneamente** em 4 worktrees (2 cada) → prova de paralelismo ("primeiro commit de cada PR anterior ao último commit dos outros").
- **Avaliadores**: cada feature avaliada por agente de **contexto separado** do implementador (quem implementa com Claude Code é avaliado pelo Gemini e vice-versa). Relatório commitado uma vez, nunca alterado, com data/commit/ferramenta/modelo/veredito por item + evidência.
- **Fluxo do avaliador**: ao final, rodar os 18 passos contra a `main` a partir de **clone limpo** — é quando as features se encontram que as falhas aparecem.

---

## 7. Riscos

1. **R07** — prova de concorrência é o calcanhar de aquiles. Mitigado por UPDATE atômico + teste dedicado + rajada repetida.
2. **Custo de artefatos** — 8 features = 32 artefatos + PRD + estado. É o preço da demonstração metodológica.
3. **Avaliação independente de verdade** — o maior risco de "falsificar" é o implementador avaliar a si mesmo. Agentes distintos, à risca.
4. **Gemini CLI** — instalado (v0.74.0, em `~/.local/bin/gemini`); falta só exportar `GEMINI_API_KEY` na hora de rodar.

---

## 8. Plano de execução (próxima sessão)

1. Exportar `GEMINI_API_KEY` antes de rodar o Gemini CLI (binário já instalado).
2. Escrever o PRD (`prd/PRD.md`) — features, provê/consome, grafo, waves, critérios de aceite (cada um citando sua regra), critérios cross-feature, fora de escopo.
3. Montar o esqueleto do repo + harness (docker-compose, scripts, seed, AGENTS.md).
4. Wave 0 (F1, F2, F4) — spec/plano/contrato, depois implementação.
5. Wave 1 (F3) — inclui o trabalho de R07.
6. Wave 2 (F5, F6, F7, F8) — **paralela**, 4 worktrees, PRs.
7. Avaliação independente de cada feature (agente separado) + arquivo de estado.
8. Rodar o fluxo do avaliador (18 passos) contra clone limpo da `main`.
9. Publicar no GitHub.

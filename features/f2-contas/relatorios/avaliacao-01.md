# Relatório de Avaliação — F2: Contas e Acesso

- **Data:** 2026-12-17T12:04:58-03:00
- **Commit avaliado:** 24579a75d73bdb568c614db9b4a061b3b30204a5
- **Ferramenta:** Claude Code CLI 2.1.319
- **Modelo:** deepseek-v4-pro (via LiteLLM bridge / Ollama Cloud)
- **Implementador (contexto separado):** Antigravity CLI (gemini-4-neon-high)

---

## Nota de ambiente local

A porta `3000` estava ocupada nesta máquina e outras avaliações paralelas ocuparam `3002`/`3004` durante a execução. O ambiente foi subido de forma limpa em **`PORT=3102`** (todas as referências a `localhost:3000` do contrato foram trocadas por `localhost:3102`). Os atrasos do gateway foram acelerados via env, conforme instrução de avaliação. A autenticação usou login de sessão (cookie `catraca_session`), conforme nota de pós-integração da Wave 0.

---

## CT-01 — Seed cria 2 organizadores e 1 participante e é idempotente

**Veredito: PASS**

Evidência (subida limpa via `./scripts/up.sh` com `PORT=3102`):

```
$ docker compose exec -T db psql -U catraca -d catraca -c \
  "SELECT id, email, role FROM accounts WHERE id IN ('acc_orga','acc_orgb','acc_part') ORDER BY id;"
    id    |       email       |    role
----------+-------------------+-------------
 acc_orga | orga@catraca.test | organizer
 acc_orgb | orgb@catraca.test | organizer
 acc_part | part@catraca.test | participant
(3 rows)
```

Reaplicação da seed (idempotente) e derrubada/subida completas:

```
$ docker compose exec -T db psql -v ON_ERROR_STOP=1 -U catraca -d catraca < db/seed.sql
INSERT 0 0
INSERT 0 0
# exit 0
$ SELECT COUNT(*) FROM accounts;  → 3
$ ./scripts/down.sh && PORT=3102 ... ./scripts/up.sh   # exit 0
$ SELECT COUNT(*) FROM accounts;  → 3  (sem duplicação)
```

Login das 3 contas (HTTP `200` + `Set-Cookie: catraca_session=...; HttpOnly`) e `/auth/me`:

```
POST /login orga → 200  {"authenticated":true,"role":"organizer","user":{"id":"acc_orga",...}}
POST /login orgb → 200  {"authenticated":true,"role":"organizer","user":{"id":"acc_orgb",...}}
POST /login part → 200  {"authenticated":true,"role":"participant","user":{"id":"acc_part",...}}
```

---

## CT-02 — Cadastro, login, navegação autenticada e logout de novo participante

**Veredito: PASS**

Evidência:

1. `GET /register` → HTTP `200`; formulário com `name="name"`, `name="email"`, `name="password"` e **sem** `name="role"` nem opção de papel "organizador".
2. `POST /register` (form-urlencoded, name=Maria Participante / maria.nova@catraca.test) → `302 Found`, `location: /`, `Set-Cookie: catraca_session=...; HttpOnly`.
3. `GET /auth/me` → `{"authenticated":true,"role":"participant","user":{"id":"acc_9926affa7a0e","name":"Maria Participante","email":"maria.nova@catraca.test","role":"participant"}}` (sem `password_hash`).
4. Logout com revogação real:
   ```
   POST /logout → 302, Set-Cookie: catraca_session=; ... Max-Age=0
   GET /auth/me com token antigo → {"authenticated":false,"role":"visitor","user":null}
   SELECT COUNT(*) FROM sessions WHERE token='<antigo>' → 0  (sessão removida do banco)
   ```
5. Login senha incorreta → `401`; login senha correta → `200` com `Set-Cookie`.
6. E-mail duplicado (case-insensitive `MARIA.NOVA@catraca.test`) → HTTP `409`; `SELECT COUNT(*) FROM accounts WHERE LOWER(email)='maria.nova@catraca.test'` → `1` (nenhuma duplicata).

---

## CT-03 — Ausência de cadastro público de organizador (anti-escalação)

**Veredito: PASS**

Evidência:

1. `POST /register` com `"role":"organizer"`:
   ```
   → 201 Created; /auth/me: {"role":"participant","user":{"id":"acc_573f0aab582a",...,"role":"participant"}}
   SELECT role FROM accounts WHERE email='tentativa.org@catraca.test' → participant
   ```
2. Rotas hipotéticas de cadastro de organizador (nunca `200`):
   ```
   GET /organizer/register   → 401
   GET /register/organizer   → 404
   ```

---

## CT-04 — Visitante acessa a vitrine pública, mas é bloqueado na área de organizador

**Veredito: PASS**

Evidência (evento real de Org A: `evt_58a3104ba7b0`, "Show Exclusivo Org A"):

```
GET /                                              → 200  (vitrine pública)
GET  /organizer/events                            → 401  (vazamentos: 0)
GET  /organizer/events/evt_58a3104ba7b0            → 401  (vazamentos: 0)
POST /organizer/events/evt_58a3104ba7b0/publish    → 401  (vazamentos: 0)
POST /organizer/events/evt_58a3104ba7b0/cancel     → 401  (vazamentos: 0)
POST /organizer/events/evt_58a3104ba7b0/checkin    → 401  (vazamentos: 0)
```

Nenhuma resposta expôs o nome, números, receita ou ingressos do evento.

---

## CT-05 — Participante autenticado é bloqueado na área de organizador

**Veredito: PASS**

Evidência (cookie do participante seed `acc_part`):

```
GET  /organizer/events                            → 403  (vazamentos: 0)
GET  /organizer/events/evt_58a3104ba7b0            → 403  (vazamentos: 0)
POST /organizer/events/evt_58a3104ba7b0/edit      → 403  (vazamentos: 0)
POST /organizer/events/evt_58a3104ba7b0/publish   → 403  (vazamentos: 0)
POST /organizer/events/evt_58a3104ba7b0/cancel    → 403  (vazamentos: 0)
POST /organizer/events/evt_58a3104ba7b0/checkin   → 403  (vazamentos: 0)
```

---

## CT-06 — Isolamento de listagem entre Organizador A e Organizador B (R13)

**Veredito: PASS**

Evidência (via `F1` integrada na `main`): Org A criou "Show Exclusivo Org A" (`evt_58a3104ba7b0`), Org B criou "Meetup Exclusivo Org B" (`evt_a271d39c3dcd`).

```
GET /organizer/events (cookie Org B) → HTTP 200
  contém "Meetup Exclusivo Org B": 1
  contém "Show Exclusivo Org A":    0
  contém "evt_58a3104ba7b0" (id A): 0
```

Organizador B recebe apenas seus próprios eventos e nenhum evento do Organizador A.

---

## CT-07 — Bloqueio de acesso direto e mutações do Organizador B sobre evento do Organizador A (R13 e CF-11)

**Veredito: PASS**

Evidência (evento de Org A `evt_58a3104ba7b0`, status inicial `draft`):

1. Organizador B (cookie `acc_orgb`) sobre o evento de A:
   ```
   GET  /organizer/events/evt_58a3104ba7b0          → 403 (leak nome: 0, leak id: 0)
   POST /organizer/events/evt_58a3104ba7b0/edit      → 403 (leak nome: 0, leak id: 0)
   POST /organizer/events/evt_58a3104ba7b0/publish   → 403 (leak nome: 0, leak id: 0)
   POST /organizer/events/evt_58a3104ba7b0/cancel    → 403 (leak nome: 0, leak id: 0)
   POST /organizer/events/evt_58a3104ba7b0/checkin   → 403 (leak nome: 0, leak id: 0)
   ```
   Estado do evento após os ataques: `SELECT status FROM events WHERE id='evt_58a3104ba7b0'` → **`draft`** (inalterado; não foi editado, publicado, cancelado nem sofreu check-in).

2. `GET /organizer/events/evt_58a3104ba7b0`:
   ```
   Participante (acc_part) → 403 (leak: 0)
   Visitante (sem cookie)  → 401 (leak: 0)
   ```

3. Organizador A (cookie `acc_orga`):
   ```
   GET /organizer/events/evt_58a3104ba7b0 → 200
   {"event":{"id":"evt_58a3104ba7b0","organizerId":"acc_orga","name":"Show Exclusivo Org A",...,"status":"draft",...}}
   ```

---

## CT-08 — Gates automatizados do projeto passam sem erros

**Veredito: PASS**

Evidência (`./scripts/gates.sh` → exit code `0`):

```
[gates] 1/3 Typecheck...   (tsc --noEmit)        → OK
[gates] 2/3 Lint...        (eslint src tests)    → OK
[gates] 3/3 Testes...      (vitest run)          → OK

Test Files  14 passed (14)
     Tests  103 passed (103)
```

Incluindo explicitamente `tests/f2-auth.test.ts` (8 testes) e `tests/health.test.ts` (1 teste).

---

## Conclusão

**APROVAÇÃO GERAL: APROVADA**

Todos os itens verificáveis do contrato (`CT-01` a `CT-08`) receberam veredito **PASS** com evidência concreta (códigos HTTP, corpos de resposta e saídas `psql`/`curl`, além do resultado de `./scripts/gates.sh`). A entrega da `F2` — Contas e Acesso — cumpre os critérios `F2-CA01` a `F2-CA05` e o critério cross-feature `CF-11`, incluindo o isolamento `R13` entre Organizador A, Organizador B, Participante e Visitante, sem vazamento de dados e sem possibilidade de escalação de privilégio via cadastro público.

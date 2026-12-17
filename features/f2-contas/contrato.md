# Contrato de Avaliação — F2: Contas e Acesso

> **Feature:** `F2` — Contas e Acesso  
> **Wave:** 0  
> **Regras do PRD:** `R13`  
> **Critérios do PRD cobertos:** `F2-CA01`, `F2-CA02`, `F2-CA03`, `F2-CA04`, `F2-CA05` e `CF-11`  
> **Acordo:** Este documento define exatamente o que o **avaliador independente** deve exercitar e verificar para aprovar ou reprovar a entrega da `F2`.

---

## 1. Pré-requisitos de Ambiente

Antes de executar os itens de verificação abaixo:

1. Estar na raiz do repositório `catraca`, no commit alvo da avaliação.
2. Subir o ambiente limpo com o comando do harness:
   ```bash
   ./scripts/up.sh
   ```
3. Confirmar que o serviço está respondendo:
   ```bash
   curl -fsS http://localhost:3000/health
   # Esperado: {"ok":true}
   ```
4. Definir variáveis de conveniência no shell de avaliação:
   ```bash
   export WEB="http://localhost:3000"
   export COOKIE_ORGA="/tmp/catraca_orga.cookies"
   export COOKIE_ORGB="/tmp/catraca_orgb.cookies"
   export COOKIE_PART="/tmp/catraca_part.cookies"
   export COOKIE_NEW="/tmp/catraca_newpart.cookies"
   rm -f "$COOKIE_ORGA" "$COOKIE_ORGB" "$COOKIE_PART" "$COOKIE_NEW"
   ```
5. Credenciais fixas da seed (`db/seed.sql` e `AGENTS.md`):
   - **Organizador A:** `orga@catraca.test` / `senha-orga` (`id = acc_orga`)
   - **Organizador B:** `orgb@catraca.test` / `senha-orgb` (`id = acc_orgb`)
   - **Participante Seed:** `part@catraca.test` / `senha-part` (`id = acc_part`)

> **Nota de avaliação na Wave 0 vs pós-integração com `F1`:**  
> Como `F2` é uma folha da Wave 0, todos os itens **`CT-01` a `CT-08`** são executáveis imediatamente na branch da `F2`. No item **`CT-07`** (isolamento entre Organizador A e Organizador B), o contrato especifica tanto a verificação direta contra a tabela/rotas de eventos (quando `F1` estiver integrada na `main`) quanto a verificação contra os testes de integração da `F2` + guarda de prefixo (quando `F2` for avaliada isoladamente antes de `F1`).

---

## 2. Itens Verificáveis do Contrato

### `CT-01` — Seed cria 2 organizadores e 1 participante e é idempotente

**O que verificar:**
1. As 3 contas da seed existem no PostgreSQL com os papéis corretos:
   ```bash
   docker compose exec -T db psql -U catraca -d catraca -c \
     "SELECT id, email, role FROM accounts WHERE id IN ('acc_orga','acc_orgb','acc_part') ORDER BY id;"
   ```
   **Esperado:** 3 linhas (`acc_orga` → `organizer`, `acc_orgb` → `organizer`, `acc_part` → `participant`).

2. Reaplicar a seed manualmente e reiniciar o ambiente com derrubada completa funciona sem erros:
   ```bash
   docker compose exec -T db psql -v ON_ERROR_STOP=1 -U catraca -d catraca < db/seed.sql
   ./scripts/down.sh && ./scripts/up.sh
   ```
   **Esperado:** exit code `0` em todos os comandos, sem duplicação de contas (`SELECT COUNT(*) FROM accounts;` retorna `3`).

3. Todas as 3 contas conseguem fazer login após a subida:
   ```bash
   curl -sS -i -c "$COOKIE_ORGA" -X POST "$WEB/login" \
     -H "Accept: application/json" -H "Content-Type: application/json" \
     -d '{"email":"orga@catraca.test","password":"senha-orga"}'

   curl -sS -i -c "$COOKIE_ORGB" -X POST "$WEB/login" \
     -H "Accept: application/json" -H "Content-Type: application/json" \
     -d '{"email":"orgb@catraca.test","password":"senha-orgb"}'

   curl -sS -i -c "$COOKIE_PART" -X POST "$WEB/login" \
     -H "Accept: application/json" -H "Content-Type: application/json" \
     -d '{"email":"part@catraca.test","password":"senha-part"}'
   ```
   **Esperado:** todas retornam HTTP `200` (ou `302` em chamada HTML) com `Set-Cookie: catraca_session=...` (`HttpOnly`) e `GET /auth/me` com cada cookie jar identifica respectivamente `acc_orga` (`organizer`), `acc_orgb` (`organizer`) e `acc_part` (`participant`).

---

### `CT-02` — Cadastro, login, navegação autenticada e logout de novo participante

**O que verificar:**
1. Página de cadastro acessível a visitante:
   ```bash
   curl -sS -i "$WEB/register"
   ```
   **Esperado:** HTTP `200` com formulário HTML contendo campos de nome, e-mail e senha (e **sem** opção de escolher papel "organizador").

2. Criar nova conta de participante pela interface/rota de cadastro:
   ```bash
   curl -sS -i -c "$COOKIE_NEW" -X POST "$WEB/register" \
     -H "Content-Type: application/x-www-form-urlencoded" \
     --data-urlencode "name=Maria Participante" \
     --data-urlencode "email=maria.nova@catraca.test" \
     --data-urlencode "password=minha-senha"
   ```
   **Esperado:** HTTP `302` (redirecionamento para `/`) com `Set-Cookie: catraca_session=...`.

3. Confirmar navegação autenticada:
   ```bash
   curl -sS -b "$COOKIE_NEW" "$WEB/auth/me"
   ```
   **Esperado:** HTTP `200` com `"authenticated":true`, `"role":"participant"`, `"email":"maria.nova@catraca.test"` e **sem** campo `password_hash`.

4. Sair (logout) e provar revogação real da sessão no servidor:
   ```bash
   TOKEN=$(awk '/catraca_session/ {print $7}' "$COOKIE_NEW")
   curl -sS -i -b "$COOKIE_NEW" -c "$COOKIE_NEW" -X POST "$WEB/logout"
   curl -sS -H "Cookie: catraca_session=$TOKEN" "$WEB/auth/me"
   ```
   **Esperado:** `POST /logout` limpa o cookie (`Max-Age=0`), remove a sessão do banco e reutilizar o token antigo em `GET /auth/me` retorna `"authenticated":false`, `"role":"visitor"`.

5. Entrar novamente (login) com a conta recém-criada e verificar falha com senha incorreta:
   ```bash
   curl -sS -o /dev/null -w "%{http_code}\n" -X POST "$WEB/login" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d '{"email":"maria.nova@catraca.test","password":"senha-errada"}'
   # Esperado: 401

   curl -sS -i -c "$COOKIE_NEW" -X POST "$WEB/login" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d '{"email":"maria.nova@catraca.test","password":"minha-senha"}'
   # Esperado: 200 com Set-Cookie: catraca_session=...
   ```

6. Rejeição de e-mail duplicado no cadastro:
   ```bash
   curl -sS -o /dev/null -w "%{http_code}\n" -X POST "$WEB/register" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d '{"name":"Outro","email":"MARIA.NOVA@catraca.test","password":"outra-senha"}'
   ```
   **Esperado:** HTTP `409` (e nenhuma conta duplicada criada no banco).

---

### `CT-03` — Ausência de cadastro público de organizador (anti-escalação de privilégio)

**O que verificar:**
1. Tentar forçar `role=organizer` no payload de `POST /register`:
   ```bash
   curl -sS -i -c /tmp/catraca_esc.cookies -X POST "$WEB/register" \
     -H "Content-Type: application/json" -H "Accept: application/json" \
     -d '{"name":"Tentativa Org","email":"tentativa.org@catraca.test","password":"senha123","role":"organizer"}'
   curl -sS -b /tmp/catraca_esc.cookies "$WEB/auth/me"
   ```
   **Esperado:** a conta criada tem obrigatoriamente `"role":"participant"` (nunca `"organizer"`), confirmado também no banco:
   ```bash
   docker compose exec -T db psql -U catraca -d catraca -tAc \
     "SELECT role FROM accounts WHERE email='tentativa.org@catraca.test';"
   # Esperado: participant
   ```

2. Tentar acessar rotas hipotéticas de cadastro de organizador:
   ```bash
   curl -sS -o /dev/null -w "%{http_code}\n" "$WEB/organizer/register"
   curl -sS -o /dev/null -w "%{http_code}\n" "$WEB/register/organizer"
   ```
   **Esperado:** nunca `200` (retorna `401` pela guarda `/organizer` ou `404`).

---

### `CT-04` — Visitante acessa a vitrine pública, mas é bloqueado na área de organizador

**O que verificar:**
1. Visitante (sem cookie) acessa a vitrine pública:
   ```bash
   curl -sS -o /dev/null -w "%{http_code}\n" "$WEB/"
   ```
   **Esperado:** HTTP `200` (vitrine pública acessível sem login).

2. Visitante tenta acessar a listagem da área de organizador e a URL direta da página de gestão de um evento (incluindo tentativas de mutação):
   ```bash
   curl -sS -i "$WEB/organizer/events"
   curl -sS -i "$WEB/organizer/events/evt_secreto_a"
   curl -sS -i -X POST "$WEB/organizer/events/evt_secreto_a/publish"
   curl -sS -i -X POST "$WEB/organizer/events/evt_secreto_a/cancel"
   curl -sS -i -X POST "$WEB/organizer/events/evt_secreto_a/checkin" -d "code=ABC123"
   ```
   **Esperado:** todas as requisições retornam HTTP `401`, sem expor nenhum dado (nome, números, receita ou ingressos) de qualquer evento.

---

### `CT-05` — Participante autenticado é bloqueado na área de organizador

**O que verificar:**
Usando o cookie jar do participante da seed (`$COOKIE_PART`) ou do participante recém-cadastrado (`$COOKIE_NEW`):
```bash
curl -sS -i -b "$COOKIE_PART" "$WEB/organizer/events"
curl -sS -i -b "$COOKIE_PART" "$WEB/organizer/events/evt_secreto_a"
curl -sS -i -b "$COOKIE_PART" -X POST "$WEB/organizer/events/evt_secreto_a/edit" -d "name=Hack"
curl -sS -i -b "$COOKIE_PART" -X POST "$WEB/organizer/events/evt_secreto_a/publish"
curl -sS -i -b "$COOKIE_PART" -X POST "$WEB/organizer/events/evt_secreto_a/cancel"
curl -sS -i -b "$COOKIE_PART" -X POST "$WEB/organizer/events/evt_secreto_a/checkin" -d "code=ABC123"
```
**Esperado:** todas as requisições retornam HTTP `403`, sem expor nome, números ou ingressos de nenhum evento.

---

### `CT-06` — Isolamento de listagem entre Organizador A e Organizador B (`R13`)

**O que verificar:**
- **Com `F1` integrada na `main`:**
  1. Como Organizador A (`$COOKIE_ORGA`), criar evento `Show Exclusivo Org A` (ID `$E_A`).
  2. Como Organizador B (`$COOKIE_ORGB`), criar evento `Meetup Exclusivo Org B` (ID `$E_B`).
  3. Acessar `GET $WEB/organizer/events` com `$COOKIE_ORGB`:
     ```bash
     curl -sS -b "$COOKIE_ORGB" "$WEB/organizer/events"
     ```
     **Esperado:** HTTP `200`; o corpo exibe `Meetup Exclusivo Org B` e **não** contém `Show Exclusivo Org A` nem `$E_A`.
- **Na avaliação isolada da `F2` na Wave 0 (antes de `F1` existir):**
  - Executar a suíte de testes de isolamento de `F2` (`npx vitest run tests/f2-auth.test.ts`) e verificar no output que o cenário de listagem com escopo por `request.auth.user.id` comprova que Organizador B recebe apenas seus próprios eventos e zero eventos do Organizador A.

---

### `CT-07` — Bloqueio de acesso direto e mutações do Organizador B sobre evento do Organizador A (`R13` e `CF-11`)

**O que verificar:**
- **Com `F1` integrada na `main` (e com evento `$E_A` pertencente a `acc_orga`, contendo nome `Show Exclusivo Org A`):**
  1. Organizador B tenta abrir diretamente a URL da página de gestão de `$E_A` e executar ações sobre ele:
     ```bash
     for req in \
       "GET $WEB/organizer/events/$E_A" \
       "POST $WEB/organizer/events/$E_A/edit" \
       "POST $WEB/organizer/events/$E_A/publish" \
       "POST $WEB/organizer/events/$E_A/cancel" \
       "POST $WEB/organizer/events/$E_A/checkin"; do
       METHOD="${req%% *}"
       URL="${req#* }"
       BODY=$(curl -sS -w "\nHTTP_CODE:%{http_code}" -b "$COOKIE_ORGB" -X "$METHOD" "$URL")
       echo "=== $METHOD $URL ==="
       echo "$BODY"
     done
     ```
     **Esperado:**
     - Todas as respostas retornam HTTP **`403`**.
     - Nenhuma resposta contém o nome do evento (`Show Exclusivo Org A`), indicadores do painel (receita, confirmados, pendentes, vagas) ou códigos de ingresso.
     - O estado do evento `$E_A` no banco permanece inalterado (não foi editado, publicado, cancelado nem sofreu check-in).
  2. Repetir `GET $WEB/organizer/events/$E_A` como Participante (`$COOKIE_PART`, esperado `403`) e como Visitante (sem cookie, esperado `401`), confirmando ausência total de dados do evento em ambas as respostas.
  3. Confirmar que Organizador A (`$COOKIE_ORGA`) continua acessando `GET $WEB/organizer/events/$E_A` com HTTP `200`.

- **Na avaliação isolada da `F2` na Wave 0 (antes de `F1` existir):**
  1. Executar a suíte automatizada de integração de `F2`:
     ```bash
     npx vitest run tests/f2-auth.test.ts
     ```
     **Esperado:** todos os casos de teste de `requireOrganizer`, `requireEventOwnership` e `organizerPrefixGuard` passam, comprovando:
     - Organizador B recebe `403` sem vazamento de dados ao acessar `GET` da página de gestão e `POST` de edição, publicação, cancelamento e check-in de um evento do Organizador A;
     - Participante recebe `403` e Visitante recebe `401` na mesma URL direta sem vazamento de dados;
     - Organizador A recebe `200` no próprio evento.
  2. Além disso, confirmar que a guarda de prefixo já está ativa no servidor HTTP rodando (`CT-04` e `CT-05`).

---

### `CT-08` — Gates automatizados do projeto passam sem erros

**O que verificar:**
```bash
./scripts/gates.sh
```
**Esperado:** `npm run typecheck`, `npm run lint` e `npm test` (`vitest run`, incluindo `tests/health.test.ts` e `tests/f2-auth.test.ts`) passam com exit code `0`.

---

## 3. Mapeamento Critérios do PRD → Itens do Contrato

Todos os critérios exatos da feature `F2` no `prd/PRD.md` (`F2-CA01` a `F2-CA05`) e o critério cross-feature alocado à `F2` (`CF-11`) estão mapeados abaixo:

| Critério do PRD | Regra(s) | Resumo do Critério (PRD) | Itens do Contrato que comprovam |
|---|---|---|---|
| **`F2-CA01`** | `R13` | Seed cria ao menos Organizador A, Organizador B e 1 Participante com credenciais documentadas; reexecutar seed ou derrubar/subir novamente funciona sem erros e preserva acesso. | `CT-01`, `CT-08` |
| **`F2-CA02`** | `R13` | Visitante cria conta de participante pela interface (nome, e-mail, senha), entra, navega autenticado e sai; não existe opção nem rota pública para criar conta de organizador. | `CT-02`, `CT-03`, `CT-08` |
| **`F2-CA03`** | `R13` | Visitante (deslogado) vê a vitrine pública, mas é bloqueado ao tentar acessar a área de organizador (lista ou URL direta de gestão), sem exposição de dados do evento. | `CT-04`, `CT-07`, `CT-08` |
| **`F2-CA04`** | `R13` | Participante autenticado é bloqueado ao tentar acessar a área de organizador (lista ou URL direta de gestão), sem exposição de nome, números ou ingressos do evento. | `CT-05`, `CT-07`, `CT-08` |
| **`F2-CA05`** | `R13` | Organizador B visualiza apenas seus próprios eventos na listagem e tem acesso negado ao abrir URL direta ou enviar edição/publicação/cancelamento/check-in de evento do Organizador A, sem exibir nome, números ou ingressos. | `CT-06`, `CT-07`, `CT-08` |
| **`CF-11`** *(cross-feature `F2 ↔ F1` + `F5`, `F6`, `F7`)* | `R04`, `R13` | Organizador B, Participante e Visitante não visualizam nenhum dado nem executam ações (editar, publicar, cancelar, check-in) ao acessar diretamente a URL da página de gestão de um evento do Organizador A. | `CT-04`, `CT-05`, `CT-07`, `CT-08` |

---

## 4. Critério de Aprovação pelo Avaliador

- A `F2` é considerada **APROVADA** somente se **todos** os itens `CT-01` a `CT-08` receberem veredito **PASS** com evidência registrada (comandos, status HTTP, saídas de `psql`/`curl` e resultado de `./scripts/gates.sh`) em um novo relatório imutável em `features/f2-contas/relatorios/`.
- Qualquer item com veredito **FAIL** reprova a avaliação e exige correção pelo implementador seguida de nova avaliação com um **novo arquivo** de relatório.

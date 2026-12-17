# Plano de Implementação — F2: Contas e Acesso

> **Feature:** `F2` — Contas e Acesso  
> **Wave:** 0  
> **Base:** `features/f2-contas/spec.md` e `prd/PRD.md`  
> **Artefato:** `features/f2-contas/plano.md`

---

## Visão Geral das Etapas

A implementação da `F2` é dividida em **8 etapas sequenciais e verificáveis**. Nenhuma etapa deve quebrar o harness existente (`./scripts/up.sh` e `./scripts/gates.sh`) nem alterar o comportamento de `/health` ou das credenciais fixas da seed.

---

## Etapa 1 — Migração da Tabela `sessions` e Dependência de Formulário

**Objetivo:** Preparar a persistência de sessões no PostgreSQL e o suporte a formulários HTML no Fastify.

**Ações:**
1. Criar `db/migrations/002_f2_sessions.sql` com `CREATE TABLE IF NOT EXISTS sessions (...)` e índices `idx_sessions_account_id` e `idx_sessions_expires_at`, referenciando `accounts(id) ON DELETE CASCADE`.
2. Adicionar `@fastify/formbody` em `package.json` (e atualizar `package-lock.json`).
3. Conferir que `db/seed.sql` continua idempotente com as contas `acc_orga`, `acc_orgb` e `acc_part`.

**Verificação:**
- Executar `./scripts/up.sh` duas vezes seguidas sem erro.
- Consultar via `psql` a existência da tabela `sessions` e das 3 contas da seed em `accounts`.

---

## Etapa 2 — Utilitário de Cookies e Tipagem do Request

**Objetivo:** Estabelecer parsing/serialização determinística do cookie `catraca_session` e tipar `request.auth` no Fastify.

**Ações:**
1. Criar `src/types/fastify.d.ts` declarando `AuthRole`, `AuthenticatedAccount`, `AuthContext` e aumentando `FastifyRequest` com `auth: AuthContext`.
2. Criar `src/utils/cookies.ts` com:
   - `SESSION_COOKIE_NAME = "catraca_session"`
   - `parseCookies(header?: string): Record<string, string>`
   - `serializeSessionCookie(token: string, maxAgeSeconds: number): string`
   - `serializeClearSessionCookie(): string`

**Verificação:**
- `npm run typecheck` passa sem erros.

---

## Etapa 3 — Serviço de Contas e Sessões (`authService`)

**Objetivo:** Implementar as operações de cadastro de participante, login, logout, consulta de sessão e verificação de propriedade.

**Ações:**
1. Criar `src/services/authService.ts` usando `query` de `src/db/pool.ts`:
   - `normalizeEmail(email: string): string` (`trim().toLowerCase()`)
   - `validateEmail(email: string): boolean`
   - `verifyPassword(plain: string, stored: string): boolean` (compatível com senhas em texto claro da seed, encapsulado para futura troca)
   - `registerParticipant({ name, email, password })`: valida campos, verifica duplicidade de e-mail, força `role = 'participant'` no `INSERT`, gera `id` (`acc_<12 hex>`) e cria sessão.
   - `authenticate({ email, password })`: busca conta por e-mail normalizado, valida senha, gera token aleatório de 32 bytes hex, insere em `sessions` com expiração de 24h e retorna `{ account, sessionToken }`.
   - `getAccountBySessionToken(token: string)`: `SELECT` com `JOIN accounts` filtrando `s.expires_at > NOW()`.
   - `revokeSession(token: string)`: `DELETE FROM sessions WHERE token = $1`.
   - `assertEventOwnership(account, eventOrganizerId)`: valida `account.role === 'organizer'` e `account.id === eventOrganizerId`.

**Verificação:**
- `npm run typecheck` e `npm run lint` passam sem erros.

---

## Etapa 4 — Middlewares de Sessão, Papéis e Isolamento (`R13`)

**Objetivo:** Proteger toda a área de organizador e fornecer guardas reutilizáveis para `F1`, `F3`, `F5`, `F6` e `F7`.

**Ações:**
1. Criar `src/middleware/auth.ts` com:
   - `loadSession`: lê cookie `catraca_session`, consulta `getAccountBySessionToken` e popula `request.auth` (padrão `{ role: 'visitor', user: null, sessionToken: null }`). Ignora `/health` e `/api/partner/*`.
   - `sendUnauthorized(request, reply)` e `sendForbidden(request, reply)` (HTML SSR genérico ou JSON conforme `Accept: application/json`, **nunca** expondo dados de evento).
   - `requireAuth`: bloqueia `visitor` com `401`.
   - `requireParticipant`: bloqueia `visitor` com `401` e não-participantes com `403`.
   - `requireOrganizer`: bloqueia `visitor` com `401` e não-organizadores com `403`.
   - `requireEventOwnership(findOwnerByEventId)`: `preHandler` parametrizável que exige `organizer`, retorna `404` se evento inexistente e `403` se `ownerId !== request.auth.user.id`.
   - `organizerPrefixGuard`: hook `onRequest` aplicado a `/organizer` e `/organizer/*` que bloqueia `visitor` (`401`) e `participant` (`403`) imediatamente, e para rotas `/organizer/events/:eventId` (exceto `new`) realiza verificação defensiva de `organizer_id` na tabela `events` quando ela existir no banco (tratando erro `42P01` caso a tabela ainda não tenha sido criada).

**Verificação:**
- `npm run typecheck` passa sem erros.

---

## Etapa 5 — Views SSR de Layout e Autenticação

**Objetivo:** Construir o layout HTML base com navegação por perfil e as páginas de cadastro, login e acesso negado.

**Ações:**
1. Criar `src/views/layout.ts` com `escapeHtml` e `renderLayout({ title, auth, body })` exibindo:
   - Visitante: links `Vitrine` (`/`), `Entrar` (`/login`), `Criar conta` (`/register`).
   - Participante: nome do participante, links `Vitrine` (`/`), `Meus ingressos` (`/my-tickets`) e formulário `Sair` (`POST /logout`).
   - Organizador: nome do organizador, links `Vitrine` (`/`), `Meus eventos` (`/organizer/events`) e formulário `Sair` (`POST /logout`).
2. Criar `src/views/auth.ts` com:
   - `renderLoginPage({ auth, error?, email? })`
   - `renderRegisterPage({ auth, error?, name?, email? })` (apenas campos nome, e-mail e senha; nenhuma menção ou opção de cadastro de organizador)
   - `renderAuthErrorPage({ auth, statusCode, message })` (páginas genéricas de `401` e `403` sem qualquer dado de evento).

**Verificação:**
- `npm run typecheck` e `npm run lint` passam sem erros.

---

## Etapa 6 — Rotas HTTP de Autenticação e Integração em `src/app.ts`

**Objetivo:** Expor as rotas de autenticação e plugar os hooks globais na aplicação Fastify.

**Ações:**
1. Criar `src/routes/auth.ts` implementando:
   - `GET /register` e `POST /register` (forçando `role = 'participant'`)
   - `GET /login` e `POST /login`
   - `POST /logout`
   - `GET /auth/me`
2. Criar `src/routes/home.ts` com a rota pública base `GET /` (vitrine pública acessível sem login usando `renderLayout`, preparada para ser substituída/enriquecida por `F1` na integração da Wave 0).
3. Atualizar `src/app.ts` para registrar `@fastify/formbody`, os hooks `loadSession` e `organizerPrefixGuard`, além de `authRoutes` e `homeRoutes`.

**Verificação:**
- Subir o ambiente com `./scripts/up.sh` e testar manualmente com `curl`:
  - `GET /` retorna `200` deslogado.
  - `POST /register` cria participante, seta cookie e retorna sessão válida em `GET /auth/me`.
  - `POST /login` funciona para `orga@catraca.test`, `orgb@catraca.test` e `part@catraca.test`.
  - `POST /logout` invalida a sessão no banco e limpa o cookie.
  - `GET /organizer/events` retorna `401` deslogado e `403` como participante.

---

## Etapa 7 — Suíte de Testes Automatizados (`tests/f2-auth.test.ts`)

**Objetivo:** Provar todos os critérios de aceite `F2-CA01` a `F2-CA05` e `CF-11` automaticamente nos gates do projeto.

**Ações:**
1. Criar `tests/f2-auth.test.ts` com testes cobrindo:
   - **`F2-CA01`:** existência das contas da seed (`acc_orga`, `acc_orgb`, `acc_part`) e login bem-sucedido de todas; re-execução idempotente da seed sem erro.
   - **`F2-CA02`:** cadastro de novo participante (nome, e-mail, senha), rejeição de e-mail duplicado/campos inválidos, tentativa maliciosa de enviar `role: "organizer"` no `POST /register` resultando sempre em `role: "participant"`, inexistência de rota pública de cadastro de organizador, login, navegação autenticada e logout com revogação real do token.
   - **`F2-CA03`:** visitante acessa `GET /` (`200`), mas recebe `401` em `GET /organizer/events` e em URL direta `GET /organizer/events/:eventId` (e em `POST` de edição/publicação/cancelamento/check-in), sem vazamento de dados do evento.
   - **`F2-CA04`:** participante autenticado recebe `403` em `GET /organizer/events` e em URL direta `GET /organizer/events/:eventId` (e em ações de gestão), sem vazamento de nome, números ou ingressos.
   - **`F2-CA05` e `CF-11`:** usando rotas de gestão montadas sobre `buildApp()` com `requireOrganizer` + `requireEventOwnership` (simulando eventos de Organizador A e Organizador B), provar que:
     - Organizador B vê apenas os próprios eventos na listagem (nenhum do Organizador A).
     - Organizador B acessando diretamente a URL de gestão de um evento do Organizador A — ou disparando requisições de edição, publicação, cancelamento ou check-in — recebe `403` sem nenhum dado do evento A na resposta.
     - Organizador A consegue acessar normalmente o próprio evento (`200`).
   - **Não regressão:** `/health` continua `200 {"ok":true}` e rotas `/api/partner/*` não são bloqueadas pelo middleware de sessão.

**Verificação:**
- Executar `./scripts/gates.sh` (`typecheck` → `lint` → `vitest run`) com 100% de aprovação.

---

## Etapa 8 — Validação de Ciclo Completo do Harness

**Objetivo:** Confirmar que a entrega funciona a partir de um restart limpo.

**Ações:**
1. Executar `./scripts/down.sh && ./scripts/up.sh`.
2. Executar `./scripts/gates.sh`.
3. Verificar que não há arquivos temporários ou `.env` rastreados no `git status` antes do commit da implementação.

**Verificação:**
- Todos os comandos encerram com exit code `0`.

# Spec — F2: Contas e Acesso

> **Feature:** `F2` — Contas e Acesso  
> **Wave:** 0 (folha, sem dependências estruturais; transversal a `F1`, `F3`, `F5`, `F6` e `F7`)  
> **Regras do PRD cobertas:** `R13`  
> **Critérios de aceite do PRD:** `F2-CA01`, `F2-CA02`, `F2-CA03`, `F2-CA04`, `F2-CA05` e `CF-11`  
> **Artefato:** `features/f2-contas/spec.md`

---

## 1. Objetivo e Escopo

A feature **F2 (Contas e Acesso)** estabelece o modelo de identidade, autenticação de sessão e controle de acesso da plataforma **Catraca**:

- Suporta os três perfis web definidos no brief: **Visitante** (deslogado), **Participante** (cadastro próprio + seed) e **Organizador** (exclusivamente via seed, sem auto-cadastro).
- Provê cadastro de participante, login, logout e manutenção de sessão autenticada compatível com páginas SSR (Server-Side Rendering) e chamadas HTTP diretas (`curl`).
- Garante **isolamento estrito na área de organizador (`R13`)**:
  - Visitante e Participante nunca acessam a área de organizador nem qualquer página/ação de gestão de eventos.
  - Um organizador só visualiza e opera seus próprios eventos — tanto na listagem quanto via URL direta da página de gestão ou requisições diretas de edição, publicação, cancelamento e check-in.
- Expõe middlewares e helpers reutilizáveis no Fastify para consumo transversal por `F1`, `F3`, `F5`, `F6` e `F7`, sem interferir no healthcheck (`/health`) nem na API de parceiros (`/api/partner/*`, autenticada por `X-Api-Key` em `F8`).

### Fora de escopo (alinhado à seção 9 do PRD)
- Auto-cadastro de organizadores pela interface ou API.
- Recuperação/redefinição de senha, confirmação de e-mail, login social (OAuth) ou gestão de múltiplas sessões em painel.
- Autenticação de parceiros por `X-Api-Key` (escopo de `F8`, embora a seed da chave permaneça em `db/seed.sql`).

---

## 2. Decisões Técnicas

### 2.1 Sessão: Cookie HTTP `HttpOnly` com Sessão Persistida no PostgreSQL (em vez de JWT)

**Decisão:** Usar **cookie HTTP `HttpOnly`** (`catraca_session`) contendo um token opaco aleatório de 256 bits (`crypto.randomBytes(32).toString('hex')`) persistido na tabela `sessions` no PostgreSQL.

**Justificativa:**
1. **Compatibilidade nativa com SSR e `curl`:** A interface web da Catraca é renderizada no servidor sem framework SPA. Cookies são enviados automaticamente pelo navegador em cada navegação/formulário HTML e funcionam diretamente com cookie jar (`curl -c / -b`) nos testes de contrato.
2. **Logout imediato e revogação real:** Ao contrário de JWT stateless (que permanece válido até expirar mesmo após logout), a sessão no PostgreSQL é invalidada imediatamente com `DELETE FROM sessions WHERE token = $1`.
3. **Simplicidade e resiliência:** Não exige gerenciamento de chaves de assinatura JWT nem armazenamento em memória que se perderia ao reiniciar o container; o estado sobrevive a restarts do serviço Node.

**Parâmetros do cookie `catraca_session`:**
- `Path=/`
- `HttpOnly` (inacessível a scripts no cliente)
- `SameSite=Lax` (proteção básica contra CSRF em requisições cross-site mantendo navegação por links)
- `Max-Age=86400` (24 horas; espelhado em `sessions.expires_at`)
- Sem atributo `Secure`, pois o ambiente local do MVP roda em `http://localhost:3000`.
- No logout, a aplicação remove o registro em `sessions` e envia `Set-Cookie: catraca_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`.

---

### 2.2 Armazenamento de Senha (`accounts.password_hash`)

**Decisão:** **Manter o armazenamento em texto claro na coluna `accounts.password_hash`** neste MVP de estudo, comparando a senha informada com o valor armazenado de forma encapsulada no `authService`.

**Justificativa:**
1. O harness já criado (`db/schema.sql`, `db/seed.sql` e seção 3 de `AGENTS.md`) define explicitamente que `accounts.password_hash` armazena a senha em texto claro para manter a seed SQL determinística, legível e livre de divergência de algoritmo/salt entre agentes, determinando que *"`F2` deve manter compatibilidade direta com essas contas da seed"*.
2. A verificação de senha ficará isolada em duas funções internas do serviço (`encodePassword(plain)` e `verifyPassword(plain, stored)`), usando comparação de tempo constante (`crypto.timingSafeEqual` sobre buffers de mesmo tamanho) quando os comprimentos coincidem.
3. **Nota de evolução (fora do escopo do MVP):** Em ambiente de produção, bastaria substituir a implementação dessas duas funções por `crypto.scrypt` ou `argon2` sem alterar o schema, as rotas nem os contratos.

---

### 2.3 Modelo de Dados (PostgreSQL + `pg`)

#### Tabela existente: `accounts` (`db/schema.sql`)
Já criada pelo harness e populada de forma idempotente por `db/seed.sql`:

| Coluna | Tipo | Restrições / Observações |
|---|---|---|
| `id` | `TEXT` | `PRIMARY KEY`. Seed: `acc_orga`, `acc_orgb`, `acc_part`. Novos participantes: `acc_` + 12 caracteres hex aleatórios (`crypto.randomBytes(6).toString('hex')`). |
| `name` | `TEXT` | `NOT NULL`. Nome exibido no cabeçalho. |
| `email` | `TEXT` | `NOT NULL UNIQUE`. Sempre normalizado com `trim().toLowerCase()` antes de inserir ou consultar. |
| `password_hash` | `TEXT` | `NOT NULL`. Senha em texto claro (decisão 2.2). |
| `role` | `TEXT` | `NOT NULL CHECK (role IN ('organizer', 'participant'))`. |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()`. |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()`. |

#### Nova tabela: `sessions` (`db/migrations/002_f2_sessions.sql`)
Migração idempotente aplicada automaticamente por `./scripts/up.sh` (todos os arquivos em `db/migrations/*.sql` são executados em ordem após `db/schema.sql` e antes de `db/seed.sql`):

```sql
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_account_id ON sessions (account_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at);
```

#### Seed idempotente (`db/seed.sql`)
Mantém as contas fixas já provisionadas pelo harness (com `ON CONFLICT DO NOTHING`):
- **Organizador A:** `id = 'acc_orga'`, `email = 'orga@catraca.test'`, `password_hash = 'senha-orga'`, `role = 'organizer'`
- **Organizador B:** `id = 'acc_orgb'`, `email = 'orgb@catraca.test'`, `password_hash = 'senha-orgb'`, `role = 'organizer'`
- **Participante Seed:** `id = 'acc_part'`, `email = 'part@catraca.test'`, `password_hash = 'senha-part'`, `role = 'participant'`

Executar `db/seed.sql` repetidas vezes ou executar `./scripts/down.sh && ./scripts/up.sh` não gera erro nem duplicidade e preserva todas as contas.

---

### 2.4 Modelo de Autorização (Três Papéis)

Cada requisição HTTP (exceto `/health` e `/api/partner/*`) recebe um contexto de identidade `request.auth` resolvido a partir do cookie `catraca_session`:

```ts
export type AuthRole = "visitor" | "participant" | "organizer";

export interface AuthenticatedAccount {
  id: string;
  name: string;
  email: string;
  role: "participant" | "organizer";
}

export interface AuthContext {
  role: AuthRole;
  user: AuthenticatedAccount | null;
  sessionToken: string | null;
}
```

| Papel (`request.auth.role`) | Como é identificado | Rotas permitidas | Comportamento em área proibida |
|---|---|---|---|
| **`visitor`** | Cookie ausente, token inexistente ou `expires_at <= NOW()` | Vitrine pública (`GET /`), `GET/POST /login`, `GET/POST /register`, `GET /auth/me`, `GET /health` | Em `/organizer`, `/organizer/*` ou rotas de participante (`/my-tickets`, compra na vitrine): responde **`401 Unauthorized`** (sem dados do recurso). |
| **`participant`** | Sessão válida apontando para `accounts.role = 'participant'` | Vitrine pública (`GET /`), `POST /logout`, `GET /auth/me`, compras na vitrine e `/my-tickets` (`F3`) | Em `/organizer` ou `/organizer/*`: responde **`403 Forbidden`** (sem dados de nenhum evento). |
| **`organizer`** | Sessão válida apontando para `accounts.role = 'organizer'` | Vitrine pública (`GET /`), `POST /logout`, `GET /auth/me`, `/organizer/events` (somente próprios eventos) e `/organizer/events/:eventId` + sub-rotas **somente quando `event.organizer_id === request.auth.user.id`** | Em `/organizer/events/:eventId` (ou sub-rota) cujo `organizer_id !== request.auth.user.id`: responde **`403 Forbidden`** (sem nome, números ou ingressos do evento). Em rotas exclusivas de participante (`requireParticipant`): **`403 Forbidden`**. |

> **Formato das respostas de erro (`401` / `403` / `404`):**
> - Se o cliente enviar `Accept: application/json`, responde JSON estruturado (`{"error":"unauthorized"}`, `{"error":"forbidden"}` ou `{"error":"not_found"}`).
> - Caso contrário (navegador / `curl` padrão), responde HTML SSR mínimo com mensagem genérica (`Acesso não autorizado` com link para `/login` no `401`; `Acesso negado` no `403`), **jamais** incluindo nome, data, local, receita, contadores ou códigos de ingresso de qualquer evento.

---

### 2.5 Estratégia de Isolamento entre Organizadores (`R13`)

Para eliminar o risco de vazamento por esquecimento de verificação em alguma tela ou sub-rota das Waves 0, 1 e 2 (`F1`, `F5`, `F6`, `F7`), o isolamento é aplicado em **três camadas complementares**:

1. **Camada 1 — Guarda global de prefixo `/organizer` (`onRequest` no Fastify):**
   - Intercepta toda requisição cujo pathname (sem query string) seja `/organizer` ou comece com `/organizer/`.
   - Garante autenticação e papel **antes** de executar qualquer handler:
     - `visitor` → encerra imediatamente com **`401 Unauthorized`**.
     - `participant` → encerra imediatamente com **`403 Forbidden`**.
   - Se o pathname corresponder a uma rota de evento específico (`/^\/organizer\/events\/([^/]+)(\/.*)?$/`, excluindo o segmento reservado `new`), executa uma checagem preventiva de propriedade no banco (`SELECT organizer_id FROM events WHERE id = $1`):
     - Se o evento existir e `organizer_id !== request.auth.user.id`, encerra imediatamente com **`403 Forbidden`** — protegendo automaticamente páginas de gestão (`GET /organizer/events/:eventId`), edição, publicação, cancelamento (`F6`), check-in (`F5`) e painel (`F7`), mesmo em requisições diretas (`GET`/`POST`/`PUT`/`PATCH`/`DELETE`).
     - Se a tabela `events` ainda não existir no banco (cenário isolado da F2 na Wave 0 antes de `F1`, erro PostgreSQL `42P01`), a camada 1 delega a checagem de propriedade à Camada 2 sem quebrar a aplicação.

2. **Camada 2 — Middlewares e helpers explícitos (`src/middleware/auth.ts`):**
   - `requireAuth`: bloqueia `visitor` com `401`.
   - `requireParticipant`: bloqueia `visitor` com `401` e não-participantes com `403`.
   - `requireOrganizer`: bloqueia `visitor` com `401` e não-organizadores com `403`.
   - `requireEventOwnership(findOwnerByEventId)`: `preHandler` parametrizável que recebe `(eventId: string) => Promise<string | null>` (retornando o `organizerId` dono ou `null` se inexistente). Exige `organizer`, retorna `404` se `null` e **`403`** se `ownerId !== request.auth.user.id`. Permite testes unitários/integração independentes da tabela `events` e uso explícito nas rotas de `F1`, `F5`, `F6` e `F7`.
   - `assertEventOwnership(account, eventOrganizerId)`: verificação síncrona reutilizável na camada de serviços (defesa em profundidade contra bugs de roteamento).

3. **Camada 3 — Escopo obrigatório nas queries de listagem:**
   - Toda consulta de listagem na área do organizador (`GET /organizer/events`) **deve** derivar o filtro exclusivamente da sessão (`WHERE organizer_id = $1` com `request.auth.user.id`), ignorando qualquer parâmetro de usuário vindo de querystring, body ou header.

---

### 2.6 Fluxos e Rotas da F2

As rotas de `F2` aceitam tanto formulários HTML (`application/x-www-form-urlencoded`, padrão de navegadores) quanto payloads JSON (`application/json`, facilitando testes via `curl`).

| Método e Rota | Acesso | Comportamento |
|---|---|---|
| `GET /register` | Público | Renderiza formulário HTML de cadastro de **participante** (campos `name`, `email`, `password`). Se já autenticado, redireciona `302` para `/` (participante) ou `/organizer/events` (organizador). **Não** possui seletor de papel nem link para cadastro de organizador. |
| `POST /register` | Público | Valida `name` (obrigatório, não vazio após `trim`), `email` (formato válido `^[^\s@]+@[^\s@]+\.[^\s@]+$`, normalizado para minúsculas) e `password` (obrigatório, mínimo 4 caracteres). **Ignora qualquer campo `role` enviado no corpo** — sempre grava `role = 'participant'`. Se e-mail já existe → `409` com erro claro; se inválido → `422` com erro claro. Em sucesso: cria conta + sessão, envia `Set-Cookie: catraca_session=...` e responde `302` para `/` (ou `201` JSON se `Accept: application/json`). |
| `GET /login` | Público | Renderiza formulário HTML de login (`email`, `password`), válido tanto para participante quanto para organizador. |
| `POST /login` | Público | Autentica `email` (normalizado) e `password` contra `accounts`. Se inválido → `401` com mensagem genérica `E-mail ou senha inválidos` (sem revelar se o e-mail existe). Se válido → cria registro em `sessions`, define `Set-Cookie: catraca_session=...` e redireciona `302` para `/organizer/events` (se `organizer`) ou `/` (se `participant`), ou `200` JSON se `Accept: application/json`. |
| `POST /logout` | Autenticado ou visitante | Remove o token atual da tabela `sessions` (se houver), limpa o cookie (`Max-Age=0`) e redireciona `302` para `/` (ou `200` JSON se `Accept: application/json`). |
| `GET /auth/me` | Público | Retorna `200` JSON com `{ authenticated: boolean, role: "visitor" | "participant" | "organizer", user: { id, name, email, role } | null }` (nunca retorna `password_hash`). |
| `GET /` *(casca inicial na Wave 0)* | Público | Enquanto `F1` não estiver integrada, exibe a página SSR base da vitrine pública com a barra de navegação de `F2` (comprovando que visitante acessa a vitrine sem login). Ao integrar `F1`, `F1` registra a vitrine real reutilizando o mesmo `renderLayout` de `F2` (para evitar rota duplicada, a rota fallback de `GET /` é registrada por `F2` apenas de forma facilmente substituível ou em módulo dedicado `src/routes/home.ts`). |

**Garantia de inexistência de cadastro de organizador:**
- Não existe nenhuma rota `/organizer/register`, `/register/organizer` ou equivalente (retornam `404` ou são interceptadas pela guarda `/organizer` com `401`/`403`).
- `POST /register` fixa `role = 'participant'` diretamente no `INSERT` SQL, independentemente do payload recebido.

---

### 2.7 Encaixe no Fastify + `pg` Existentes

O harness atual possui:
- `src/app.ts` (`buildApp()` com Fastify 5)
- `src/db/pool.ts` (`pool`, `query`)
- `src/config.ts` (`config`)
- `src/routes/health.ts`

#### Dependências adicionais (mínimas e oficiais do ecossistema Fastify 5)
- `@fastify/formbody`: parse de corpos `application/x-www-form-urlencoded` enviados por formulários HTML SSR.
- Parsing de cookies: implementado via helper leve e testável em `src/utils/cookies.ts` (ou `@fastify/cookie`) sem dependências pesadas — usar helper próprio de ~30 linhas (`parseCookies`, `serializeSessionCookie`, `serializeClearSessionCookie`) mantém zero atrito de versões com Fastify 5 e total previsibilidade nos cabeçalhos `Set-Cookie`.

#### Organização de arquivos da F2
```text
db/migrations/
  002_f2_sessions.sql          # Tabela sessions + índices (idempotente)
src/
  types/
    fastify.d.ts               # Module augmentation: FastifyRequest.auth: AuthContext
  utils/
    cookies.ts                 # Parser de header Cookie e serializador de Set-Cookie
  services/
    authService.ts             # registerParticipant, login, logout, getSessionAccount, assertEventOwnership
  middleware/
    auth.ts                    # loadSession, organizerPrefixGuard, requireAuth, requireParticipant, requireOrganizer, requireEventOwnership
  views/
    layout.ts                  # Template SSR compartilhado (cabeçalho dinâmico por papel + escape HTML)
    auth.ts                    # Views SSR de login, cadastro e páginas de erro 401/403
  routes/
    auth.ts                    # GET/POST /register, GET/POST /login, POST /logout, GET /auth/me
    home.ts                    # Vitrine pública base (GET /) para Wave 0 antes da integração de F1
tests/
  f2-auth.test.ts              # Suíte Vitest cobrindo F2-CA01..F2-CA05 e CF-11
```

#### Ordem de registro em `src/app.ts`
1. Registrar `@fastify/formbody`.
2. Registrar hook global `onRequest`:
   - Ignora `/health` e `/api/partner/*` (não consulta sessão nem interfere na API de parceiros).
   - Executa `loadSession` (popula `request.auth`).
   - Executa `organizerPrefixGuard` (protege `/organizer` e `/organizer/*` na Camada 1).
3. Registrar rotas: `healthRoutes`, `authRoutes`, `homeRoutes` (e futuramente rotas de `F1`, `F3`, `F5`–`F8`).

#### Contrato provido pela F2 para outras features (Handoff Wave 0 → Waves 1 e 2)
- `request.auth`: disponível em todas as rotas web/internas com `{ role, user, sessionToken }`.
- `requireParticipant`: usado por `F3` nas rotas de compra pela vitrine e `GET /my-tickets` (e `request.auth.user.id` usado como `participantId`).
- `requireOrganizer` e `requireEventOwnership(lookupOwner)`: usados por `F1`, `F5`, `F6` e `F7` em todas as rotas de `/organizer/events` e `/organizer/events/:eventId/*`.
- `renderLayout({ title, auth, body })`: layout SSR reutilizável com barra de navegação coerente para visitante, participante e organizador, garantindo escape de HTML contra XSS.

---

## 3. Segurança e Casos de Borda

- **Normalização de e-mail:** `Ana@Test.COM` e `ana@test.com` são tratados como o mesmo e-mail no cadastro e no login (`LOWER(email)` / normalização antes da persistência).
- **Sessão expirada:** `getSessionAccount` exige `s.expires_at > NOW()`; sessões expiradas tratam a requisição como `visitor` e não concedem acesso.
- **Falha silenciosa de vazamento (`R13`):** Em qualquer erro `401` ou `403` na área do organizador, a resposta nunca inclui atributos do evento alvo (nem em HTML, nem em headers, nem em JSON).
- **Escape HTML:** Todo conteúdo dinâmico renderizado nas views SSR (como `user.name` e valores preenchidos em formulário após erro de validação) passa por função `escapeHtml`.
- **Idempotência da seed e migrações:** `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS` e `ON CONFLICT DO NOTHING` garantem múltiplas execuções sem erro.

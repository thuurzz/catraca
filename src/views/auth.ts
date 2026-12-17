import { AuthContext } from "../types/fastify";
import { escapeHtml, renderLayout } from "./layout";

export interface LoginPageOptions {
  auth?: AuthContext;
  error?: string;
  email?: string;
}

export interface RegisterPageOptions {
  auth?: AuthContext;
  error?: string;
  name?: string;
  email?: string;
}

export interface AuthErrorPageOptions {
  auth?: AuthContext;
  statusCode: number;
  message: string;
}

export function renderLoginPage(options: LoginPageOptions = {}): string {
  const errorBlock = options.error
    ? `<div class="errors" role="alert">${escapeHtml(options.error)}</div>`
    : "";

  return renderLayout({
    title: "Entrar",
    auth: options.auth,
    body: `
      <section class="panel">
        <h1>Entrar</h1>
        <p class="muted">Acesse sua conta com seu e-mail e senha.</p>
        ${errorBlock}
        <form method="POST" action="/login">
          <div class="field">
            <label for="email">E-mail</label>
            <input id="email" name="email" type="email" required autocomplete="email" value="${escapeHtml(options.email ?? "")}" />
          </div>
          <div class="field">
            <label for="password">Senha</label>
            <input id="password" name="password" type="password" required autocomplete="current-password" />
          </div>
          <button type="submit">Entrar</button>
        </form>
        <p class="muted" style="margin-top:1rem;">Ainda não tem conta? <a href="/register">Criar conta</a></p>
      </section>
    `,
  });
}

export function renderRegisterPage(options: RegisterPageOptions = {}): string {
  const errorBlock = options.error
    ? `<div class="errors" role="alert">${escapeHtml(options.error)}</div>`
    : "";

  return renderLayout({
    title: "Criar conta",
    auth: options.auth,
    body: `
      <section class="panel">
        <h1>Criar conta de participante</h1>
        <p class="muted">Cadastre-se para comprar ingressos e acompanhar seus pedidos.</p>
        ${errorBlock}
        <form method="POST" action="/register">
          <div class="field">
            <label for="name">Nome</label>
            <input id="name" name="name" type="text" required autocomplete="name" value="${escapeHtml(options.name ?? "")}" />
          </div>
          <div class="field">
            <label for="email">E-mail</label>
            <input id="email" name="email" type="email" required autocomplete="email" value="${escapeHtml(options.email ?? "")}" />
          </div>
          <div class="field">
            <label for="password">Senha</label>
            <input id="password" name="password" type="password" required minlength="4" autocomplete="new-password" />
          </div>
          <button type="submit">Criar conta</button>
        </form>
        <p class="muted" style="margin-top:1rem;">Já possui conta? <a href="/login">Entrar</a></p>
      </section>
    `,
  });
}

export function renderAuthErrorPage(options: AuthErrorPageOptions): string {
  const heading =
    options.statusCode === 401
      ? "Acesso não autorizado"
      : options.statusCode === 403
        ? "Acesso negado"
        : "Não encontrado";

  const loginLink =
    options.statusCode === 401
      ? `<p><a class="btn" href="/login">Ir para o login</a></p>`
      : "";

  return renderLayout({
    title: heading,
    auth: options.auth,
    body: `
      <section class="panel">
        <h1>${options.statusCode} — ${escapeHtml(heading)}</h1>
        <p>${escapeHtml(options.message)}</p>
        ${loginLink}
        <p><a href="/">Voltar para a vitrine</a></p>
      </section>
    `,
  });
}

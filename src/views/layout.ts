import { AuthContext } from "../types/fastify";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface LayoutOptions {
  title: string;
  body: string;
  auth?: AuthContext;
}

function renderNavLinks(auth?: AuthContext): string {
  if (auth?.role === "participant" && auth.user) {
    return `
      <a href="/">Vitrine</a>
      <a href="/my-tickets">Meus ingressos</a>
      <span class="user-badge">${escapeHtml(auth.user.name)}</span>
      <form method="POST" action="/logout" class="inline-form">
        <button type="submit" class="nav-logout">Sair</button>
      </form>
    `;
  }

  if (auth?.role === "organizer" && auth.user) {
    return `
      <a href="/">Vitrine</a>
      <a href="/organizer/events">Meus eventos</a>
      <span class="user-badge">${escapeHtml(auth.user.name)}</span>
      <form method="POST" action="/logout" class="inline-form">
        <button type="submit" class="nav-logout">Sair</button>
      </form>
    `;
  }

  return `
    <a href="/">Vitrine</a>
    <a href="/login">Entrar</a>
    <a href="/register">Criar conta</a>
  `;
}

export function renderLayout(options: LayoutOptions): string {
  const safeTitle = escapeHtml(options.title);

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle} — Catraca</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f8fafc;
      --surface: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #475569;
      --primary: #1d4ed8;
      --danger: #b91c1c;
      --success: #15803d;
      --warning: #a16207;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    header {
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      padding: 1rem 1.5rem;
    }
    header nav {
      max-width: 960px;
      margin: 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      flex-wrap: wrap;
    }
    header nav .brand {
      font-weight: 700;
      font-size: 1.125rem;
      color: var(--text);
      text-decoration: none;
    }
    header nav .links {
      display: flex;
      align-items: center;
      gap: 1rem;
      flex-wrap: wrap;
    }
    header nav a {
      color: var(--primary);
      text-decoration: none;
    }
    .user-badge {
      color: var(--muted);
      font-size: 0.9rem;
      font-weight: 600;
    }
    .inline-form {
      display: inline;
      margin: 0;
    }
    .nav-logout {
      padding: 0.3rem 0.7rem;
      font-size: 0.85rem;
      background: transparent;
      color: var(--danger);
      border: 1px solid #fecaca;
    }
    main {
      max-width: 960px;
      margin: 2rem auto;
      padding: 0 1.5rem 3rem;
    }
    .card, section.panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 1.25rem;
      margin-bottom: 1.25rem;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 1rem;
    }
    .badge {
      display: inline-block;
      padding: 0.2rem 0.6rem;
      border-radius: 999px;
      font-size: 0.85rem;
      font-weight: 600;
      background: #e2e8f0;
      color: var(--text);
    }
    .badge-draft { background: #fef9c3; color: var(--warning); }
    .badge-published { background: #dcfce7; color: var(--success); }
    .badge-cancelled { background: #fee2e2; color: var(--danger); }
    .badge-pending { background: #fef9c3; color: var(--warning); }
    .badge-confirmed { background: #dcfce7; color: var(--success); }
    .badge-declined { background: #fee2e2; color: var(--danger); }
    .badge-refunded { background: #e0e7ff; color: #3730a3; }
    .sold-out {
      margin-top: 0.75rem;
      padding: 0.6rem 0.85rem;
      border-radius: 6px;
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: var(--danger);
      font-weight: 600;
    }
    .purchase-form {
      margin-top: 0.9rem;
      padding-top: 0.9rem;
      border-top: 1px solid var(--border);
    }
    .ticket-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.95rem;
      font-weight: 700;
      padding: 0.15rem 0.4rem;
      border-radius: 4px;
      background: #f1f5f9;
      border: 1px solid var(--border);
    }
    .errors {
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: var(--danger);
      border-radius: 6px;
      padding: 0.75rem 1rem;
      margin-bottom: 1rem;
    }
    .errors ul { margin: 0.25rem 0 0; padding-left: 1.25rem; }
    .notice {
      background: #fffbeb;
      border: 1px solid #fde68a;
      color: var(--warning);
      border-radius: 6px;
      padding: 0.75rem 1rem;
    }
    .field { margin-bottom: 0.9rem; }
    .field label { display: block; font-weight: 600; margin-bottom: 0.25rem; }
    .field input {
      width: 100%;
      max-width: 480px;
      padding: 0.5rem 0.65rem;
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      font-size: 1rem;
    }
    button, .btn {
      display: inline-block;
      padding: 0.55rem 1rem;
      border: none;
      border-radius: 6px;
      background: var(--primary);
      color: #ffffff;
      font-size: 0.95rem;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
    }
    button.danger { background: var(--danger); }
    button.success { background: var(--success); }
    table {
      width: 100%;
      border-collapse: collapse;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    th, td {
      padding: 0.75rem;
      text-align: left;
      border-bottom: 1px solid var(--border);
    }
    .muted { color: var(--muted); }
    .panel-metrics {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
      gap: 0.75rem;
      margin: 0.75rem 0 0;
    }
    .metric-card {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 0.75rem 0.9rem;
    }
    .metric-card dt {
      font-size: 0.85rem;
      color: var(--muted);
      margin-bottom: 0.25rem;
    }
    .metric-card dd {
      margin: 0;
      font-size: 1.25rem;
      font-weight: 700;
      color: var(--text);
    }
  </style>
</head>
<body>
  <header>
    <nav>
      <a class="brand" href="/">Catraca</a>
      <div class="links">
        ${renderNavLinks(options.auth)}
      </div>
    </nav>
  </header>
  <main>
    ${options.body}
  </main>
</body>
</html>`;
}

export function renderErrorPage(
  title: string,
  message: string,
  statusCode: number,
  auth?: AuthContext
): string {
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  return renderLayout({
    title,
    auth,
    body: `
      <section class="panel">
        <h1>${statusCode} — ${safeTitle}</h1>
        <p>${safeMessage}</p>
        <p><a href="/">Voltar para a vitrine</a></p>
      </section>
    `,
  });
}

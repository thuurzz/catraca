import { formatPriceCents } from "../services/events";
import {
  TICKET_STATUS_LABELS,
  TicketStatus,
  TicketWithEventContext,
} from "../services/tickets";
import { AuthContext } from "../types/fastify";
import { escapeHtml, renderLayout } from "./layout";

function renderTicketStatusBadge(status: TicketStatus): string {
  const label = TICKET_STATUS_LABELS[status];
  return `<span class="badge badge-${escapeHtml(status)}">${escapeHtml(label)}</span>`;
}

export function renderMyTicketsPage(
  tickets: TicketWithEventContext[],
  auth?: AuthContext
): string {
  const content =
    tickets.length === 0
      ? `
        <section class="panel">
          <p class="muted">Você ainda não comprou nenhum ingresso.</p>
          <p><a class="btn" href="/">Ver eventos disponíveis</a></p>
        </section>
      `
      : `
        <table>
          <thead>
            <tr>
              <th>Evento</th>
              <th>Status</th>
              <th>Código</th>
              <th>Preço pago</th>
            </tr>
          </thead>
          <tbody>
            ${tickets
              .map(
                (ticket) => `
              <tr data-ticket-id="${escapeHtml(ticket.id)}">
                <td>${escapeHtml(ticket.eventName)}</td>
                <td>${renderTicketStatusBadge(ticket.status)}</td>
                <td><code class="ticket-code">${escapeHtml(ticket.code)}</code></td>
                <td>${escapeHtml(formatPriceCents(ticket.priceCents))}</td>
              </tr>
            `
              )
              .join("")}
          </tbody>
        </table>
      `;

  return renderLayout({
    title: "Meus ingressos",
    auth,
    body: `
      <h1>Meus ingressos</h1>
      <p><a href="/">&larr; Voltar para a vitrine</a></p>
      ${content}
    `,
  });
}

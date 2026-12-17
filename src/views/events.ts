import {
  EventRecord,
  EventStatus,
  formatPriceCents,
  formatPriceForInput,
  formatStartsAtForDisplay,
  formatStartsAtForInput,
} from "../services/events";
import type { EventPanelMetrics } from "../services/panel";
import { AuthContext } from "../types/fastify";
import { escapeHtml, renderLayout } from "./layout";
import { renderEventPanelSection } from "./panel";

export interface EventFormValues {
  name?: string;
  startsAt?: string;
  location?: string;
  capacity?: string;
  price?: string;
}

export const EVENT_STATUS_LABELS: Record<EventStatus, string> = {
  draft: "Rascunho",
  published: "Publicado",
  cancelled: "Cancelado",
};

function renderStatusBadge(status: EventStatus): string {
  const label = EVENT_STATUS_LABELS[status];
  return `<span class="badge badge-${status}">${escapeHtml(label)}</span>`;
}

function renderValidationErrors(errors?: string[]): string {
  if (!errors || errors.length === 0) {
    return "";
  }
  const items = errors.map((msg) => `<li>${escapeHtml(msg)}</li>`).join("");
  return `<div class="errors" role="alert"><strong>Corrija os seguintes erros:</strong><ul>${items}</ul></div>`;
}

export interface ShowcasePurchaseFeedback {
  eventId?: string;
  error?: string;
  cardNumber?: string;
}

export function renderPublicShowcase(
  events: EventRecord[],
  auth?: AuthContext,
  purchaseFeedback?: ShowcasePurchaseFeedback
): string {
  const feedbackMatchesVisibleEvent = Boolean(
    purchaseFeedback?.eventId &&
      events.some((event) => event.id === purchaseFeedback.eventId)
  );
  const topFeedbackBanner =
    purchaseFeedback?.error && !feedbackMatchesVisibleEvent
      ? `<div class="errors" role="alert">${escapeHtml(purchaseFeedback.error)}</div>`
      : "";

  const content =
    events.length === 0
      ? `<section class="panel"><p class="muted">Nenhum evento disponível no momento.</p></section>`
      : `<div class="grid">
          ${events
            .map((event) => {
              const safeId = escapeHtml(event.id);
              const isTargetEvent = purchaseFeedback?.eventId === event.id;
              const eventFeedbackBanner =
                isTargetEvent && purchaseFeedback?.error
                  ? `<div class="errors" role="alert">${escapeHtml(purchaseFeedback.error)}</div>`
                  : "";
              const cardValue = isTargetEvent
                ? purchaseFeedback?.cardNumber ?? ""
                : "";

              let actionBlock: string;
              if (event.availableSeats === 0) {
                actionBlock = `<p class="sold-out">Ingressos esgotados</p>`;
              } else if (auth?.role === "participant") {
                actionBlock = `
                  <form method="POST" action="/events/${safeId}/purchase" class="purchase-form">
                    <div class="field">
                      <label for="card-${safeId}">Cartão (16 dígitos)</label>
                      <input id="card-${safeId}" name="cardNumber" type="text" inputmode="numeric" maxlength="16" placeholder="4000000000000001" required value="${escapeHtml(cardValue)}" />
                    </div>
                    <button type="submit">Comprar ingresso</button>
                  </form>
                `;
              } else if (auth?.role === "organizer") {
                actionBlock = `<p class="muted">Entre com uma conta de participante para comprar ingressos.</p>`;
              } else {
                actionBlock = `<p class="muted"><a href="/login">Entre</a> ou <a href="/register">crie uma conta</a> para comprar ingresso.</p>`;
              }

              return `
            <article class="card" data-event-id="${safeId}">
              <h2>${escapeHtml(event.name)}</h2>
              <p><strong>Data e hora:</strong> ${escapeHtml(formatStartsAtForDisplay(event.startsAt))}</p>
              <p><strong>Local:</strong> ${escapeHtml(event.location)}</p>
              <p><strong>Preço:</strong> ${escapeHtml(formatPriceCents(event.priceCents))}</p>
              <p><strong>Vagas disponíveis:</strong> ${event.availableSeats}</p>
              ${eventFeedbackBanner}
              ${actionBlock}
            </article>
          `;
            })
            .join("")}
        </div>`;

  return renderLayout({
    title: "Vitrine de Eventos",
    auth,
    body: `
      <h1>Eventos disponíveis</h1>
      ${topFeedbackBanner}
      ${content}
    `,
  });
}

export function renderOrganizerEventsList(
  events: EventRecord[],
  organizerName: string,
  auth?: AuthContext
): string {
  const rows =
    events.length === 0
      ? `<section class="panel"><p class="muted">Você ainda não cadastrou nenhum evento.</p></section>`
      : `<table>
          <thead>
            <tr>
              <th>Evento</th>
              <th>Estado</th>
              <th>Data e hora</th>
              <th>Local</th>
              <th>Preço</th>
              <th>Lotação</th>
              <th>Ações</th>
            </tr>
          </thead>
          <tbody>
            ${events
              .map(
                (event) => `
              <tr>
                <td>${escapeHtml(event.name)}</td>
                <td>${renderStatusBadge(event.status)}</td>
                <td>${escapeHtml(formatStartsAtForDisplay(event.startsAt))}</td>
                <td>${escapeHtml(event.location)}</td>
                <td>${escapeHtml(formatPriceCents(event.priceCents))}</td>
                <td>${event.occupiedSeats} / ${event.capacity}</td>
                <td><a href="/organizer/events/${escapeHtml(event.id)}">Gerenciar</a></td>
              </tr>
            `
              )
              .join("")}
          </tbody>
        </table>`;

  return renderLayout({
    title: "Meus Eventos",
    auth,
    body: `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:1rem;margin-bottom:1.25rem;">
        <div>
          <h1 style="margin:0;">Área do Organizador</h1>
          <p class="muted" style="margin:0.25rem 0 0;">Organizador: ${escapeHtml(organizerName)}</p>
        </div>
        <a class="btn" href="/organizer/events/new">Novo evento</a>
      </div>
      ${rows}
    `,
  });
}

export function renderNewEventPage(options?: {
  values?: EventFormValues;
  errors?: string[];
  auth?: AuthContext;
}): string {
  const values = options?.values ?? {};

  return renderLayout({
    title: "Novo Evento",
    auth: options?.auth,
    body: `
      <h1>Criar novo evento</h1>
      <p><a href="/organizer/events">&larr; Voltar para meus eventos</a></p>
      <section class="panel">
        ${renderValidationErrors(options?.errors)}
        <form method="POST" action="/organizer/events">
          <div class="field">
            <label for="name">Nome do evento</label>
            <input id="name" name="name" type="text" required value="${escapeHtml(values.name ?? "")}" />
          </div>
          <div class="field">
            <label for="startsAt">Data e hora de início</label>
            <input id="startsAt" name="startsAt" type="datetime-local" required value="${escapeHtml(values.startsAt ?? "")}" />
          </div>
          <div class="field">
            <label for="location">Local</label>
            <input id="location" name="location" type="text" required value="${escapeHtml(values.location ?? "")}" />
          </div>
          <div class="field">
            <label for="capacity">Lotação</label>
            <input id="capacity" name="capacity" type="number" min="1" step="1" required value="${escapeHtml(values.capacity ?? "")}" />
          </div>
          <div class="field">
            <label for="price">Preço (R$)</label>
            <input id="price" name="price" type="text" placeholder="100,00" required value="${escapeHtml(values.price ?? "")}" />
          </div>
          <button type="submit">Criar rascunho</button>
        </form>
      </section>
    `,
  });
}

export function renderEventManagePage(
  event: EventRecord,
  options?: {
    editValues?: EventFormValues;
    errors?: string[];
    actionError?: string;
    auth?: AuthContext;
    panel?: EventPanelMetrics;
  }
): string {
  const safeId = escapeHtml(event.id);
  const editValues: EventFormValues = options?.editValues ?? {
    name: event.name,
    startsAt: formatStartsAtForInput(event.startsAt),
    location: event.location,
    capacity: String(event.capacity),
    price: formatPriceForInput(event.priceCents),
  };

  const actionErrorBanner = options?.actionError
    ? `<div class="errors" role="alert">${escapeHtml(options.actionError)}</div>`
    : "";

  const publishSection =
    event.status === "draft"
      ? `
      <section id="event-publish" class="panel">
        <h2>Publicação</h2>
        <p>Este evento está em rascunho e ainda não aparece na vitrine pública.</p>
        <form method="POST" action="/organizer/events/${safeId}/publish">
          <button type="submit" class="success">Publicar evento</button>
        </form>
      </section>
    `
      : "";

  const editSection =
    event.status === "cancelled"
      ? `
      <section id="event-edit" class="panel">
        <h2>Edição do evento</h2>
        <p class="notice">Evento cancelado não pode ser editado nem republicado.</p>
      </section>
    `
      : `
      <section id="event-edit" class="panel">
        <h2>Edição do evento</h2>
        ${renderValidationErrors(options?.errors)}
        <form method="POST" action="/organizer/events/${safeId}/edit">
          <div class="field">
            <label for="edit-name">Nome do evento</label>
            <input id="edit-name" name="name" type="text" required value="${escapeHtml(editValues.name ?? "")}" />
          </div>
          <div class="field">
            <label for="edit-startsAt">Data e hora de início</label>
            <input id="edit-startsAt" name="startsAt" type="datetime-local" required value="${escapeHtml(editValues.startsAt ?? "")}" />
          </div>
          <div class="field">
            <label for="edit-location">Local</label>
            <input id="edit-location" name="location" type="text" required value="${escapeHtml(editValues.location ?? "")}" />
          </div>
          <div class="field">
            <label for="edit-capacity">Lotação (mínimo atual: ${Math.max(1, event.occupiedSeats)})</label>
            <input id="edit-capacity" name="capacity" type="number" min="${Math.max(1, event.occupiedSeats)}" step="1" required value="${escapeHtml(editValues.capacity ?? "")}" />
          </div>
          <div class="field">
            <label for="edit-price">Preço (R$)</label>
            <input id="edit-price" name="price" type="text" required value="${escapeHtml(editValues.price ?? "")}" />
          </div>
          <button type="submit">Salvar alterações</button>
        </form>
      </section>
    `;

  const cancelSection =
    event.status === "published"
      ? `
      <section id="event-cancel" class="panel">
        <h2>Cancelamento</h2>
        <p>O cancelamento é irreversível. O evento sairá da vitrine e não poderá ser editado nem republicado.</p>
        <form method="POST" action="/organizer/events/${safeId}/cancel">
          <button type="submit" class="danger">Cancelar evento</button>
        </form>
      </section>
    `
      : event.status === "cancelled"
        ? `
      <section id="event-cancel" class="panel">
        <h2>Cancelamento</h2>
        <p class="notice"><strong>Evento cancelado</strong> — esta ação é irreversível.</p>
      </section>
    `
        : `
      <section id="event-cancel" class="panel">
        <h2>Cancelamento</h2>
        <p class="muted">Apenas eventos publicados podem ser cancelados.</p>
      </section>
    `;

  const panel: EventPanelMetrics = options?.panel ?? {
    confirmed: 0,
    pending: 0,
    checkIns: 0,
    availableSeats: event.availableSeats,
    revenueCents: 0,
    revenueFormatted: formatPriceCents(0),
    refunded: 0,
  };

  const panelSection = renderEventPanelSection(panel);

  const checkinSection =
    event.status === "cancelled"
      ? `
      <section id="event-checkin" class="panel">
        <h2>Check-in</h2>
        <p class="notice">Evento cancelado</p>
      </section>
    `
      : `
      <section id="event-checkin" class="panel">
        <h2>Check-in</h2>
        <p class="muted">O módulo de validação de códigos de check-in será habilitado nesta seção.</p>
      </section>
    `;

  return renderLayout({
    title: `Gestão: ${event.name}`,
    auth: options?.auth,
    body: `
      <p><a href="/organizer/events">&larr; Voltar para meus eventos</a></p>
      ${actionErrorBanner}
      <section id="event-summary" class="panel">
        <h1>${escapeHtml(event.name)}</h1>
        <p><strong>ID:</strong> <code>${safeId}</code></p>
        <p><strong>Estado:</strong> ${renderStatusBadge(event.status)}</p>
        <p><strong>Data e hora:</strong> ${escapeHtml(formatStartsAtForDisplay(event.startsAt))}</p>
        <p><strong>Local:</strong> ${escapeHtml(event.location)}</p>
        <p><strong>Lotação:</strong> ${event.capacity}</p>
        <p><strong>Vagas ocupadas:</strong> ${event.occupiedSeats}</p>
        <p><strong>Vagas disponíveis:</strong> ${event.availableSeats}</p>
        <p><strong>Preço:</strong> ${escapeHtml(formatPriceCents(event.priceCents))}</p>
      </section>
      ${publishSection}
      ${editSection}
      ${cancelSection}
      ${panelSection}
      ${checkinSection}
    `,
  });
}

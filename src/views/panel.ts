import type { EventPanelMetrics } from "../services/panel";
import { escapeHtml } from "./layout";

export function renderEventPanelSection(panel: EventPanelMetrics): string {
  return `
    <section id="event-panel" class="panel" aria-labelledby="event-panel-title">
      <h2 id="event-panel-title">Painel do evento</h2>
      <dl class="panel-metrics">
        <div class="metric-card" data-metric="confirmed" data-value="${panel.confirmed}">
          <dt>Confirmados</dt>
          <dd>${panel.confirmed}</dd>
        </div>
        <div class="metric-card" data-metric="pending" data-value="${panel.pending}">
          <dt>Pendentes</dt>
          <dd>${panel.pending}</dd>
        </div>
        <div class="metric-card" data-metric="checkins" data-value="${panel.checkIns}">
          <dt>Check-ins</dt>
          <dd>${panel.checkIns}</dd>
        </div>
        <div class="metric-card" data-metric="available-seats" data-value="${panel.availableSeats}">
          <dt>Vagas disponíveis</dt>
          <dd>${panel.availableSeats}</dd>
        </div>
        <div class="metric-card" data-metric="revenue" data-value="${panel.revenueCents}">
          <dt>Receita</dt>
          <dd>${escapeHtml(panel.revenueFormatted)}</dd>
        </div>
        <div class="metric-card" data-metric="refunded" data-value="${panel.refunded}">
          <dt>Estornados</dt>
          <dd>${panel.refunded}</dd>
        </div>
      </dl>
    </section>
  `;
}

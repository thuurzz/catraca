import { CHECKIN_MESSAGES, CheckInOutcome } from "../services/checkin";
import { EventRecord } from "../services/events";
import { escapeHtml } from "./layout";

export interface CheckInViewFeedback {
  outcome: CheckInOutcome;
  allowed: boolean;
  message: string;
  code: string;
}

export function renderCheckInSection(
  event: EventRecord,
  feedback?: CheckInViewFeedback
): string {
  const safeId = escapeHtml(event.id);

  if (event.status === "cancelled") {
    if (feedback) {
      return `
      <section id="event-checkin" class="panel">
        <h2>Check-in</h2>
        <p class="notice checkin-result" role="alert" data-checkin-outcome="${escapeHtml(feedback.outcome)}">${escapeHtml(feedback.message)}</p>
      </section>
    `;
    }

    const cancelledMessage = CHECKIN_MESSAGES.event_cancelled;
    return `
      <section id="event-checkin" class="panel">
        <h2>Check-in</h2>
        <p class="notice" data-checkin-message="${escapeHtml(cancelledMessage)}">${escapeHtml(cancelledMessage)}</p>
      </section>
    `;
  }

  const feedbackBanner = feedback
    ? feedback.allowed
      ? `<p class="checkin-result checkin-allowed" role="status" data-checkin-outcome="${escapeHtml(feedback.outcome)}" style="background:#f0fdf4;border:1px solid #bbf7d0;color:var(--success);border-radius:6px;padding:0.75rem 1rem;margin-bottom:1rem;font-weight:600;">${escapeHtml(feedback.message)}</p>`
      : `<div class="errors checkin-result checkin-denied" role="alert" data-checkin-outcome="${escapeHtml(feedback.outcome)}">${escapeHtml(feedback.message)}</div>`
    : "";

  const inputValue = feedback && !feedback.allowed ? feedback.code : "";

  return `
      <section id="event-checkin" class="panel">
        <h2>Check-in</h2>
        ${feedbackBanner}
        <form method="POST" action="/organizer/events/${safeId}/check-in" class="checkin-form">
          <div class="field">
            <label for="checkin-code">Código do ingresso</label>
            <input
              id="checkin-code"
              name="code"
              type="text"
              autocomplete="off"
              placeholder="Ex.: K7Q2M9XA"
              required
              value="${escapeHtml(inputValue)}"
            />
          </div>
          <button type="submit">Validar check-in</button>
        </form>
      </section>
    `;
}

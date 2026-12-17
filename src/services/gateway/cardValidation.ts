import type { CardValidationErrorCode, CardValidationResult } from "./types";

export const CARD_NUMBER_REGEX = /^\d{16}$/;

const INVALID_CARD_MESSAGE =
  "Número de cartão inválido: informe exatamente 16 dígitos numéricos.";

export class InvalidCardNumberError extends Error {
  public readonly code: CardValidationErrorCode = "invalid_card_number";

  constructor(message = INVALID_CARD_MESSAGE) {
    super(message);
    this.name = "InvalidCardNumberError";
  }
}

export function isValidCardNumber(cardNumber: unknown): cardNumber is string {
  return typeof cardNumber === "string" && CARD_NUMBER_REGEX.test(cardNumber);
}

export function validateCardNumber(cardNumber: unknown): CardValidationResult {
  if (isValidCardNumber(cardNumber)) {
    return {
      valid: true,
      cardNumber,
      last4: cardNumber.slice(-4),
    };
  }

  return {
    valid: false,
    code: "invalid_card_number",
    message: INVALID_CARD_MESSAGE,
  };
}

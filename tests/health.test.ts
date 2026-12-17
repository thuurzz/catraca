import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app";

describe("GET /health", () => {
  const app = buildApp({ logger: false });

  afterAll(async () => {
    await app.close();
  });

  it("retorna HTTP 200 com { ok: true }", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/health",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
  });
});

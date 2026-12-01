import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../../src/api/app.js";

const app = createApp();

describe("app factory", () => {
  it("serves /health without binding a port", async () => {
    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.env).toBe("test");
  });

  it("returns a JSON error envelope with a requestId for unknown routes", async () => {
    const res = await request(app).get("/definitely-not-a-route");

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOT_FOUND");
    expect(res.body.requestId).toEqual(expect.any(String));
  });

  it("echoes a caller-supplied x-request-id so logs can be correlated end to end", async () => {
    const res = await request(app).get("/nope").set("x-request-id", "trace-me-123");

    expect(res.body.requestId).toBe("trace-me-123");
  });

  it("allows the configured web origin through CORS", async () => {
    const res = await request(app).get("/health").set("Origin", "http://localhost:5173");

    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
  });

  it("does not advertise the server framework", async () => {
    const res = await request(app).get("/health");

    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});

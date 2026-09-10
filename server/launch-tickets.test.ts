import { describe, expect, it } from "vitest";
import { LAUNCH_TICKET_TTL_MS, LaunchTickets } from "./launch-tickets";

describe("launch tickets", () => {
  it("preserves the directory and consumes each capability exactly once", () => {
    const tickets = new LaunchTickets(() => 100);
    const issued = tickets.issue("/tmp/project with spaces");
    expect(issued.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(issued.expiresAt).toBe(100 + 300_000);
    expect(tickets.consume(issued.ticket)).toBe("/tmp/project with spaces");
    expect(tickets.consume(issued.ticket)).toBeUndefined();
  });

  it("rejects expired and malformed tickets without consuming another ticket", () => {
    let now = 0;
    const tickets = new LaunchTickets(() => now);
    const issued = tickets.issue("/tmp");
    for (const invalid of [undefined, null, {}, "", "a".repeat(43)]) {
      expect(tickets.consume(invalid)).toBeUndefined();
    }
    now = LAUNCH_TICKET_TTL_MS;
    expect(tickets.consume(issued.ticket)).toBeUndefined();
    now = 0;
    expect(tickets.consume(issued.ticket)).toBeUndefined();
  });

  it("bounds outstanding capabilities and reclaims expired capacity", () => {
    let now = 0;
    const tickets = new LaunchTickets(() => now);
    const issued = Array.from({ length: 128 }, () => tickets.issue("/tmp"));
    expect(new Set(issued.map(({ ticket }) => ticket)).size).toBe(128);
    expect(() => tickets.issue("/tmp")).toThrow("Too many");
    expect(tickets.consume(issued[0]!.ticket)).toBe("/tmp");
    expect(() => tickets.issue("/tmp")).not.toThrow();
    now = LAUNCH_TICKET_TTL_MS;
    expect(() => tickets.issue("/tmp")).not.toThrow();
  });

  it.each([0, -1, NaN, Infinity, 1.5])("rejects lifetime %s", (ttl) => {
    expect(() => new LaunchTickets(Date.now, ttl)).toThrow("Invalid");
  });
});

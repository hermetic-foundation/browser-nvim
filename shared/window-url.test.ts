import { describe, expect, it } from "vitest";
import { windowUrl } from "./window-url";

describe("window-local browser zoom addresses", () => {
  it("assigns independent loopback hosts while preserving credentials and routing", () => {
    const original = "http://127.0.0.1:4173/editor?session=example#token=secret";
    const first = new URL(windowUrl(original));
    const second = new URL(windowUrl(first.href));
    expect(first.hostname).toMatch(/^browser-nvim-[a-f0-9]{32}\.localhost$/);
    expect(second.hostname).not.toBe(first.hostname);
    expect(first.port).toBe("4173");
    expect(first.pathname + first.search + first.hash).toBe("/editor?session=example#token=secret");
  });
  it("does not rewrite remote deployments or lookalike hosts", () => {
    for (const address of ["https://terminal.example/", "http://localhost.evil.example/", "http://192.168.1.2:3000/"]) {
      expect(windowUrl(address)).toBe(address);
    }
  });
});

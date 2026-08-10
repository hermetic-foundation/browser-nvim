import { describe, expect, it } from "vitest";

import { APP_NAME, DEFAULT_HOST, DEFAULT_PORT } from "./constants";

describe("application defaults", () => {
  it("binds the local UI to loopback", () => {
    expect({ name: APP_NAME, host: DEFAULT_HOST, port: DEFAULT_PORT }).toEqual({
      name: "browser.nvim",
      host: "127.0.0.1",
      port: 4173,
    });
  });
});


import { expect, test } from "@playwright/test";

test("serves only frontend preferences without caching or allowing writes", async ({ request }) => {
  const response = await request.get("/api/config");
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toContain("no-store");
  expect(await response.json()).toEqual({ keyboard: { passthroughKey: "Ctrl+Shift+Space" } });
  expect((await request.post("/api/config", { data: { keyboard: { passthroughKey: "Ctrl+Y" } } })).status()).toBe(405);
  expect(await (await request.get("/api/config")).json()).toEqual(await response.json());
});

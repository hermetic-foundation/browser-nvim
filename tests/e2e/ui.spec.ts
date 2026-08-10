import { expect, test, type APIRequestContext } from "@playwright/test";

interface UiDiagnostics {
  readonly attached: boolean;
  readonly bufferLines: readonly string[];
  readonly uis: readonly Record<string, unknown>[];
}

async function sessions(request: APIRequestContext): Promise<UiDiagnostics[]> {
  const response = await request.get("/api/test/sessions");
  expect(response.ok()).toBe(true);
  return response.json() as Promise<UiDiagnostics[]>;
}

async function activeSessionCount(request: APIRequestContext): Promise<number> {
  const response = await request.get("/api/health");
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as { readonly sessions: number };
  return body.sessions;
}

test("renders and controls Neovim through the browser UI", async ({ context, page, request }) => {
  await page.goto("/");

  const status = page.locator("#session-status");
  const input = page.getByTestId("nvim-input");
  const mirror = page.getByTestId("screen-reader-grid");
  await expect(status).toHaveAttribute("data-state", "ready");
  await expect(page.locator("#connection-overlay")).toBeHidden();
  await expect.poll(() => mirror.textContent()).toContain("[No Name]");
  await expect(input).toBeFocused();

  const canvasSize = await page.getByTestId("nvim-grid").evaluate((canvas: HTMLCanvasElement) => ({
    width: canvas.width,
    height: canvas.height,
  }));
  expect(canvasSize.width).toBeGreaterThan(100);
  expect(canvasSize.height).toBeGreaterThan(100);

  await input.focus();
  await page.keyboard.press("i");
  await expect(page.locator("#mode-label")).toHaveText("INSERT");
  await page.keyboard.insertText("Hello from browser λ界");
  await page.keyboard.type("<>");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Escape");

  await expect.poll(() => mirror.textContent()).toContain("Hello from browser λ界<");
  await expect
    .poll(async () => (await sessions(request)).find((session) => session.bufferLines[0]?.startsWith("Hello"))?.bufferLines[0])
    .toBe("Hello from browser λ界<");

  await page.keyboard.press("o");
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: "http://127.0.0.1:4173" });
  await page.evaluate(() => navigator.clipboard.writeText("pasted α\nsecond line"));
  await page.keyboard.press("Control+v");
  await page.keyboard.press("Escape");

  await expect
    .poll(async () => (await sessions(request)).find((session) => session.bufferLines.includes("second line"))?.bufferLines)
    .toEqual(["Hello from browser λ界<", "pasted α", "second line"]);
  await expect.poll(() => mirror.textContent()).toContain("second line");

  await page.keyboard.type(":set mouse=a");
  await page.keyboard.press("Enter");
  const canvas = page.getByTestId("nvim-grid");
  await expect(canvas).toHaveAttribute("data-mouse", "enabled");
  const bounds = await canvas.boundingBox();
  expect(bounds).not.toBeNull();
  await page.mouse.click((bounds?.x ?? 0) + 45, (bounds?.y ?? 0) + 30);
  await expect(input).toBeFocused();
  await page.keyboard.press("I");
  await page.keyboard.insertText("mouse ");
  await page.keyboard.press("Escape");
  await expect
    .poll(async () => (await sessions(request)).find((session) => session.bufferLines.includes("mouse pasted α"))?.bufferLines[1])
    .toBe("mouse pasted α");

  await page.keyboard.press("o");
  await input.evaluate((element: HTMLTextAreaElement) => {
    element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "漢" }));
    element.dispatchEvent(
      new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: false,
        data: "漢",
        inputType: "insertCompositionText",
      }),
    );
    element.value = "漢";
    element.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        data: "漢",
        inputType: "insertCompositionText",
      }),
    );
  });
  await page.keyboard.press("Escape");
  await expect
    .poll(
      async () =>
        (await sessions(request)).find((session) => session.bufferLines.some((line) => line.includes("漢")))?.bufferLines,
    )
    .toEqual(["Hello from browser λ界<", "mouse pasted α", "漢", "second line"]);

  const initialSize = await page.locator("#size-label").textContent();
  await page.setViewportSize({ width: 930, height: 560 });
  await expect.poll(() => page.locator("#size-label").textContent()).not.toBe(initialSize);
  const resizedLabel = await page.locator("#size-label").textContent();
  const match = resizedLabel?.match(/(\d+) × (\d+)/);
  expect(match).not.toBeNull();
  const expectedWidth = Number(match?.[1]);
  const expectedHeight = Number(match?.[2]);
  await expect
    .poll(async () => {
      const active = (await sessions(request)).find((session) => session.bufferLines.includes("漢"));
      return [active?.uis[0]?.width, active?.uis[0]?.height];
    })
    .toEqual([expectedWidth, expectedHeight]);

  await page.close();
  await expect.poll(() => activeSessionCount(request)).toBe(0);
});

test("paints both cells of a wide glyph on the canvas", async ({ page }) => {
  await page.goto("/");
  const input = page.getByTestId("nvim-input");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");

  await page.keyboard.type(":highlight Normal guifg=#ffffff guibg=#000000");
  await page.keyboard.press("Enter");
  await page.keyboard.press("i");
  await page.keyboard.insertText("界");
  await page.keyboard.press("Escape");
  await page.keyboard.press("o");
  await page.keyboard.press("Escape");
  await expect.poll(() => page.getByTestId("screen-reader-grid").textContent()).toContain("界");

  const paintedPixels = await page.getByTestId("nvim-grid").evaluate((canvas: HTMLCanvasElement) => {
    const context = canvas.getContext("2d");
    if (context === null) {
      return 0;
    }
    const bounds = canvas.getBoundingClientRect();
    const ratio = canvas.width / bounds.width;
    context.font = '14px ui-monospace, "Cascadia Code", "SFMono-Regular", Consolas, monospace';
    const cellWidth = context.measureText("M").width;
    const pixels = context.getImageData(
      Math.floor(cellWidth * ratio),
      0,
      Math.max(1, Math.ceil(cellWidth * ratio)),
      Math.max(1, Math.ceil(20 * ratio)),
    ).data;
    let count = 0;
    for (let index = 0; index < pixels.length; index += 4) {
      if ((pixels[index] ?? 0) > 20 || (pixels[index + 1] ?? 0) > 20 || (pixels[index + 2] ?? 0) > 20) {
        count += 1;
      }
    }
    return count;
  });
  expect(paintedPixels).toBeGreaterThan(0);
  await expect(input).toBeFocused();
});

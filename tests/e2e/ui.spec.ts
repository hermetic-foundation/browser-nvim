import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

interface UiDiagnostics {
  readonly attached: boolean;
  readonly bufferLines: readonly string[];
  readonly uis: readonly Record<string, unknown>[];
}

interface RedrawProtocolTrace {
  readonly messageCount: number;
  readonly semanticDeltas: readonly number[];
  readonly gridScrollObserved: boolean;
}

interface SemanticMoveResult {
  readonly moves: number;
  readonly trace: RedrawProtocolTrace;
}

type RedrawTraceWindow = Window & {
  browserNvimRedrawTrace?: unknown[][];
};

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

async function populateScrollableBuffer(page: Page): Promise<void> {
  await page.keyboard.press(":");
  await page.keyboard.insertText("call setline(1, map(range(1, 200), 'printf(\"line %03d\", v:val)'))");
  await page.keyboard.press("Enter");
  await page.keyboard.press("g");
  await page.keyboard.press("g");
  await expect.poll(() => page.getByTestId("screen-reader-grid").textContent()).toMatch(/^line 001/);
  await expect(page.getByTestId("nvim-scroll-layer")).toHaveAttribute("data-scroll-state", "idle");
}

async function installRedrawTrace(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    class TracedWebSocket extends NativeWebSocket {
      public constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols ?? []);
        this.addEventListener("message", (event) => {
          try {
            const message = JSON.parse(String(event.data)) as { readonly events?: unknown; readonly type?: unknown };
            if (message.type === "redraw" && Array.isArray(message.events)) {
              const runtime = window as RedrawTraceWindow;
              runtime.browserNvimRedrawTrace ??= [];
              runtime.browserNvimRedrawTrace.push(message.events);
            }
          } catch {
            // The application owns protocol validation; this trace is observation-only.
          }
        });
      }
    }

    Object.defineProperty(window, "WebSocket", {
      configurable: true,
      value: TracedWebSocket,
      writable: true,
    });
    (window as RedrawTraceWindow).browserNvimRedrawTrace = [];
  });
}

async function clearRedrawTrace(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as RedrawTraceWindow).browserNvimRedrawTrace = [];
  });
}

async function readRedrawTrace(page: Page): Promise<RedrawProtocolTrace> {
  return page.evaluate(() => {
    const messages = (window as RedrawTraceWindow).browserNvimRedrawTrace ?? [];
    const semanticDeltas: number[] = [];
    let gridScrollObserved = false;

    for (const events of messages) {
      const hasGridScroll = events.some((event) => Array.isArray(event) && event[0] === "grid_scroll");
      gridScrollObserved ||= hasGridScroll;
      for (const event of events) {
        if (!Array.isArray(event) || event[0] !== "win_viewport") {
          continue;
        }
        for (let index = 1; index < event.length; index += 1) {
          const parameters = event[index];
          const delta = Array.isArray(parameters) ? parameters[7] : undefined;
          if (typeof delta === "number" && Number.isInteger(delta) && delta !== 0) {
            semanticDeltas.push(delta);
          }
        }
      }
    }

    return { messageCount: messages.length, semanticDeltas, gridScrollObserved };
  });
}

async function moveUntilSemanticScroll(
  page: Page,
  key: "ArrowDown" | "ArrowUp",
  maximumMoves: number,
): Promise<SemanticMoveResult> {
  for (let move = 0; move < maximumMoves; move += 1) {
    await clearRedrawTrace(page);
    await page.keyboard.press(key);
    await expect.poll(async () => (await readRedrawTrace(page)).messageCount).toBeGreaterThan(0);
    await page.clock.runFor(20);
    const trace = await readRedrawTrace(page);
    if (trace.semanticDeltas.length > 0) {
      return { moves: move + 1, trace };
    }
  }
  throw new Error(`Neovim did not report a semantic viewport scroll after ${String(maximumMoves)} ${key} inputs`);
}

async function firstVisibleBufferLine(page: Page): Promise<number> {
  const text = await page.getByTestId("screen-reader-grid").textContent();
  const line = text?.match(/line (\d{3})/)?.[1];
  if (line === undefined) {
    throw new Error("The accessibility mirror has no visible buffer line");
  }
  return Number(line);
}

async function runNvimCommand(page: Page, command: string, marker: string): Promise<void> {
  const mirror = page.getByTestId("screen-reader-grid");
  await page.keyboard.press(":");
  await page.keyboard.insertText(command);
  await expect.poll(() => mirror.textContent()).toContain(marker);
  await page.getByTestId("nvim-input").focus();
  await page.keyboard.press("Enter");
  await page.clock.runFor(20);
}

async function scrollLayerPixels(page: Page): Promise<{
  readonly frameCount: number;
  readonly hash: number;
  readonly nonTransparentPixels: number;
  readonly offset: number;
}> {
  return page.getByTestId("nvim-scroll-layer").evaluate((canvas: HTMLCanvasElement) => {
    const context = canvas.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D rendering is unavailable");
    }
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let hash = 2_166_136_261;
    let nonTransparentPixels = 0;
    for (let index = 0; index < pixels.length; index += 4) {
      const alpha = pixels[index + 3] ?? 0;
      if (alpha !== 0) {
        nonTransparentPixels += 1;
      }
      hash ^= pixels[index] ?? 0;
      hash = Math.imul(hash, 16_777_619);
      hash ^= pixels[index + 1] ?? 0;
      hash = Math.imul(hash, 16_777_619);
      hash ^= pixels[index + 2] ?? 0;
      hash = Math.imul(hash, 16_777_619);
      hash ^= alpha;
      hash = Math.imul(hash, 16_777_619);
    }
    return {
      frameCount: Number(canvas.dataset.scrollFrameCount ?? "0"),
      hash: hash >>> 0,
      nonTransparentPixels,
      offset: Number(canvas.dataset.scrollOffset ?? "0"),
    };
  });
}

async function magentaBand(page: Page, testId: "nvim-grid" | "nvim-scroll-layer"): Promise<{
  readonly count: number;
  readonly minY: number | null;
  readonly maxY: number | null;
  readonly pixelRatio: number;
}> {
  return page.getByTestId(testId).evaluate((canvas: HTMLCanvasElement) => {
    const context = canvas.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D rendering is unavailable");
    }
    const bounds = canvas.getBoundingClientRect();
    const pixelRatio = canvas.width / bounds.width;
    const scanWidth = Math.min(canvas.width, Math.ceil(100 * pixelRatio));
    const pixels = context.getImageData(0, 0, scanWidth, canvas.height).data;
    let count = 0;
    let minY: number | null = null;
    let maxY: number | null = null;
    for (let y = 0; y < canvas.height; y += 1) {
      for (let x = 0; x < scanWidth; x += 1) {
        const index = (y * scanWidth + x) * 4;
        if ((pixels[index] ?? 0) > 240 && (pixels[index + 1] ?? 0) < 20 && (pixels[index + 2] ?? 0) > 240) {
          count += 1;
          minY ??= y;
          maxY = y;
        }
      }
    }
    return { count, minY, maxY, pixelRatio };
  });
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
  await page.keyboard.type(":highlight WideGlyph guifg=#ffffff guibg=#ff0000");
  await page.keyboard.press("Enter");
  await page.keyboard.type(":match WideGlyph /界/");
  await page.keyboard.press("Enter");
  await page.keyboard.press("o");
  await page.keyboard.press("Escape");
  await expect.poll(() => page.getByTestId("screen-reader-grid").textContent()).toContain("界");

  await expect
    .poll(() =>
      page.getByTestId("nvim-grid").evaluate((canvas: HTMLCanvasElement) => {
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
          if ((pixels[index] ?? 0) > 180 && (pixels[index + 1] ?? 0) < 80 && (pixels[index + 2] ?? 0) < 80) {
            count += 1;
          }
        }
        return count;
      }),
    )
    .toBeGreaterThan(0);
  await expect(input).toBeFocused();
});

test("animates a real Neovim grid scroll with deterministic spring frames", async ({ page }) => {
  await page.clock.install();
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);
  await runNvimCommand(page, "highlight ScrollProbe guifg=#00ff00 guibg=#ff00ff", "ScrollProbe");
  await runNvimCommand(
    page,
    "lua local ns=vim.api.nvim_create_namespace('scroll-probe'); vim.api.nvim_buf_set_extmark(0,ns,29,0,{line_hl_group='ScrollProbe'})",
    "scroll-probe",
  );
  await expect.poll(async () => (await magentaBand(page, "nvim-grid")).count).toBe(0);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  const mirror = page.getByTestId("screen-reader-grid");
  const animationCount = Number((await scrollLayer.getAttribute("data-scroll-animation-count")) ?? "0");
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  await page.keyboard.press("1");
  await page.keyboard.press("0");
  await page.keyboard.press("Control+e");
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");

  await page.clock.runFor(20);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(animationCount + 1));
  const firstFrame = await scrollLayerPixels(page);
  expect(firstFrame.offset).toBeLessThanOrEqual(0);
  expect(firstFrame.offset).toBeGreaterThan(-10);
  expect(firstFrame.nonTransparentPixels).toBeGreaterThan(0);
  const firstCursorOffset = Number(await scrollLayer.getAttribute("data-scroll-cursor-offset"));
  expect(firstCursorOffset).toBeGreaterThan(8);
  expect(firstCursorOffset).toBeLessThanOrEqual(10);
  await expect(page.getByTestId("nvim-cursor-layer")).toHaveAttribute("style", /translateY/);
  await expect.poll(() => mirror.textContent()).toMatch(/^line 011/);

  await page.clock.runFor(100);
  const intermediateFrame = await scrollLayerPixels(page);
  expect(intermediateFrame.frameCount).toBeGreaterThan(1);
  expect(intermediateFrame.offset).toBeLessThan(0);
  expect(intermediateFrame.offset).toBeGreaterThan(-10);
  expect(intermediateFrame.nonTransparentPixels).toBeGreaterThan(0);
  expect(intermediateFrame.hash).not.toBe(firstFrame.hash);
  const firstProbeBand = await magentaBand(page, "nvim-scroll-layer");
  expect(firstProbeBand.count).toBeGreaterThan(100);
  expect(firstProbeBand.minY).not.toBeNull();
  const expectedProbeY = Math.round((29 + intermediateFrame.offset) * 20 * firstProbeBand.pixelRatio);
  expect(Math.abs((firstProbeBand.minY ?? 0) - expectedProbeY)).toBeLessThanOrEqual(2);

  await page.clock.runFor(16);
  const secondProbeBand = await magentaBand(page, "nvim-scroll-layer");
  expect(secondProbeBand.count).toBeGreaterThan(100);
  expect(secondProbeBand.minY).not.toBeNull();
  const probeTravel = (firstProbeBand.minY ?? 0) - (secondProbeBand.minY ?? 0);
  expect(probeTravel).toBeGreaterThan(0);
  expect(probeTravel).toBeLessThan(20 * secondProbeBand.pixelRatio);

  await page.clock.runFor(1_200);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  await expect(scrollLayer).toBeHidden();
  expect(Number((await scrollLayer.getAttribute("data-last-scroll-frame-count")) ?? "0")).toBeGreaterThan(2);
  await expect.poll(() => mirror.textContent()).toMatch(/^line 011/);
  const finalProbeBand = await magentaBand(page, "nvim-grid");
  expect(finalProbeBand.count).toBeGreaterThan(100);
  const expectedFinalProbeY = Math.round(19 * 20 * finalProbeBand.pixelRatio);
  expect(Math.abs((finalProbeBand.minY ?? 0) - expectedFinalProbeY)).toBeLessThanOrEqual(2);
});

test("starts cursor-follow scrolling before the cursor reaches the window edge", async ({ page }) => {
  await installRedrawTrace(page);
  await page.clock.install();
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);

  const size = await page.locator("#size-label").textContent();
  const rows = Number(size?.match(/× (\d+)/)?.[1]);
  expect(rows).toBeGreaterThan(10);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  const animationCount = Number((await scrollLayer.getAttribute("data-scroll-animation-count")) ?? "0");
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  const result = await moveUntilSemanticScroll(page, "ArrowDown", rows);
  expect(rows - result.moves).toBeGreaterThanOrEqual(5);
  expect(result.trace.semanticDeltas).toEqual([1]);
  expect(result.trace.gridScrollObserved).toBe(true);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(animationCount + 1));
  await expect.poll(() => page.getByTestId("screen-reader-grid").textContent()).toMatch(/^line 002/);
});

test("animates configured full-repaint cursor scrolling from semantic viewport deltas", async ({ page }) => {
  await installRedrawTrace(page);
  await page.clock.install();
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);
  await runNvimCommand(page, "set scrolloff=8 relativenumber cursorline", "cursorline");
  await page.keyboard.type("100Gzz");
  await page.clock.runFor(1_200);
  await expect(page.getByTestId("nvim-scroll-layer")).toHaveAttribute("data-scroll-state", "idle");
  await runNvimCommand(
    page,
    "lua local g=vim.api.nvim_create_augroup('browser-scroll-e2e',{clear=true}); vim.api.nvim_create_autocmd('CursorMoved',{group=g,callback=function() vim.wo.cursorlineopt='number'; vim.schedule(function() vim.wo.cursorlineopt='both' end) end})",
    "browser-scroll-e2e",
  );
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  const initialAnimationCount = Number((await scrollLayer.getAttribute("data-scroll-animation-count")) ?? "0");
  const topBeforeDown = await firstVisibleBufferLine(page);
  const downResult = await moveUntilSemanticScroll(page, "ArrowDown", 15);

  expect(downResult.trace.semanticDeltas).toEqual([1]);
  expect(downResult.trace.gridScrollObserved).toBe(false);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(scrollLayer).toHaveAttribute("data-last-scroll-row-delta", "1");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(initialAnimationCount + 1));
  expect(await firstVisibleBufferLine(page)).toBe(topBeforeDown + 1);
  await page.clock.runFor(20);
  const downwardFrame = await scrollLayerPixels(page);
  expect(downwardFrame.offset).toBeLessThan(0);
  expect(downwardFrame.offset).toBeGreaterThan(-1);

  await page.clock.runFor(100);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  expect((await scrollLayerPixels(page)).frameCount).toBeGreaterThan(1);
  await page.clock.runFor(1_200);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");

  const topBeforeUp = await firstVisibleBufferLine(page);
  const upResult = await moveUntilSemanticScroll(page, "ArrowUp", 20);
  expect(upResult.trace.semanticDeltas).toEqual([-1]);
  expect(upResult.trace.gridScrollObserved).toBe(false);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(scrollLayer).toHaveAttribute("data-last-scroll-row-delta", "-1");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(initialAnimationCount + 2));
  expect(await firstVisibleBufferLine(page)).toBe(topBeforeUp - 1);
  await page.clock.runFor(20);
  const upwardFrame = await scrollLayerPixels(page);
  expect(upwardFrame.offset).toBeGreaterThan(0);
  expect(upwardFrame.offset).toBeLessThan(1);
});

test("keeps the cursor synchronized across an interrupted Neovim scroll", async ({ page }) => {
  await page.clock.install();
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);
  await page.keyboard.type("100G");
  await page.keyboard.type("zz");

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  const cursorLayer = page.getByTestId("nvim-cursor-layer");
  const mirror = page.getByTestId("screen-reader-grid");
  await expect
    .poll(async () => Number((await mirror.textContent())?.match(/^line (\d+)/)?.[1]))
    .toBeGreaterThan(1);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  const firstLine = Number((await mirror.textContent())?.match(/^line (\d+)/)?.[1]);
  expect(firstLine).toBeGreaterThan(1);
  const animationCount = Number((await scrollLayer.getAttribute("data-scroll-animation-count")) ?? "0");
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  await page.keyboard.press("Control+e");
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
  await page.clock.runFor(20);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  const initialCursorOffset = Number(await scrollLayer.getAttribute("data-scroll-cursor-offset"));
  expect(initialCursorOffset).toBeGreaterThan(0.8);
  expect(initialCursorOffset).toBeLessThanOrEqual(1);
  await expect(cursorLayer).toHaveAttribute("style", /translateY/);

  await page.clock.runFor(100);
  const firstCursorOffset = Number(await scrollLayer.getAttribute("data-scroll-cursor-offset"));
  expect(firstCursorOffset).toBeGreaterThan(0);
  expect(firstCursorOffset).toBeLessThan(initialCursorOffset);

  await page.keyboard.press("Control+e");
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
  await page.clock.runFor(20);
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(animationCount + 2));
  const interruptedCursorOffset = Number(await scrollLayer.getAttribute("data-scroll-cursor-offset"));
  expect(interruptedCursorOffset).toBeGreaterThan(1);
  expect(interruptedCursorOffset).toBeLessThanOrEqual(2);

  await page.clock.runFor(1_200);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  await expect(cursorLayer).not.toHaveAttribute("style", /translateY/);
  await expect
    .poll(async () => Number((await mirror.textContent())?.match(/^line (\d+)/)?.[1]))
    .toBe(firstLine + 2);
});

test("honors reduced motion for real Neovim grid scrolls", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  const animationCount = await scrollLayer.getAttribute("data-scroll-animation-count");
  await page.keyboard.press("1");
  await page.keyboard.press("0");
  await page.keyboard.press("Control+e");

  await expect.poll(() => page.getByTestId("screen-reader-grid").textContent()).toMatch(/^line 011/);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", animationCount ?? "0");
  await expect(scrollLayer).toBeHidden();
});

test("snaps an in-flight scroll on reduced-motion changes and resize", async ({ page }) => {
  await page.clock.install();
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  const cursorLayer = page.getByTestId("nvim-cursor-layer");
  const mirror = page.getByTestId("screen-reader-grid");
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  await page.keyboard.press("Control+e");
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
  await page.clock.runFor(20);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(scrollLayer).toHaveAttribute("data-reduced-motion", "true");
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  await expect(scrollLayer).toBeHidden();
  await expect(cursorLayer).not.toHaveAttribute("style", /translateY/);
  await expect.poll(() => mirror.textContent()).toMatch(/^line 002/);

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(scrollLayer).toHaveAttribute("data-reduced-motion", "false");
  await page.keyboard.press("Control+e");
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
  await page.clock.runFor(20);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await page.setViewportSize({ width: 930, height: 560 });
  await expect
    .poll(async () => {
      await page.clock.runFor(20);
      return scrollLayer.getAttribute("data-scroll-state");
    })
    .toBe("idle");
  await expect(scrollLayer).toBeHidden();
  expect(Number((await scrollLayer.getAttribute("data-last-scroll-frame-count")) ?? "0")).toBeLessThan(10);
  await expect.poll(() => mirror.textContent()).toMatch(/^line 003/);
});

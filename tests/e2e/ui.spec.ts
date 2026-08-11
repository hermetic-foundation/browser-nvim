import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

interface UiDiagnostics {
  readonly attached: boolean;
  readonly bufferLines: readonly string[];
  readonly uis: readonly Record<string, unknown>[];
}

interface RedrawProtocolTrace {
  readonly messageCount: number;
  readonly semanticDeltas: readonly number[];
  readonly semanticRegions: readonly {
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
    readonly top: number;
  }[];
  readonly gridScrollObserved: boolean;
  readonly semanticGeometryBlocked: boolean;
  readonly semanticGeometryObserved: boolean;
  readonly stationaryRegionSets: readonly string[];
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
  await page.keyboard.insertText("enew! | call setline(1, map(range(1, 200), 'printf(\"line %03d\", v:val)'))");
  await page.keyboard.press("Enter");
  await page.keyboard.press("g");
  await page.keyboard.press("g");
  await expect.poll(() => page.getByTestId("screen-reader-grid").textContent()).toContain("line 001");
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
    const semanticRegions: Array<{ bottom: number; left: number; right: number; top: number }> = [];
    let gridScrollObserved = false;
    let semanticGeometryBlocked = false;
    let semanticGeometryObserved = false;
    const stationaryRegionSets: string[] = [];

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
            const geometryMarker =
              parameters?.[8] === "browser.nvim.viewport-geometry" ||
              parameters?.[8] === "browser.nvim.wheel-viewport-geometry";
            semanticDeltas.push(delta);
            semanticGeometryBlocked ||= parameters?.[8] === "browser.nvim.viewport-geometry-blocked";
            semanticGeometryObserved ||= parameters?.[8] === "browser.nvim.viewport-geometry";
            if (geometryMarker && Array.isArray(parameters[13])) {
              const [top, bottom, left, right] = parameters.slice(9, 13);
              if ([top, bottom, left, right].every((value) => typeof value === "number" && Number.isInteger(value))) {
                semanticRegions.push({
                  bottom: bottom as number,
                  left: left as number,
                  right: right as number,
                  top: top as number,
                });
              }
              stationaryRegionSets.push(JSON.stringify(parameters[13]));
            }
          }
        }
      }
    }

    return {
      messageCount: messages.length,
      semanticDeltas,
      semanticRegions,
      gridScrollObserved,
      semanticGeometryBlocked,
      semanticGeometryObserved,
      stationaryRegionSets,
    };
  });
}

async function moveUntilSemanticScroll(
  page: Page,
  key: "ArrowDown" | "ArrowUp" | "j" | "k",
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
  await page.getByTestId("nvim-input").focus();
  await page.keyboard.press(":");
  await page.keyboard.insertText(command);
  await expect.poll(() => mirror.textContent()).toContain(marker);
  await page.getByTestId("nvim-input").focus();
  await page.keyboard.press("Enter");
  await page.clock.runFor(20);
}

async function configureSyntheticFullRepaintScrolling(page: Page): Promise<void> {
  await runNvimCommand(
    page,
    "set scrolloff=8 relativenumber cursorline showtabline=2 laststatus=3 mouse=a mousescroll=ver:3,hor:6 winbar=%f",
    "winbar=%f",
  );
  await runNvimCommand(
    page,
    "lua local g=vim.api.nvim_create_augroup('browser-scroll-e2e',{clear=true}); vim.api.nvim_create_autocmd('CursorMoved',{group=g,callback=function() vim.wo.cursorlineopt='number'; vim.schedule(function() vim.wo.cursorlineopt='both' end) end})",
    "browser-scroll-e2e",
  );
  await runNvimCommand(
    page,
    "highlight WinBar guifg=#00ff00 guibg=#ff00ff | highlight StatusLine guifg=#00ff00 guibg=#ff00ff",
    "guibg=#ff00ff",
  );
}

async function pointAtGridCenter(page: Page, horizontalRatio = 0.5): Promise<void> {
  const bounds = await page.getByTestId("nvim-grid").boundingBox();
  expect(bounds).not.toBeNull();
  await page.mouse.move(
    (bounds?.x ?? 0) + (bounds?.width ?? 0) * horizontalRatio,
    (bounds?.y ?? 0) + (bounds?.height ?? 0) / 2,
  );
}

async function scrollLayerPixels(page: Page): Promise<{
  readonly frameCount: number;
  readonly hash: number;
  readonly nonTransparentPixels: number;
  readonly offset: number;
  readonly translationY: number;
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
      translationY: Number(canvas.dataset.scrollTranslationY ?? "0"),
    };
  });
}

async function lineScrollSnapshot(page: Page): Promise<{
  readonly animationCount: number;
  readonly frameCount: number;
  readonly lastFrameCount: number;
  readonly positions: Readonly<Record<string, number>>;
}> {
  return page.getByTestId("nvim-grid").evaluate((canvas: HTMLCanvasElement) => ({
    animationCount: Number(canvas.dataset.lineScrollAnimationCount ?? "0"),
    frameCount: Number(canvas.dataset.lineScrollFrameCount ?? "0"),
    lastFrameCount: Number(canvas.dataset.lastLineScrollFrameCount ?? "0"),
    positions: JSON.parse(canvas.dataset.lineScrollPositions ?? "{}") as Record<string, number>,
  }));
}

async function internalTransparentScrollRows(page: Page): Promise<number> {
  return page.getByTestId("nvim-scroll-layer").evaluate((canvas: HTMLCanvasElement) => {
    const context = canvas.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D rendering is unavailable");
    }
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const occupiedRows: boolean[] = [];
    for (let y = 0; y < canvas.height; y += 1) {
      let occupied = false;
      for (let x = 0; x < canvas.width; x += 1) {
        if ((pixels[(y * canvas.width + x) * 4 + 3] ?? 0) !== 0) {
          occupied = true;
          break;
        }
      }
      occupiedRows.push(occupied);
    }
    const first = occupiedRows.indexOf(true);
    const last = occupiedRows.lastIndexOf(true);
    if (first < 0 || last < first) {
      return 0;
    }
    return occupiedRows.slice(first, last + 1).filter((occupied) => !occupied).length;
  });
}

interface TiledScrollFrame {
  readonly frameCount: number;
  readonly internalTransparentRows: number;
  readonly nonTransparentPixels: number;
  readonly offset: number;
  readonly targetTranslationY: number;
}

async function tiledScrollFrame(page: Page, ignoredGridRows: readonly number[] = []): Promise<TiledScrollFrame> {
  return page.getByTestId("nvim-scroll-layer").evaluate((canvas: HTMLCanvasElement, ignoredRows) => {
    const context = canvas.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D rendering is unavailable");
    }
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const base = document.querySelector("#nvim-grid");
    const physicalLineHeight =
      base instanceof HTMLCanvasElement ? Number(base.dataset.physicalLineHeight ?? "0") : 0;
    const ignored = new Set(ignoredRows);
    const occupiedRows: boolean[] = [];
    let nonTransparentPixels = 0;
    for (let y = 0; y < canvas.height; y += 1) {
      let occupied = false;
      for (let x = 0; x < canvas.width; x += 1) {
        const index = (y * canvas.width + x) * 4;
        const alpha = pixels[index + 3] ?? 0;
        occupied ||= alpha !== 0;
        nonTransparentPixels += alpha === 0 ? 0 : 1;
      }
      occupiedRows.push(occupied);
    }
    const first = occupiedRows.indexOf(true);
    const last = occupiedRows.lastIndexOf(true);
    const internalTransparentRows =
      first < 0 || last < first
        ? 0
        : occupiedRows
            .slice(first, last + 1)
            .filter(
              (occupied, offset) =>
                !occupied &&
                (!Number.isFinite(physicalLineHeight) ||
                  physicalLineHeight <= 0 ||
                  !ignored.has(Math.floor((first + offset) / physicalLineHeight))),
            ).length;
    return {
      frameCount: Number(canvas.dataset.scrollFrameCount ?? "0"),
      internalTransparentRows,
      nonTransparentPixels,
      offset: Number(canvas.dataset.scrollOffset ?? "0"),
      targetTranslationY: Number(canvas.dataset.scrollTargetTranslationY ?? "0"),
    };
  }, ignoredGridRows);
}

function fullyStationaryRows(trace: RedrawProtocolTrace): readonly number[] {
  const rawRegions = trace.stationaryRegionSets.at(-1);
  const viewport = trace.semanticRegions.at(-1);
  if (rawRegions === undefined || viewport === undefined) {
    return [];
  }
  const parsed = JSON.parse(rawRegions) as unknown;
  if (!Array.isArray(parsed)) {
    return [];
  }
  const spans = new Map<number, Array<{ left: number; right: number }>>();
  for (const rawRegion of parsed) {
    if (!Array.isArray(rawRegion) || rawRegion.length !== 4 || !rawRegion.every(Number.isInteger)) {
      continue;
    }
    const [top, bottom, left, right] = rawRegion as [number, number, number, number];
    for (let row = top; row < bottom; row += 1) {
      const rowSpans = spans.get(row) ?? [];
      rowSpans.push({ left, right });
      spans.set(row, rowSpans);
    }
  }
  return [...spans]
    .filter(([, rowSpans]) => {
      const ordered = [...rowSpans].sort((left, right) => left.left - right.left);
      let coveredRight = viewport.left;
      for (const span of ordered) {
        if (span.left > coveredRight) {
          return false;
        }
        coveredRight = Math.max(coveredRight, span.right);
      }
      return coveredRight >= viewport.right;
    })
    .map(([row]) => row);
}

async function advanceUntilScrollAnimating(page: Page): Promise<void> {
  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  for (let frame = 0; frame < 6; frame += 1) {
    await page.clock.runFor(20);
    if ((await scrollLayer.getAttribute("data-scroll-state")) === "animating") {
      return;
    }
  }
  throw new Error(`Scroll remained ${String(await scrollLayer.getAttribute("data-scroll-state"))}`);
}

async function cursorLineBandSnapshot(
  page: Page,
  referenceColor: readonly [number, number, number] | null = null,
): Promise<{ readonly color: readonly [number, number, number]; readonly count: number }> {
  return page.getByTestId("nvim-grid").evaluate((base: HTMLCanvasElement, reference) => {
    const overlay = document.querySelector("#nvim-scroll-layer");
    if (!(overlay instanceof HTMLCanvasElement)) {
      throw new Error("The scroll canvas is unavailable");
    }
    const baseContext = base.getContext("2d");
    const overlayContext = overlay.getContext("2d");
    if (baseContext === null || overlayContext === null) {
      throw new Error("Canvas 2D rendering is unavailable");
    }
    const cursorRow = Number(base.dataset.cursorRow ?? "-1");
    const lineHeight = Number(base.dataset.physicalLineHeight ?? "0");
    if (!Number.isInteger(cursorRow) || cursorRow < 0 || !Number.isFinite(lineHeight) || lineHeight <= 0) {
      throw new Error("The primary cursor geometry is unavailable");
    }
    const basePixels = baseContext.getImageData(0, 0, base.width, base.height).data;
    const overlayPixels = overlayContext.getImageData(0, 0, overlay.width, overlay.height).data;
    const composite = (x: number, y: number): readonly [number, number, number] => {
      const pixel = y * base.width + x;
      const offset = pixel * 4;
      const alpha = overlay.hidden ? 0 : (overlayPixels[offset + 3] ?? 0);
      return [0, 1, 2].map((channel) =>
        Math.round(
          (((overlayPixels[offset + channel] ?? 0) * alpha) +
            (basePixels[offset + channel] ?? 0) * (255 - alpha)) /
            255,
        ),
      ) as unknown as readonly [number, number, number];
    };
    const sampleX = [0.7, 0.8, 0.9, 0.96].map((ratio) =>
      Math.max(0, Math.min(base.width - 1, Math.floor(base.width * ratio))),
    );
    const cursorY = Math.max(0, Math.min(base.height - 1, Math.floor((cursorRow + 0.5) * lineHeight)));
    const cursorColor = reference ?? composite(sampleX[2] ?? 0, cursorY);
    const rows = Math.floor(base.height / lineHeight);
    let bands = 0;
    for (let row = 0; row < rows; row += 1) {
      const y = Math.max(0, Math.min(base.height - 1, Math.floor((row + 0.5) * lineHeight)));
      const matches = sampleX.filter((x) =>
        composite(x, y).every((channel, index) => Math.abs(channel - (cursorColor[index] ?? 0)) <= 2),
      ).length;
      bands += matches === sampleX.length ? 1 : 0;
    }
    return { color: cursorColor, count: bands };
  }, referenceColor);
}

async function cursorMotionSnapshot(page: Page): Promise<{
  readonly frameCount: number;
  readonly offsetRow: number;
  readonly transform: string;
}> {
  return page.getByTestId("nvim-cursor-layer").evaluate((canvas: HTMLCanvasElement) => ({
    frameCount: Number(canvas.dataset.cursorFrameCount ?? "0"),
    offsetRow: Number(canvas.dataset.cursorOffsetRow ?? "0"),
    transform: canvas.style.transform,
  }));
}

interface ColorBand {
  readonly count: number;
  readonly maxX: number | null;
  readonly minY: number | null;
  readonly maxY: number | null;
  readonly minX: number | null;
  readonly pixelRatio: number;
}

interface ProbeColor {
  readonly blue: number;
  readonly green: number;
  readonly red: number;
}

async function colorBand(
  page: Page,
  testId: "nvim-cursor-decoration-layer" | "nvim-grid" | "nvim-scroll-layer",
  color: ProbeColor,
  rows?: { readonly maxY: number; readonly minY: number },
): Promise<ColorBand> {
  return page.getByTestId(testId).evaluate((canvas: HTMLCanvasElement, probe) => {
    const { expected, rows: rowRange } = probe;
    const context = canvas.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D rendering is unavailable");
    }
    const bounds = canvas.getBoundingClientRect();
    const pixelRatio = canvas.width / bounds.width;
    const scanWidth = canvas.width;
    const pixels = context.getImageData(0, 0, scanWidth, canvas.height).data;
    let count = 0;
    let minX: number | null = null;
    let maxX: number | null = null;
    let minY: number | null = null;
    let maxY: number | null = null;
    const firstRow = Math.max(0, Math.floor(rowRange?.minY ?? 0));
    const lastRow = Math.min(canvas.height, Math.ceil(rowRange?.maxY ?? canvas.height));
    for (let y = firstRow; y < lastRow; y += 1) {
      for (let x = 0; x < scanWidth; x += 1) {
        const index = (y * scanWidth + x) * 4;
        if (
          Math.abs((pixels[index] ?? 0) - expected.red) < 16 &&
          Math.abs((pixels[index + 1] ?? 0) - expected.green) < 16 &&
          Math.abs((pixels[index + 2] ?? 0) - expected.blue) < 16
        ) {
          count += 1;
          minX = minX === null ? x : Math.min(minX, x);
          maxX = maxX === null ? x : Math.max(maxX, x);
          minY ??= y;
          maxY = y;
        }
      }
    }
    return { count, maxX, maxY, minX, minY, pixelRatio };
  }, { expected: color, rows });
}

async function renderedCursorRows(page: Page): Promise<{ readonly maxY: number; readonly minY: number }> {
  return page.getByTestId("nvim-grid").evaluate((canvas: HTMLCanvasElement) => {
    const row = Number(canvas.dataset.cursorRow ?? "-1");
    const lineHeight = Number(canvas.dataset.physicalLineHeight ?? "0");
    return { minY: row * lineHeight, maxY: (row + 1) * lineHeight };
  });
}

async function magentaBand(page: Page, testId: "nvim-grid" | "nvim-scroll-layer"): Promise<ColorBand> {
  return colorBand(page, testId, { blue: 255, green: 0, red: 255 });
}

async function compositeColorBand(page: Page, color: ProbeColor): Promise<ColorBand> {
  return page.locator("#editor-frame").evaluate((frame: HTMLElement, expected) => {
    const canvases = [...frame.querySelectorAll("canvas")].filter(
      (canvas) => getComputedStyle(canvas).display !== "none",
    );
    const base = canvases.find((canvas) => canvas.getAttribute("data-testid") === "nvim-grid");
    if (base === undefined) {
      throw new Error("The editor has no base canvas");
    }
    const composite = document.createElement("canvas");
    composite.width = base.width;
    composite.height = base.height;
    const context = composite.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D rendering is unavailable");
    }
    const bounds = base.getBoundingClientRect();
    const pixelRatio = base.width / bounds.width;
    const ordered = canvases
      .map((canvas, index) => ({
        canvas,
        index,
        zIndex: Number.parseInt(getComputedStyle(canvas).zIndex, 10) || 0,
      }))
      .sort((left, right) => left.zIndex - right.zIndex || left.index - right.index);
    for (const { canvas } of ordered) {
      const style = getComputedStyle(canvas);
      const transform = style.transform;
      const matrix = transform === "none" ? new DOMMatrix() : new DOMMatrix(transform);
      context.save();
      context.globalAlpha = Number.parseFloat(style.opacity);
      context.drawImage(canvas, matrix.m41 * pixelRatio, matrix.m42 * pixelRatio);
      context.restore();
    }

    const pixels = context.getImageData(0, 0, composite.width, composite.height).data;
    let count = 0;
    let minX: number | null = null;
    let maxX: number | null = null;
    let minY: number | null = null;
    let maxY: number | null = null;
    for (let y = 0; y < composite.height; y += 1) {
      for (let x = 0; x < composite.width; x += 1) {
        const index = (y * composite.width + x) * 4;
        if (
          Math.abs((pixels[index] ?? 0) - expected.red) < 16 &&
          Math.abs((pixels[index + 1] ?? 0) - expected.green) < 16 &&
          Math.abs((pixels[index + 2] ?? 0) - expected.blue) < 16
        ) {
          count += 1;
          minX = minX === null ? x : Math.min(minX, x);
          maxX = maxX === null ? x : Math.max(maxX, x);
          minY = minY === null ? y : Math.min(minY, y);
          maxY = maxY === null ? y : Math.max(maxY, y);
        }
      }
    }
    return { count, maxX, maxY, minX, minY, pixelRatio };
  }, color);
}

interface CompositeSnapshot {
  readonly hash: number;
  readonly nonTransparentPixels: number;
  readonly samples: readonly (readonly [number, number, number, number])[];
}

async function compositeSnapshot(
  page: Page,
  samplePoints: readonly { readonly x: number; readonly y: number }[] = [],
): Promise<CompositeSnapshot> {
  return page.locator("#editor-frame").evaluate((frame: HTMLElement, points) => {
    const canvases = [...frame.querySelectorAll("canvas")].filter(
      (canvas) => getComputedStyle(canvas).display !== "none",
    );
    const base = canvases.find((canvas) => canvas.getAttribute("data-testid") === "nvim-grid");
    if (base === undefined) {
      throw new Error("The editor has no base canvas");
    }
    const composite = document.createElement("canvas");
    composite.width = base.width;
    composite.height = base.height;
    const context = composite.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D rendering is unavailable");
    }
    const bounds = base.getBoundingClientRect();
    const pixelRatio = base.width / bounds.width;
    const ordered = canvases
      .map((canvas, index) => ({
        canvas,
        index,
        zIndex: Number.parseInt(getComputedStyle(canvas).zIndex, 10) || 0,
      }))
      .sort((left, right) => left.zIndex - right.zIndex || left.index - right.index);
    for (const { canvas } of ordered) {
      const style = getComputedStyle(canvas);
      const matrix = style.transform === "none" ? new DOMMatrix() : new DOMMatrix(style.transform);
      context.save();
      context.globalAlpha = Number.parseFloat(style.opacity);
      context.drawImage(canvas, matrix.m41 * pixelRatio, matrix.m42 * pixelRatio);
      context.restore();
    }

    const pixels = context.getImageData(0, 0, composite.width, composite.height).data;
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
    const samples = points.map(({ x, y }) => {
      const clampedX = Math.max(0, Math.min(composite.width - 1, Math.round(x)));
      const clampedY = Math.max(0, Math.min(composite.height - 1, Math.round(y)));
      const index = (clampedY * composite.width + clampedX) * 4;
      return [
        pixels[index] ?? 0,
        pixels[index + 1] ?? 0,
        pixels[index + 2] ?? 0,
        pixels[index + 3] ?? 0,
      ] as const;
    });
    return { hash: hash >>> 0, nonTransparentPixels, samples };
  }, samplePoints);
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

test("animates synchronized multigrid lines with deterministic spring frames", async ({ page }) => {
  await installRedrawTrace(page);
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

  const canvas = page.getByTestId("nvim-grid");
  const mirror = page.getByTestId("screen-reader-grid");
  const animationCount = (await lineScrollSnapshot(page)).animationCount;
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);
  await clearRedrawTrace(page);

  await page.keyboard.press("1");
  await page.keyboard.press("0");
  await page.keyboard.press("Control+e");
  await expect.poll(async () => (await readRedrawTrace(page)).semanticDeltas.length).toBeGreaterThan(0);
  await expect(canvas).toHaveAttribute("data-line-scroll-state", "animating");
  await expect(canvas).toHaveAttribute("data-line-scroll-animation-count", String(animationCount + 1));
  const initial = await lineScrollSnapshot(page);
  const initialPosition = Object.values(initial.positions)[0];
  expect(initialPosition).toBeDefined();
  expect(initialPosition).toBeLessThanOrEqual(-9);
  await page.clock.runFor(20);
  await expect.poll(() => mirror.textContent()).toMatch(/^line 011/);

  await page.clock.runFor(100);
  const intermediate = await lineScrollSnapshot(page);
  const intermediatePosition = Object.values(intermediate.positions)[0];
  expect(intermediate.frameCount).toBeGreaterThan(1);
  expect(intermediatePosition).toBeDefined();
  expect(intermediatePosition).toBeLessThan(0);
  expect(intermediatePosition).toBeGreaterThan(initialPosition ?? 0);
  const firstProbeBand = await magentaBand(page, "nvim-grid");
  expect(firstProbeBand.count).toBeGreaterThan(100);
  expect(firstProbeBand.minY).not.toBeNull();
  expect((firstProbeBand.maxY ?? 0) - (firstProbeBand.minY ?? 0) + 1).toBeLessThanOrEqual(
    Math.ceil(20 * firstProbeBand.pixelRatio) + 2,
  );

  await page.clock.runFor(16);
  const secondProbeBand = await magentaBand(page, "nvim-grid");
  expect(secondProbeBand.count).toBeGreaterThan(100);
  expect(secondProbeBand.minY).not.toBeNull();
  const probeTravel = (firstProbeBand.minY ?? 0) - (secondProbeBand.minY ?? 0);
  expect(probeTravel).toBeGreaterThan(0);
  expect(probeTravel).toBeLessThan(20 * secondProbeBand.pixelRatio);

  await page.clock.runFor(1_200);
  await expect(canvas).toHaveAttribute("data-line-scroll-state", "idle");
  expect((await lineScrollSnapshot(page)).lastFrameCount).toBeGreaterThan(2);
  await expect.poll(() => mirror.textContent()).toMatch(/^line 011/);
  const finalProbeBand = await magentaBand(page, "nvim-grid");
  expect(finalProbeBand.count).toBeGreaterThan(100);
  expect(finalProbeBand.minY).not.toBeNull();
  expect(finalProbeBand.minY ?? Number.POSITIVE_INFINITY).toBeLessThan(firstProbeBand.minY ?? 0);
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

test("tiles every interrupted j/k cursor-follow frame", async ({ page }) => {
  await installRedrawTrace(page);
  await page.clock.install();
  await page.setViewportSize({ width: 680, height: 580 });
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  const size = await page.locator("#size-label").textContent();
  const rows = Number(size?.match(/× (\d+)/)?.[1]);
  expect(rows).toBeGreaterThan(10);
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  const downStart = await moveUntilSemanticScroll(page, "j", rows);
  expect(downStart.trace.gridScrollObserved || downStart.trace.semanticGeometryObserved).toBe(true);
  const downFrames: TiledScrollFrame[] = [await tiledScrollFrame(page)];
  for (let index = 0; index < 6; index += 1) {
    await page.keyboard.press("j");
    await page.keyboard.press("j");
    await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
    await page.clock.runFor(40);
    await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
    downFrames.push(await tiledScrollFrame(page));
  }

  expect(downFrames.every((frame) => frame.internalTransparentRows === 0)).toBe(true);
  expect(downFrames.every((frame) => frame.nonTransparentPixels > 0)).toBe(true);
  expect(Math.min(...downFrames.map((frame) => frame.targetTranslationY))).toBeLessThan(-20);

  await page.clock.runFor(1_200);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  await page.keyboard.type("100Gzz");
  await page.clock.runFor(1_200);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");

  const upStart = await moveUntilSemanticScroll(page, "k", rows);
  expect(upStart.trace.gridScrollObserved || upStart.trace.semanticGeometryObserved).toBe(true);
  const upFrames: TiledScrollFrame[] = [await tiledScrollFrame(page)];
  for (let index = 0; index < 6; index += 1) {
    await page.keyboard.press("k");
    await page.keyboard.press("k");
    await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
    await page.clock.runFor(40);
    await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
    upFrames.push(await tiledScrollFrame(page));
  }

  expect(upFrames.every((frame) => frame.internalTransparentRows === 0)).toBe(true);
  expect(upFrames.every((frame) => frame.nonTransparentPixels > 0)).toBe(true);
  expect(Math.max(...upFrames.map((frame) => frame.targetTranslationY))).toBeGreaterThan(20);
});

test("tiles every interrupted mouse-wheel frame", async ({ page }) => {
  await page.clock.install();
  await page.setViewportSize({ width: 680, height: 580 });
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);
  await page.keyboard.type("100Gzz");
  await page.clock.runFor(1_200);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  await pointAtGridCenter(page);
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  const sampleWheelFrames = async (deltaY: number): Promise<TiledScrollFrame[]> => {
    const frames: TiledScrollFrame[] = [];
    for (let index = 0; index < 4; index += 1) {
      const animationCount = Number(await scrollLayer.getAttribute("data-scroll-animation-count"));
      await page.mouse.wheel(0, deltaY);
      await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
      await page.mouse.wheel(0, deltaY);
      await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
      await page.clock.runFor(20);
      await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
      await expect
        .poll(async () => Number(await scrollLayer.getAttribute("data-scroll-animation-count")))
        .toBeGreaterThan(animationCount);
      frames.push(await tiledScrollFrame(page));
      await page.clock.runFor(16);
      await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
      frames.push(await tiledScrollFrame(page));
    }
    return frames;
  };

  const downFrames = await sampleWheelFrames(100);
  expect(downFrames.every((frame) => frame.internalTransparentRows === 0)).toBe(true);
  expect(downFrames.every((frame) => frame.nonTransparentPixels > 0)).toBe(true);
  expect(Math.min(...downFrames.map((frame) => frame.targetTranslationY))).toBeLessThan(-60);

  await page.clock.runFor(1_200);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  const upFrames = await sampleWheelFrames(-100);
  expect(upFrames.every((frame) => frame.internalTransparentRows === 0)).toBe(true);
  expect(upFrames.every((frame) => frame.nonTransparentPixels > 0)).toBe(true);
  expect(Math.max(...upFrames.map((frame) => frame.targetTranslationY))).toBeGreaterThan(60);
});

test("animates ordinary cursor movement in the synthetic full-repaint fixture", async ({ page }) => {
  await installRedrawTrace(page);
  await page.clock.install();
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);
  await configureSyntheticFullRepaintScrolling(page);
  await runNvimCommand(
    page,
    "highlight Normal guifg=#ffffff guibg=#000000 | highlight LineNr guifg=#ffffff guibg=#000000 | highlight CursorLine guifg=#ffffff guibg=#ff0000 | highlight CursorLineNr guifg=#ffffff guibg=#00ffff",
    "guibg=#00ffff",
  );
  await page.keyboard.type("100Gzz");
  await page.clock.runFor(1_200);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  const cursorLayer = page.getByTestId("nvim-cursor-layer");
  const cursorDecorationLayer = page.getByTestId("nvim-cursor-decoration-layer");
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  await expect(cursorLayer).toHaveAttribute("data-cursor-motion-state", "idle");
  await expect(cursorDecorationLayer).toHaveAttribute("data-cursor-decoration-state", "idle");
  const initialCursorRows = await renderedCursorRows(page);
  const initialCursorLine = await colorBand(
    page,
    "nvim-grid",
    { blue: 0, green: 0, red: 255 },
    initialCursorRows,
  );
  const initialCursorLineNumber = await colorBand(
    page,
    "nvim-grid",
    { blue: 255, green: 255, red: 0 },
    initialCursorRows,
  );
  expect(initialCursorLine.count).toBeGreaterThan(100);
  expect(initialCursorLine.minY).not.toBeNull();
  expect(initialCursorLine.maxY).not.toBeNull();
  expect(initialCursorLine.maxX).not.toBeNull();
  expect(initialCursorLineNumber.count).toBeGreaterThan(10);
  expect(initialCursorLineNumber.minY).toBe(initialCursorLine.minY);
  const topLine = await firstVisibleBufferLine(page);
  const scrollCount = await scrollLayer.getAttribute("data-scroll-animation-count");
  const cursorCount = Number((await cursorLayer.getAttribute("data-cursor-animation-count")) ?? "0");
  const decorationCount = Number(
    (await cursorDecorationLayer.getAttribute("data-cursor-decoration-animation-count")) ?? "0",
  );
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  await clearRedrawTrace(page);
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await readRedrawTrace(page)).messageCount).toBeGreaterThan(0);
  await page.clock.runFor(40);
  const downTrace = await readRedrawTrace(page);
  expect(downTrace.semanticDeltas).toEqual([]);
  expect(downTrace.gridScrollObserved).toBe(false);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", scrollCount ?? "0");
  await expect(cursorLayer).toHaveAttribute("data-cursor-motion-state", "animating");
  await expect(cursorLayer).toHaveAttribute("data-cursor-animation-count", String(cursorCount + 1));
  await expect(cursorDecorationLayer).toHaveAttribute("data-cursor-decoration-state", "animating");
  await expect(cursorDecorationLayer).toHaveAttribute(
    "data-cursor-decoration-animation-count",
    String(decorationCount + 1),
  );
  const initialDownFrame = await cursorMotionSnapshot(page);
  expect(initialDownFrame.offsetRow).toBeGreaterThanOrEqual(-1);
  expect(initialDownFrame.offsetRow).toBeLessThan(0);
  expect(initialDownFrame.transform).toContain("translate");
  const initialDecorationFrameCount = Number(
    (await cursorDecorationLayer.getAttribute("data-cursor-decoration-frame-count")) ?? "0",
  );
  const initialDecorationOpacity = Number(
    (await cursorDecorationLayer.getAttribute("data-cursor-decoration-opacity")) ?? "0",
  );
  expect(initialDecorationFrameCount).toBeGreaterThan(0);
  expect(initialDecorationOpacity).toBeGreaterThan(0);
  expect(initialDecorationOpacity).toBeLessThan(1);

  const departingCursorLine = await colorBand(
    page,
    "nvim-cursor-decoration-layer",
    { blue: 0, green: 0, red: 255 },
    initialCursorRows,
  );
  const departingCursorLineNumber = await colorBand(page, "nvim-cursor-decoration-layer", {
    blue: 255,
    green: 255,
    red: 0,
  });
  const destinationCursorRows = await renderedCursorRows(page);
  const destinationCursorLine = await colorBand(
    page,
    "nvim-grid",
    { blue: 0, green: 0, red: 255 },
    destinationCursorRows,
  );
  const destinationCursorLineNumber = await colorBand(
    page,
    "nvim-grid",
    { blue: 255, green: 255, red: 0 },
    destinationCursorRows,
  );
  expect(departingCursorLine.count).toBeGreaterThan(100);
  expect(departingCursorLine.minY).toBe(initialCursorLine.minY);
  expect(departingCursorLine.maxY).toBe(initialCursorLine.maxY);
  expect(departingCursorLineNumber.count).toBeGreaterThan(10);
  expect(departingCursorLineNumber.minY).toBe(initialCursorLineNumber.minY);
  expect(destinationCursorLine.count).toBeGreaterThan(100);
  expect(destinationCursorLine.minY).toBeGreaterThan(departingCursorLine.maxY ?? 0);
  expect(destinationCursorLineNumber.count).toBeGreaterThan(10);
  expect(destinationCursorLineNumber.minY).toBe(destinationCursorLine.minY);

  const cursorLineSampleX = (initialCursorLine.maxX ?? 2) - 2;
  const departingCursorLineSampleY =
    ((departingCursorLine.minY ?? 0) + (departingCursorLine.maxY ?? 0)) / 2;
  const destinationCursorLineSampleY =
    ((destinationCursorLine.minY ?? 0) + (destinationCursorLine.maxY ?? 0)) / 2;
  const initialComposite = await compositeSnapshot(page, [
    { x: cursorLineSampleX, y: departingCursorLineSampleY },
    { x: cursorLineSampleX, y: destinationCursorLineSampleY },
  ]);
  expect(initialComposite.nonTransparentPixels).toBeGreaterThan(0);

  await page.clock.runFor(60);
  const movingDownFrame = await cursorMotionSnapshot(page);
  expect(movingDownFrame.frameCount).toBeGreaterThan(initialDownFrame.frameCount);
  expect(movingDownFrame.offsetRow).toBeGreaterThan(initialDownFrame.offsetRow);
  expect(movingDownFrame.offsetRow).toBeLessThan(0);
  expect(movingDownFrame.transform).toContain("translate");
  expect(movingDownFrame.transform).not.toBe(initialDownFrame.transform);
  const movingDecorationFrameCount = Number(
    (await cursorDecorationLayer.getAttribute("data-cursor-decoration-frame-count")) ?? "0",
  );
  const movingDecorationOpacity = Number(
    (await cursorDecorationLayer.getAttribute("data-cursor-decoration-opacity")) ?? "0",
  );
  expect(movingDecorationFrameCount).toBeGreaterThan(initialDecorationFrameCount);
  expect(movingDecorationOpacity).toBeGreaterThan(0);
  expect(movingDecorationOpacity).toBeLessThan(initialDecorationOpacity);
  const movingComposite = await compositeSnapshot(page, [
    { x: cursorLineSampleX, y: departingCursorLineSampleY },
    { x: cursorLineSampleX, y: destinationCursorLineSampleY },
  ]);
  expect(movingComposite.hash).not.toBe(initialComposite.hash);
  expect(movingComposite.samples[0]?.[0] ?? 0).toBeLessThan(initialComposite.samples[0]?.[0] ?? 0);
  expect(movingComposite.samples[1]?.[0] ?? 0).toBeGreaterThan(initialComposite.samples[1]?.[0] ?? 0);

  await clearRedrawTrace(page);
  await page.keyboard.press("ArrowUp");
  await expect.poll(async () => (await readRedrawTrace(page)).messageCount).toBeGreaterThan(0);
  await page.clock.runFor(40);
  await expect(cursorLayer).toHaveAttribute("data-cursor-animation-count", String(cursorCount + 2));
  await expect(cursorDecorationLayer).toHaveAttribute("data-cursor-decoration-state", "animating");
  await expect(cursorDecorationLayer).toHaveAttribute(
    "data-cursor-decoration-animation-count",
    String(decorationCount + 2),
  );
  const initialReverseFrame = await cursorMotionSnapshot(page);
  expect(initialReverseFrame.offsetRow).toBeGreaterThan(0);
  expect(initialReverseFrame.offsetRow).toBeLessThan(1);
  expect(initialReverseFrame.transform).toContain("translate");
  expect(await firstVisibleBufferLine(page)).toBe(topLine);

  await page.clock.runFor(60);
  const movingReverseFrame = await cursorMotionSnapshot(page);
  expect(movingReverseFrame.frameCount).toBeGreaterThan(initialReverseFrame.frameCount);
  expect(movingReverseFrame.offsetRow).toBeLessThan(initialReverseFrame.offsetRow);
  expect(movingReverseFrame.offsetRow).toBeGreaterThan(0);
  expect(movingReverseFrame.transform).not.toBe(initialReverseFrame.transform);

  await page.clock.runFor(1_000);
  await expect(cursorLayer).toHaveAttribute("data-cursor-motion-state", "idle");
  await expect(cursorLayer).toHaveAttribute("data-cursor-offset-row", "0.0000");
  await expect(cursorLayer).not.toHaveAttribute("style", /translate/);
  await expect(cursorDecorationLayer).toHaveAttribute("data-cursor-decoration-state", "idle");
  await expect(cursorDecorationLayer).toBeHidden();
  expect(Number((await cursorLayer.getAttribute("data-last-cursor-frame-count")) ?? "0")).toBeGreaterThan(2);
  expect(
    Number((await cursorDecorationLayer.getAttribute("data-last-cursor-decoration-frame-count")) ?? "0"),
  ).toBeGreaterThan(2);
});

test("keeps highlighted buffer rows stationary while cursor decorations transition", async ({ page }) => {
  await installRedrawTrace(page);
  await page.clock.install();
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);
  await configureSyntheticFullRepaintScrolling(page);
  await runNvimCommand(page, "highlight StableRow guifg=#ffffff guibg=#3456ef", "guibg=#3456ef");
  await runNvimCommand(
    page,
    "lua local ns=vim.api.nvim_create_namespace('stable-row'); vim.api.nvim_buf_set_extmark(0,ns,99,0,{line_hl_group='StableRow'})",
    "stable-row",
  );
  await page.getByTestId("nvim-input").focus();
  await page.keyboard.press("Escape");
  await page.keyboard.type("100Gzz");
  await page.clock.runFor(1_200);

  const stableColor = { blue: 239, green: 86, red: 52 };
  const initialBand = await compositeColorBand(page, stableColor);
  expect(initialBand.count).toBeGreaterThan(100);
  expect(initialBand.minY).not.toBeNull();
  expect(initialBand.maxY).not.toBeNull();

  const cursorDecorationLayer = page.getByTestId("nvim-cursor-decoration-layer");
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);
  await clearRedrawTrace(page);
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await readRedrawTrace(page)).messageCount).toBeGreaterThan(0);
  await page.clock.runFor(40);
  await expect(cursorDecorationLayer).toHaveAttribute("data-cursor-decoration-state", "animating");
  const animatedBand = await compositeColorBand(page, stableColor);
  expect(animatedBand.count).toBeGreaterThan(100);
  expect(animatedBand.minY).toBe(initialBand.minY);
  expect(animatedBand.maxY).toBe(initialBand.maxY);
});

test("animates synthetic full-repaint cursor scrolling from semantic viewport deltas", async ({ page }) => {
  await installRedrawTrace(page);
  await page.clock.install();
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);
  await configureSyntheticFullRepaintScrolling(page);
  await page.keyboard.type("100Gzz");
  await page.clock.runFor(1_200);
  await expect(page.getByTestId("nvim-scroll-layer")).toHaveAttribute("data-scroll-state", "idle");
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  const initialAnimationCount = Number((await scrollLayer.getAttribute("data-scroll-animation-count")) ?? "0");
  const topBeforeDown = await firstVisibleBufferLine(page);
  const downResult = await moveUntilSemanticScroll(page, "ArrowDown", 15);

  expect(downResult.trace.semanticDeltas).toEqual([1]);
  expect(downResult.trace.gridScrollObserved).toBe(false);
  expect(downResult.trace.semanticGeometryBlocked).toBe(false);
  expect(downResult.trace.semanticGeometryObserved).toBe(true);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(scrollLayer).toHaveAttribute("data-last-scroll-row-delta", "1");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(initialAnimationCount + 1));
  expect(await firstVisibleBufferLine(page)).toBe(topBeforeDown + 1);
  await page.clock.runFor(40);
  const downwardFrame = await scrollLayerPixels(page);
  expect(downwardFrame.offset).toBeLessThan(0);
  expect(downwardFrame.offset).toBeGreaterThan(-1);
  expect(downwardFrame.nonTransparentPixels).toBeGreaterThan(0);

  await page.clock.runFor(100);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  const laterDownwardFrame = await scrollLayerPixels(page);
  expect(laterDownwardFrame.frameCount).toBeGreaterThan(downwardFrame.frameCount);
  expect(laterDownwardFrame.offset).toBeLessThan(downwardFrame.offset);
  expect(laterDownwardFrame.offset).toBeGreaterThan(-1);
  expect(laterDownwardFrame.nonTransparentPixels).toBeGreaterThan(0);
  expect(laterDownwardFrame.translationY).toBeLessThanOrEqual(downwardFrame.translationY);
  await page.clock.runFor(1_200);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");

  const topBeforeUp = await firstVisibleBufferLine(page);
  const upResult = await moveUntilSemanticScroll(page, "ArrowUp", 20);
  expect(upResult.trace.semanticDeltas).toEqual([-1]);
  expect(upResult.trace.gridScrollObserved).toBe(false);
  expect(upResult.trace.semanticGeometryBlocked).toBe(false);
  expect(upResult.trace.semanticGeometryObserved).toBe(true);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(scrollLayer).toHaveAttribute("data-last-scroll-row-delta", "-1");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(initialAnimationCount + 2));
  expect(await firstVisibleBufferLine(page)).toBe(topBeforeUp - 1);
  await page.clock.runFor(40);
  const upwardFrame = await scrollLayerPixels(page);
  expect(upwardFrame.offset).toBeGreaterThan(0);
  expect(upwardFrame.offset).toBeLessThan(1);
  expect(upwardFrame.nonTransparentPixels).toBeGreaterThan(0);

  await page.clock.runFor(100);
  const laterUpwardFrame = await scrollLayerPixels(page);
  expect(laterUpwardFrame.frameCount).toBeGreaterThan(upwardFrame.frameCount);
  expect(laterUpwardFrame.offset).toBeGreaterThan(upwardFrame.offset);
  expect(laterUpwardFrame.offset).toBeLessThan(1);
  expect(laterUpwardFrame.nonTransparentPixels).toBeGreaterThan(0);
  expect(laterUpwardFrame.translationY).toBeGreaterThanOrEqual(upwardFrame.translationY);
});

test("keeps synthetic full-repaint wheel scrolling animated when Neovim omits grid copies", async ({ page }) => {
  await installRedrawTrace(page);
  await page.clock.install();
  await page.setViewportSize({ width: 680, height: 580 });
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await expect(page.locator("#size-label")).toHaveText(/\d+ × 24/);
  await populateScrollableBuffer(page);
  await configureSyntheticFullRepaintScrolling(page);
  await page.keyboard.type("100Gzz");
  await page.clock.runFor(1_200);
  await expect.poll(async () => (await magentaBand(page, "nvim-grid")).count).toBeGreaterThan(100);
  await runNvimCommand(page, "highlight WheelRow guifg=#123456 guibg=#123456", "WheelRow");
  await runNvimCommand(
    page,
    "lua local ns=vim.api.nvim_create_namespace('wheel-row'); local row=vim.fn.line('w$'); vim.api.nvim_buf_set_extmark(0,ns,row,0,{line_hl_group='WheelRow'})",
    "wheel-row",
  );
  expect((await compositeColorBand(page, { blue: 86, green: 52, red: 18 })).count).toBe(0);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  const cursorLayer = page.getByTestId("nvim-cursor-layer");
  await pointAtGridCenter(page);
  const initialScrollCount = Number((await scrollLayer.getAttribute("data-scroll-animation-count")) ?? "0");
  const topBeforeDown = await firstVisibleBufferLine(page);
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  await clearRedrawTrace(page);
  await page.mouse.wheel(0, 100);
  await expect.poll(async () => (await readRedrawTrace(page)).semanticDeltas).toContain(3);
  const firstDownTrace = await readRedrawTrace(page);
  expect(firstDownTrace.gridScrollObserved).toBe(false);
  expect(firstDownTrace.semanticGeometryObserved).toBe(true);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
  await page.clock.runFor(40);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(scrollLayer).toHaveAttribute("data-last-scroll-row-delta", "3");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(initialScrollCount + 1));
  expect(await firstVisibleBufferLine(page)).toBe(topBeforeDown + 3);
  const initialCursorOffset = Number(await cursorLayer.getAttribute("data-cursor-offset-row"));
  expect(initialCursorOffset).toBeGreaterThan(0);
  expect(initialCursorOffset).toBeLessThanOrEqual(3);
  const initialDownFrame = await scrollLayerPixels(page);
  expect(initialDownFrame.offset).toBeLessThan(0);
  expect(initialDownFrame.offset).toBeGreaterThan(-3);
  expect(initialDownFrame.nonTransparentPixels).toBeGreaterThan(0);

  await page.clock.runFor(80);
  const firstDownFrame = await scrollLayerPixels(page);
  expect(firstDownFrame.frameCount).toBeGreaterThan(initialDownFrame.frameCount);
  expect(firstDownFrame.offset).toBeLessThan(initialDownFrame.offset);
  expect(firstDownFrame.offset).toBeLessThan(0);
  expect(firstDownFrame.offset).toBeGreaterThan(-3);
  expect(firstDownFrame.nonTransparentPixels).toBeGreaterThan(0);
  expect(firstDownFrame.hash).not.toBe(initialDownFrame.hash);
  expect((await magentaBand(page, "nvim-scroll-layer")).count).toBe(0);
  const wheelRow = await compositeColorBand(page, { blue: 86, green: 52, red: 18 });
  expect(wheelRow.count).toBeGreaterThan(100);
  expect((wheelRow.maxY ?? 0) - (wheelRow.minY ?? 0) + 1).toBeLessThanOrEqual(
    Math.ceil(20 * wheelRow.pixelRatio) + 2,
  );

  await clearRedrawTrace(page);
  await page.mouse.wheel(0, 100);
  await expect.poll(async () => (await readRedrawTrace(page)).semanticDeltas).toContain(3);
  await page.clock.runFor(40);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(initialScrollCount + 2));
  expect(await firstVisibleBufferLine(page)).toBe(topBeforeDown + 6);
  const interruptedDownFrame = await scrollLayerPixels(page);
  expect(interruptedDownFrame.offset).toBeLessThan(0);
  expect(interruptedDownFrame.offset).toBeGreaterThan(-6);
  expect(interruptedDownFrame.nonTransparentPixels).toBeGreaterThan(0);

  await page.clock.runFor(80);
  const laterInterruptedDownFrame = await scrollLayerPixels(page);
  expect(laterInterruptedDownFrame.frameCount).toBeGreaterThan(interruptedDownFrame.frameCount);
  expect(laterInterruptedDownFrame.offset).toBeLessThan(interruptedDownFrame.offset);
  expect(laterInterruptedDownFrame.offset).toBeGreaterThan(-6);
  expect(laterInterruptedDownFrame.nonTransparentPixels).toBeGreaterThan(0);
  expect(laterInterruptedDownFrame.hash).not.toBe(interruptedDownFrame.hash);
  expect(await internalTransparentScrollRows(page)).toBe(0);

  await page.clock.runFor(1_200);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  const topBeforeUp = await firstVisibleBufferLine(page);
  await clearRedrawTrace(page);
  await page.mouse.wheel(0, -100);
  await expect.poll(async () => (await readRedrawTrace(page)).semanticDeltas).toContain(-3);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
  await page.clock.runFor(40);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(scrollLayer).toHaveAttribute("data-last-scroll-row-delta", "-3");
  expect(await firstVisibleBufferLine(page)).toBe(topBeforeUp - 3);
  const upFrame = await scrollLayerPixels(page);
  expect(upFrame.offset).toBeGreaterThan(0);
  expect(upFrame.offset).toBeLessThan(3);
  expect(upFrame.nonTransparentPixels).toBeGreaterThan(0);

  await page.clock.runFor(80);
  const laterUpFrame = await scrollLayerPixels(page);
  expect(laterUpFrame.frameCount).toBeGreaterThan(upFrame.frameCount);
  expect(laterUpFrame.offset).toBeGreaterThan(upFrame.offset);
  expect(laterUpFrame.offset).toBeLessThan(3);
  expect(laterUpFrame.nonTransparentPixels).toBeGreaterThan(0);
  expect(laterUpFrame.hash).not.toBe(upFrame.hash);
});

test("snaps stale window geometry and resumes after confirming the new layout", async ({ page }) => {
  await installRedrawTrace(page);
  await page.clock.install();
  await page.setViewportSize({ width: 680, height: 580 });
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);
  await configureSyntheticFullRepaintScrolling(page);
  await page.keyboard.type("100Gzz");
  await page.clock.runFor(1_200);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  const initialAnimationCount = Number((await scrollLayer.getAttribute("data-scroll-animation-count")) ?? "0");
  await runNvimCommand(page, "set splitright | vsplit", "vsplit");
  await page.clock.runFor(100);
  await runNvimCommand(page, "vertical resize +5", "resize +5");
  await pointAtGridCenter(page, 0.75);
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  await clearRedrawTrace(page);
  await page.mouse.wheel(0, 100);
  await expect.poll(async () => (await readRedrawTrace(page)).semanticDeltas).toContain(3);
  const changedLayoutTrace = await readRedrawTrace(page);
  expect(changedLayoutTrace.gridScrollObserved).toBe(false);
  expect(changedLayoutTrace.semanticGeometryBlocked).toBe(true);
  expect(changedLayoutTrace.semanticGeometryObserved).toBe(false);
  await page.clock.runFor(40);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(initialAnimationCount));

  let recovered = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await clearRedrawTrace(page);
    await page.mouse.wheel(0, 100);
    await expect.poll(async () => (await readRedrawTrace(page)).semanticDeltas).toContain(3);
    const trace = await readRedrawTrace(page);
    if (trace.semanticGeometryObserved) {
      expect(trace.gridScrollObserved).toBe(false);
      expect(trace.semanticGeometryBlocked).toBe(false);
      recovered = true;
      break;
    }
    expect(trace.semanticGeometryBlocked).toBe(true);
    await page.clock.runFor(40);
    await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  }

  expect(recovered).toBe(true);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
  await page.clock.runFor(20);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(initialAnimationCount + 1));
});

test("keeps the cursor fixed while scrolling an inactive split", async ({ page }) => {
  await installRedrawTrace(page);
  await page.clock.install();
  await page.setViewportSize({ width: 680, height: 580 });
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);
  await configureSyntheticFullRepaintScrolling(page);
  await page.keyboard.type("100Gzz");
  await page.clock.runFor(1_200);
  await runNvimCommand(page, "set splitright | vsplit", "vsplit");
  await runNvimCommand(page, "wincmd h", "wincmd h");
  await page.clock.runFor(1_200);
  await pointAtGridCenter(page, 0.75);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  const cursorLayer = page.getByTestId("nvim-cursor-layer");
  const cursorAnimationCount = await cursorLayer.getAttribute("data-cursor-animation-count");
  await expect(cursorLayer).toHaveAttribute("data-cursor-motion-state", "idle");
  await expect(cursorLayer).toHaveAttribute("data-cursor-offset-row", "0.0000");
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  await clearRedrawTrace(page);
  await page.mouse.wheel(0, 100);
  await expect.poll(async () => (await readRedrawTrace(page)).messageCount).toBeGreaterThan(0);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
  const inactiveTrace = await readRedrawTrace(page);
  expect(inactiveTrace.gridScrollObserved || inactiveTrace.semanticGeometryObserved).toBe(true);
  await page.clock.runFor(20);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(cursorLayer).toHaveAttribute("data-cursor-offset-row", "0.0000");
  await expect(cursorLayer).toHaveAttribute("data-cursor-animation-count", cursorAnimationCount ?? "0");

  await page.clock.runFor(100);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(cursorLayer).toHaveAttribute("data-cursor-offset-row", "0.0000");
});

test("animates wheel scrolling in an inactive configured split", async ({ page }, testInfo) => {
  test.skip(process.env.BROWSER_NVIM_E2E_CONFIGURED !== "1", "requires the configured system Neovim");
  await installRedrawTrace(page);
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await runNvimCommand(page, "edit client/scroll.ts", "scroll.ts");
  await page.keyboard.type("500Gzz");
  await runNvimCommand(page, "set splitright | vsplit", "scroll.ts");
  await runNvimCommand(page, "wincmd h | echo 'browser inactive split ready'", "browser inactive split ready");
  await page.clock.runFor(1_200);
  await expect(page.getByTestId("nvim-cursor-layer")).toHaveAttribute("data-cursor-motion-state", "idle");
  await pointAtGridCenter(page, 0.75);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);
  await clearRedrawTrace(page);
  await page.mouse.wheel(0, 100);
  await expect.poll(async () => (await readRedrawTrace(page)).semanticDeltas).toContain(3);
  const trace = await readRedrawTrace(page);
  expect(trace.semanticRegions.some((region) => region.left > 0), JSON.stringify(trace)).toBe(true);
  await expect(scrollLayer, JSON.stringify(trace)).toHaveAttribute("data-scroll-state", "pending");
  await advanceUntilScrollAnimating(page);
  const firstFrame = await tiledScrollFrame(page);
  expect(firstFrame.internalTransparentRows, JSON.stringify({ firstFrame, trace })).toBe(0);
  expect(firstFrame.nonTransparentPixels).toBeGreaterThan(0);
  await page.clock.runFor(40);
  const secondFrame = await tiledScrollFrame(page);
  expect(secondFrame.frameCount).toBeGreaterThan(firstFrame.frameCount);
  expect(secondFrame.internalTransparentRows).toBe(0);
  await page.screenshot({ path: testInfo.outputPath("inactive-split-wheel.png") });
});

test("animates synthetic semantic scrolling while excluding an overlapping float", async ({ page }) => {
  await installRedrawTrace(page);
  await page.clock.install();
  await page.setViewportSize({ width: 680, height: 580 });
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);
  await configureSyntheticFullRepaintScrolling(page);
  await page.keyboard.type("100Gzz");
  await page.clock.runFor(1_200);
  await pointAtGridCenter(page);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  await runNvimCommand(
    page,
    "highlight ScrollContentProbe guifg=#000000 guibg=#ffff00 | highlight FloatProbe guifg=#000000 guibg=#00ffff",
    "FloatProbe",
  );
  await runNvimCommand(
    page,
    "lua local ns=vim.api.nvim_create_namespace('stationary-float-scroll-probe'); vim.api.nvim_buf_clear_namespace(0,ns,0,-1); local row=vim.api.nvim_win_get_cursor(0)[1]+1; vim.api.nvim_buf_set_extmark(0,ns,row,0,{line_hl_group='ScrollContentProbe'})",
    "stationary-float-scroll-probe",
  );
  await runNvimCommand(
    page,
    "lua local b=vim.api.nvim_create_buf(false,true); vim.api.nvim_buf_set_lines(b,0,-1,false,{'stationary float','must not move','or leave trails'}); local w=vim.api.nvim_open_win(b,false,{relative='editor',row=3,col=10,width=20,height=3,border='single',style='minimal'}); vim.wo[w].winhighlight='Normal:FloatProbe,FloatBorder:FloatProbe'; _G.browser_scroll_e2e_float=w",
    "browser_scroll_e2e_float",
  );
  await page.clock.runFor(1_200);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  const initialAnimationCount = Number((await scrollLayer.getAttribute("data-scroll-animation-count")) ?? "0");
  const topBeforeScroll = await firstVisibleBufferLine(page);
  const contentBeforeScroll = await colorBand(page, "nvim-grid", { blue: 0, green: 255, red: 255 });
  const floatBeforeScroll = await compositeColorBand(page, { blue: 255, green: 255, red: 0 });
  expect(contentBeforeScroll.count).toBeGreaterThan(100);
  expect(contentBeforeScroll.minY).not.toBeNull();
  expect(floatBeforeScroll.count).toBeGreaterThan(100);
  expect(floatBeforeScroll.minX).not.toBeNull();
  expect(floatBeforeScroll.maxX).not.toBeNull();
  expect(floatBeforeScroll.minY).not.toBeNull();
  expect(floatBeforeScroll.maxY).not.toBeNull();
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  await clearRedrawTrace(page);
  await page.mouse.wheel(0, 100);
  await expect.poll(async () => (await readRedrawTrace(page)).semanticDeltas).toContain(3);
  const trace = await readRedrawTrace(page);
  expect(trace.gridScrollObserved).toBe(false);
  expect(trace.semanticGeometryBlocked).toBe(false);
  expect(trace.semanticGeometryObserved).toBe(true);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
  await page.clock.runFor(40);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(initialAnimationCount + 1));
  expect(await firstVisibleBufferLine(page)).toBe(topBeforeScroll + 3);

  const firstFrame = await scrollLayerPixels(page);
  const firstMovingContent = await colorBand(page, "nvim-scroll-layer", { blue: 0, green: 255, red: 255 });
  const firstStationaryFloat = await compositeColorBand(page, { blue: 255, green: 255, red: 0 });
  expect(firstFrame.offset).toBeLessThan(0);
  expect(firstFrame.offset).toBeGreaterThan(-3);
  expect(firstFrame.nonTransparentPixels).toBeGreaterThan(0);
  expect(firstMovingContent.count).toBeGreaterThan(100);
  expect(firstMovingContent.minY).not.toBeNull();
  expect((await colorBand(page, "nvim-scroll-layer", { blue: 255, green: 255, red: 0 })).count).toBe(0);
  expect(firstStationaryFloat).toEqual(floatBeforeScroll);

  await page.clock.runFor(80);
  const laterFrame = await scrollLayerPixels(page);
  const laterMovingContent = await colorBand(page, "nvim-scroll-layer", { blue: 0, green: 255, red: 255 });
  const laterStationaryFloat = await compositeColorBand(page, { blue: 255, green: 255, red: 0 });
  expect(laterFrame.frameCount).toBeGreaterThan(firstFrame.frameCount);
  expect(laterFrame.offset).toBeLessThan(firstFrame.offset);
  expect(laterFrame.offset).toBeGreaterThan(-3);
  expect(laterFrame.nonTransparentPixels).toBeGreaterThan(0);
  expect(laterFrame.hash).not.toBe(firstFrame.hash);
  expect(laterMovingContent.count).toBeGreaterThan(100);
  expect(laterMovingContent.minY).not.toBeNull();
  const contentTravel = (firstMovingContent.minY ?? 0) - (laterMovingContent.minY ?? 0);
  expect(contentTravel).toBeGreaterThan(0);
  expect(contentTravel).toBeLessThan(3 * 20 * laterMovingContent.pixelRatio);
  expect((await colorBand(page, "nvim-scroll-layer", { blue: 255, green: 255, red: 0 })).count).toBe(0);
  expect(laterStationaryFloat).toEqual(floatBeforeScroll);

  await page.clock.runFor(1_200);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  const contentAfterScroll = await colorBand(page, "nvim-grid", { blue: 0, green: 255, red: 255 });
  expect(contentAfterScroll.count).toBeGreaterThan(100);
  const finalContentTravel = (contentBeforeScroll.minY ?? 0) - (contentAfterScroll.minY ?? 0);
  expect(Math.abs(finalContentTravel - 3 * 20 * contentAfterScroll.pixelRatio)).toBeLessThanOrEqual(2);
  expect(await compositeColorBand(page, { blue: 255, green: 255, red: 0 })).toEqual(floatBeforeScroll);

  const topBeforeUpwardScroll = await firstVisibleBufferLine(page);
  await clearRedrawTrace(page);
  await page.mouse.wheel(0, -100);
  await expect.poll(async () => (await readRedrawTrace(page)).semanticDeltas).toContain(-3);
  const upwardTrace = await readRedrawTrace(page);
  expect(upwardTrace.semanticGeometryObserved).toBe(true);
  expect(upwardTrace.stationaryRegionSets.length).toBeGreaterThan(0);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
  await page.clock.runFor(40);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  expect(await firstVisibleBufferLine(page)).toBe(topBeforeUpwardScroll - 3);
  expect((await colorBand(page, "nvim-scroll-layer", { blue: 255, green: 255, red: 0 })).count).toBe(0);
  expect(await compositeColorBand(page, { blue: 255, green: 255, red: 0 })).toEqual(floatBeforeScroll);
});

test("preserves configured scroll momentum while a stationary float mask moves", async ({ page }) => {
  await installRedrawTrace(page);
  await page.clock.install();
  await page.setViewportSize({ width: 680, height: 580 });
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);
  await configureSyntheticFullRepaintScrolling(page);
  await page.keyboard.type("100Gzz");
  await page.clock.runFor(1_200);
  await runNvimCommand(
    page,
    "lua local b=vim.api.nvim_create_buf(false,true); vim.api.nvim_buf_set_lines(b,0,-1,false,{'moving context'}); local w=vim.api.nvim_open_win(b,false,{relative='editor',row=3,col=8,width=18,height=1,border='single',style='minimal'}); _G.browser_moving_context=w; local g=vim.api.nvim_create_augroup('browser-moving-context',{clear=true}); vim.api.nvim_create_autocmd('CursorMoved',{group=g,callback=function() if vim.api.nvim_win_is_valid(w) then local row=3+(vim.api.nvim_win_get_cursor(0)[1]%2); vim.api.nvim_win_set_config(w,{relative='editor',row=row,col=8,width=18,height=1}) end end})",
    "browser-moving-context",
  );
  await page.clock.runFor(1_200);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  const animationCount = Number((await scrollLayer.getAttribute("data-scroll-animation-count")) ?? "0");
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  const first = await moveUntilSemanticScroll(page, "ArrowDown", 20);
  expect(first.trace.semanticGeometryObserved).toBe(true);
  expect(first.trace.stationaryRegionSets.length).toBeGreaterThan(0);
  await page.clock.runFor(40);
  const firstFrame = await scrollLayerPixels(page);
  expect(firstFrame.offset).toBeLessThan(0);
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(animationCount + 1));

  await clearRedrawTrace(page);
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await readRedrawTrace(page)).semanticDeltas).toContain(1);
  await page.clock.runFor(20);
  const secondTrace = await readRedrawTrace(page);
  expect(secondTrace.stationaryRegionSets.length).toBeGreaterThan(0);
  expect(secondTrace.stationaryRegionSets.at(-1)).not.toBe(first.trace.stationaryRegionSets.at(-1));
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(animationCount + 2));
  const secondFrame = await scrollLayerPixels(page);
  expect(Number((await scrollLayer.getAttribute("data-scroll-velocity")) ?? "0")).toBeLessThan(0);
  expect(secondFrame.offset).toBeLessThanOrEqual(0);
  expect(secondFrame.nonTransparentPixels).toBeGreaterThan(0);
});

test("animates synthetic semantic scrolling when a visible float is outside the viewport", async ({ page }) => {
  await installRedrawTrace(page);
  await page.clock.install();
  await page.setViewportSize({ width: 680, height: 580 });
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await populateScrollableBuffer(page);
  await configureSyntheticFullRepaintScrolling(page);
  await page.keyboard.type("100Gzz");
  await page.clock.runFor(1_200);
  await pointAtGridCenter(page);

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  await runNvimCommand(
    page,
    "lua local b=vim.api.nvim_create_buf(false,true); vim.api.nvim_buf_set_lines(b,0,-1,false,{'chrome'}); _G.browser_disjoint_float=vim.api.nvim_open_win(b,false,{relative='editor',row=0,col=10,width=10,height=1,border='none',style='minimal'})",
    "browser_disjoint_float",
  );
  await page.clock.runFor(1_200);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  const animationCount = Number((await scrollLayer.getAttribute("data-scroll-animation-count")) ?? "0");
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  await clearRedrawTrace(page);
  await page.mouse.wheel(0, 100);
  await expect.poll(async () => (await readRedrawTrace(page)).semanticDeltas).toContain(3);
  const trace = await readRedrawTrace(page);
  expect(trace.gridScrollObserved).toBe(false);
  expect(trace.semanticGeometryBlocked).toBe(false);
  expect(trace.semanticGeometryObserved).toBe(true);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
  await page.clock.runFor(20);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(animationCount + 1));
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
  await page.clock.runFor(1_200);
  await expect(cursorLayer).toHaveAttribute("data-cursor-motion-state", "idle");
  const firstLine = Number((await mirror.textContent())?.match(/^line (\d+)/)?.[1]);
  expect(firstLine).toBeGreaterThan(1);
  const animationCount = Number((await scrollLayer.getAttribute("data-scroll-animation-count")) ?? "0");
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  await page.keyboard.press("Control+e");
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
  await page.clock.runFor(20);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "animating");
  const initialCursorOffset = Number(await cursorLayer.getAttribute("data-cursor-offset-row"));
  expect(initialCursorOffset).toBeGreaterThan(0.8);
  expect(initialCursorOffset).toBeLessThanOrEqual(1);
  await expect(cursorLayer).toHaveAttribute("style", /translate/);

  await page.clock.runFor(100);
  const firstCursorOffset = Number(await cursorLayer.getAttribute("data-cursor-offset-row"));
  expect(firstCursorOffset).toBeGreaterThan(0);
  expect(firstCursorOffset).toBeLessThan(initialCursorOffset);

  await page.keyboard.press("Control+e");
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
  await page.clock.runFor(20);
  await expect(scrollLayer).toHaveAttribute("data-scroll-animation-count", String(animationCount + 2));
  expect(Number(await scrollLayer.getAttribute("data-scroll-target-translation-y"))).toBeLessThan(-20);
  expect(await internalTransparentScrollRows(page)).toBe(0);
  const interruptedCursorOffset = Number(await cursorLayer.getAttribute("data-cursor-offset-row"));
  expect(interruptedCursorOffset).toBeGreaterThan(1);
  expect(interruptedCursorOffset).toBeLessThanOrEqual(2);

  await page.clock.runFor(1_200);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  await expect(cursorLayer).not.toHaveAttribute("style", /translate/);
  await expect
    .poll(async () => Number((await mirror.textContent())?.match(/^line (\d+)/)?.[1]))
    .toBe(firstLine + 2);
});

test("keeps configured Treesitter context coherent during upward interruptions", async ({ page }, testInfo) => {
  test.skip(process.env.BROWSER_NVIM_E2E_CONFIGURED !== "1", "requires the configured system Neovim");
  await installRedrawTrace(page);
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await page.getByTestId("nvim-input").focus();
  await page.keyboard.press(":");
  await page.keyboard.insertText("edit client/scroll.ts");
  await page.keyboard.press("Enter");
  await page.clock.runFor(500);
  await expect.poll(() => page.getByTestId("screen-reader-grid").textContent()).toContain("export interface");
  await runNvimCommand(
    page,
    "set cursorline | highlight CursorLine guibg=#ff0000",
    "guibg=#ff0000",
  );
  await page.keyboard.type("1000Gzt");
  await page.clock.runFor(1_200);
  await pointAtGridCenter(page);
  await page.screenshot({ path: testInfo.outputPath("up-00-idle.png") });

  const scrollLayer = page.getByTestId("nvim-scroll-layer");
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);
  for (let index = 0; index < 4; index += 1) {
    await clearRedrawTrace(page);
    await page.mouse.wheel(0, -100);
    await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
    await page.mouse.wheel(0, -100);
    await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
    const trace = await readRedrawTrace(page);
    expect(trace.stationaryRegionSets.length).toBeGreaterThan(0);
    await advanceUntilScrollAnimating(page);
    const frame = await tiledScrollFrame(page, fullyStationaryRows(trace));
    expect(frame.internalTransparentRows, JSON.stringify({ frame, trace })).toBe(0);
    expect(frame.nonTransparentPixels).toBeGreaterThan(0);
    expect(frame.targetTranslationY).toBeGreaterThan(0);
    expect((await colorBand(page, "nvim-scroll-layer", { blue: 0, green: 0, red: 255 })).count).toBe(0);
    await page.clock.runFor(20);
    await page.screenshot({
      path: testInfo.outputPath(`up-wheel-${String(index + 1).padStart(2, "0")}.png`),
    });
  }

  await page.clock.runFor(1_200);
  await expect(scrollLayer).toHaveAttribute("data-scroll-state", "idle");
  const idleCursorLineBands = await cursorLineBandSnapshot(page);
  expect(idleCursorLineBands.count).toBeGreaterThan(0);
  const size = await page.locator("#size-label").textContent();
  const rows = Number(size?.match(/× (\d+)/)?.[1]);
  expect(rows).toBeGreaterThan(10);
  const firstCursorTrace = (await moveUntilSemanticScroll(page, "k", rows)).trace;
  expect(firstCursorTrace.semanticDeltas.length).toBeGreaterThan(0);
  expect(firstCursorTrace.semanticDeltas.every((delta) => delta === -1)).toBe(true);
  expect(firstCursorTrace.semanticGeometryObserved).toBe(true);
  await advanceUntilScrollAnimating(page);
  const firstCursorFrame = await tiledScrollFrame(page, fullyStationaryRows(firstCursorTrace));
  expect(firstCursorFrame.internalTransparentRows).toBe(0);
  expect(firstCursorFrame.nonTransparentPixels).toBeGreaterThan(0);
  expect(firstCursorFrame.targetTranslationY).toBeGreaterThan(0);
  expect((await cursorLineBandSnapshot(page, idleCursorLineBands.color)).count).toBeLessThanOrEqual(
    idleCursorLineBands.count,
  );
  for (let index = 0; index < 6; index += 1) {
    await clearRedrawTrace(page);
    await page.keyboard.press("k");
    await expect.poll(async () => (await readRedrawTrace(page)).semanticDeltas).toContain(-1);
    await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
    await page.keyboard.press("k");
    await expect.poll(async () => (await readRedrawTrace(page)).semanticDeltas.length).toBeGreaterThan(1);
    const trace = await readRedrawTrace(page);
    await expect(scrollLayer).toHaveAttribute("data-scroll-state", "pending");
    await advanceUntilScrollAnimating(page);
    expect(trace.stationaryRegionSets.length).toBeGreaterThan(0);
    const frame = await tiledScrollFrame(page, fullyStationaryRows(trace));
    expect(frame.internalTransparentRows, JSON.stringify({ frame, trace })).toBe(0);
    expect(frame.nonTransparentPixels).toBeGreaterThan(0);
    expect(frame.targetTranslationY).toBeGreaterThan(0);
    await page.clock.runFor(20);
    expect((await cursorLineBandSnapshot(page, idleCursorLineBands.color)).count).toBeLessThanOrEqual(
      idleCursorLineBands.count,
    );
    expect((await colorBand(page, "nvim-scroll-layer", { blue: 0, green: 0, red: 255 })).count).toBe(0);
    await page.screenshot({
      path: testInfo.outputPath(`up-cursor-${String(index + 1).padStart(2, "0")}.png`),
    });
  }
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
  await expect(cursorLayer).not.toHaveAttribute("style", /translate/);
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

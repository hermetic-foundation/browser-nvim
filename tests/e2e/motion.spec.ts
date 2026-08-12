import { expect, test, type Locator, type Page } from "@playwright/test";

interface MotionSample {
  readonly offset: number;
  readonly state: string;
  readonly time: number;
}

interface MomentumDiagnostics {
  readonly impulse: number;
  readonly offset: number;
  readonly source: string | null;
  readonly state: string;
  readonly velocity: number;
}

type MotionWindow = Window & {
  motionSamples?: MotionSample[];
};

async function resetMotionSamples(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as MotionWindow).motionSamples = [];
  });
}

async function completedMotion(
  page: Page,
  canvas: Locator,
  priorAnimationCount: number,
): Promise<MotionSample[]> {
  await expect
    .poll(async () => Number((await canvas.getAttribute("data-scroll-animation-count")) ?? "0"))
    .toBeGreaterThan(priorAnimationCount);
  await expect(canvas).toHaveAttribute("data-scroll-state", "idle", { timeout: 3_000 });
  return page.evaluate(() => (window as MotionWindow).motionSamples ?? []);
}

function expectPerceptibleMotion(samples: readonly MotionSample[]): void {
  const moving = samples.filter((sample) => sample.offset !== 0);
  const uniqueOffsets = [...new Set(moving.map((sample) => sample.offset.toFixed(3)))].map(Number);
  expect(uniqueOffsets.length, JSON.stringify(samples)).toBeGreaterThanOrEqual(3);
  expect(uniqueOffsets.some((offset) => Math.abs(offset - Math.round(offset)) > 0.05)).toBe(true);
  expect(Math.max(...uniqueOffsets.map(Math.abs))).toBeGreaterThan(0.5);
  const duration = (moving.at(-1)?.time ?? 0) - (moving[0]?.time ?? 0);
  expect(duration).toBeGreaterThan(30);
  expect(duration).toBeLessThan(2_000);
}

async function momentumDiagnostics(canvas: Locator): Promise<MomentumDiagnostics> {
  return canvas.evaluate((element: HTMLCanvasElement) => {
    const impulses = JSON.parse(element.dataset.lineScrollVelocityImpulses ?? "{}") as Record<
      string,
      number
    >;
    const sources = JSON.parse(element.dataset.lineScrollInputSources ?? "{}") as Record<
      string,
      string
    >;
    return {
      impulse: Object.values(impulses)[0] ?? 0,
      offset: Number(element.dataset.scrollOffset ?? "0"),
      source: Object.values(sources)[0] ?? null,
      state: element.dataset.scrollState ?? "idle",
      velocity: Number(element.dataset.scrollVelocity ?? "0"),
    };
  });
}

test("shows perceptible real-time motion for keyboard and wheel scrolling", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await page.keyboard.press(":");
  await page.keyboard.insertText(
    `enew! | call setline(1, map(range(1, 200), 'printf("line %03d", v:val)'))`,
  );
  await page.keyboard.press("Enter");
  await page.keyboard.press("g");
  await page.keyboard.press("g");

  const canvas = page.getByTestId("nvim-grid");
  await expect(canvas).toHaveAttribute("data-scroll-state", "idle");
  await canvas.evaluate((element: HTMLCanvasElement) => {
    const runtime = window as MotionWindow;
    runtime.motionSamples = [];
    new MutationObserver(() => {
      runtime.motionSamples?.push({
        offset: Number(element.dataset.scrollOffset ?? "0"),
        state: element.dataset.scrollState ?? "idle",
        time: performance.now(),
      });
    }).observe(element, {
      attributeFilter: ["data-scroll-offset", "data-scroll-state"],
      attributes: true,
    });
  });

  await resetMotionSamples(page);
  let animationCount = Number((await canvas.getAttribute("data-scroll-animation-count")) ?? "0");
  await page.keyboard.press("1");
  await page.keyboard.press("0");
  await page.keyboard.press("Control+e");
  expectPerceptibleMotion(await completedMotion(page, canvas, animationCount));

  await page.keyboard.type("100Gzz");
  await expect(canvas).toHaveAttribute("data-scroll-state", "idle", { timeout: 3_000 });
  await resetMotionSamples(page);
  animationCount = Number((await canvas.getAttribute("data-scroll-animation-count")) ?? "0");
  for (let move = 0; move < 20; move += 1) {
    await page.keyboard.press("ArrowDown");
    if (
      Number((await canvas.getAttribute("data-scroll-animation-count")) ?? "0") >
      animationCount
    ) {
      break;
    }
  }
  expectPerceptibleMotion(await completedMotion(page, canvas, animationCount));

  const bounds = await canvas.boundingBox();
  expect(bounds).not.toBeNull();
  await page.mouse.move(
    (bounds?.x ?? 0) + (bounds?.width ?? 0) / 2,
    (bounds?.y ?? 0) + (bounds?.height ?? 0) / 2,
  );
  await resetMotionSamples(page);
  animationCount = Number((await canvas.getAttribute("data-scroll-animation-count")) ?? "0");
  await page.mouse.wheel(0, 100);
  expectPerceptibleMotion(await completedMotion(page, canvas, animationCount));
});

test("builds bounded momentum, coasts, brakes on reversal, and distinguishes wheel input", async ({ page }, testInfo) => {
  await page.clock.install();
  await page.goto("/");
  await expect(page.locator("#session-status")).toHaveAttribute("data-state", "ready");
  await page.keyboard.press(":");
  await page.keyboard.insertText(
    `enew! | call setline(1, map(range(1, 300), 'printf("momentum line %03d", v:val)'))`,
  );
  await page.keyboard.press("Enter");
  await page.keyboard.type("150Gzz");
  const canvas = page.getByTestId("nvim-grid");
  await expect(canvas).toHaveAttribute("data-scroll-state", "idle", { timeout: 3_000 });
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);

  await page.keyboard.press("Control+e");
  await expect.poll(async () => (await momentumDiagnostics(canvas)).source).toBe("keyboard");
  await page.clock.runFor(40);
  const first = await momentumDiagnostics(canvas);
  expect(first.source).toBe("keyboard");
  expect(first.impulse).toBeGreaterThan(0);
  expect(first.offset).toBeGreaterThan(-1);
  expect(first.offset).toBeLessThan(0);

  await page.keyboard.press("Control+e");
  await expect
    .poll(async () => (await momentumDiagnostics(canvas)).impulse)
    .toBeGreaterThan(first.impulse);
  await page.clock.runFor(40);
  const second = await momentumDiagnostics(canvas);
  expect(second.impulse).toBeGreaterThan(first.impulse);
  expect(second.velocity).toBeGreaterThan(first.velocity);

  let previousImpulse = second.impulse;
  for (let repeat = 0; repeat < 5; repeat += 1) {
    await page.keyboard.press("Control+e");
    await expect
      .poll(async () => (await momentumDiagnostics(canvas)).impulse)
      .toBeGreaterThan(previousImpulse);
    previousImpulse = (await momentumDiagnostics(canvas)).impulse;
    await page.clock.runFor(40);
  }
  const sustained = await momentumDiagnostics(canvas);
  expect(sustained.velocity).toBeGreaterThan(second.velocity);
  expect(Math.abs(sustained.impulse)).toBeLessThan(20);
  expect(Math.abs(sustained.offset)).toBeLessThan(32);
  await page.screenshot({ path: testInfo.outputPath("momentum-sustained.png") });

  const coastStart = sustained.offset;
  await page.clock.runFor(40);
  const coast = await momentumDiagnostics(canvas);
  expect(coast.state).toBe("animating");
  expect(coast.offset).toBeGreaterThan(coastStart);
  expect(coast.offset).toBeLessThan(0);

  await page.keyboard.press("Control+y");
  await expect
    .poll(async () => (await momentumDiagnostics(canvas)).impulse)
    .toBeLessThan(0);
  await page.clock.runFor(40);
  const reversed = await momentumDiagnostics(canvas);
  expect(reversed.impulse).toBeLessThan(0);
  expect(reversed.velocity).toBeLessThan(coast.velocity);
  await page.screenshot({ path: testInfo.outputPath("momentum-reversal.png") });

  await page.clock.runFor(1_200);
  await expect(canvas).toHaveAttribute("data-scroll-state", "idle");
  const bounds = await canvas.boundingBox();
  expect(bounds).not.toBeNull();
  await page.mouse.move(
    (bounds?.x ?? 0) + (bounds?.width ?? 0) / 2,
    (bounds?.y ?? 0) + (bounds?.height ?? 0) / 2,
  );
  await page.mouse.wheel(0, 100);
  await expect.poll(async () => (await momentumDiagnostics(canvas)).source).toBe("wheel");
  await page.clock.runFor(40);
  const wheel = await momentumDiagnostics(canvas);
  expect(wheel.source).toBe("wheel");
  expect(wheel.impulse).toBeGreaterThan(first.impulse);
  // Configured Neovim can confirm a multi-row wheel target, whose spring
  // catch-up velocity is intentionally higher than the bounded input impulse.
  expect(Math.abs(wheel.impulse)).toBeLessThan(20);
  expect(Math.abs(wheel.offset)).toBeLessThan(32);
  const trace = { first, second, sustained, coast, reversed, wheel };
  if (process.env.BROWSER_NVIM_E2E_MOMENTUM_REPORT === "1") {
    console.log(`BROWSER_NVIM_MOMENTUM ${JSON.stringify(trace)}`);
  }
  await testInfo.attach("momentum-trace.json", {
    body: JSON.stringify(trace, null, 2),
    contentType: "application/json",
  });
});

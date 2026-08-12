import { expect, test, type Locator, type Page } from "@playwright/test";

interface MotionSample {
  readonly offset: number;
  readonly state: string;
  readonly time: number;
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

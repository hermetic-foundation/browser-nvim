import "./style.css";

import { connectNvim, type NvimConnection } from "./connection";
import { CanvasCursorAnimator } from "./cursor";
import { CanvasCursorDecorationAnimator, hasPrimaryCursorRowMove } from "./decoration";
import { FlushedRedrawBatcher, NvimGridState, PRIMARY_GRID_ID, type NvimUiSnapshot } from "./grid";
import { composedGridText, resolveGridLayouts, screenGridPoint } from "./layout";
import { LineScrollAnimator } from "./line_scroll";
import {
  CompositionInput,
  formatMouseModifiers,
  isBrowserPasteShortcut,
  pointerActionToNvim,
  pointerButtonToNvim,
  wheelToNvim,
} from "./input";
import {
  CanvasGridRenderer,
  redrawRenderDamage,
  type GridDimensions,
  type GridRenderRegion,
} from "./renderer";
import { CanvasScrollAnimator, RedrawScrollTracker } from "./scroll";

function element<Type extends Element>(selector: string, constructor: { new (): Type }): Type {
  const value = document.querySelector(selector);
  if (!(value instanceof constructor)) {
    throw new Error(`Required element is missing: ${selector}`);
  }
  return value;
}

const frame = element("#editor-frame", HTMLElement);
const canvas = element("#nvim-grid", HTMLCanvasElement);
const cursorDecorationCanvas = element("#nvim-cursor-decoration-layer", HTMLCanvasElement);
const scrollCanvas = element("#nvim-scroll-layer", HTMLCanvasElement);
const cursorCanvas = element("#nvim-cursor-layer", HTMLCanvasElement);
const input = element("#nvim-input", HTMLTextAreaElement);
const mirror = element("#screen-reader-grid", HTMLPreElement);
const status = element("#session-status", HTMLElement);
const statusLabel = element("#status-label", HTMLElement);
const modeLabel = element("#mode-label", HTMLElement);
const sizeLabel = element("#size-label", HTMLElement);
const overlay = element("#connection-overlay", HTMLElement);
const overlayMessage = element("#overlay-message", HTMLElement);

const gridState = new NvimGridState();
const redrawBatcher = new FlushedRedrawBatcher();
const renderer = new CanvasGridRenderer(canvas, cursorCanvas);
const scrollTracker = new RedrawScrollTracker();
const cursorAnimator = new CanvasCursorAnimator(cursorCanvas);
const lineScrollAnimator = new LineScrollAnimator(() => {
  const cursor = gridState.cursor;
  if (cursor !== null) {
    cursorAnimator.shiftViewport(
      lineScrollAnimator.viewportOffsetRows(cursor.grid),
      renderer.metrics,
    );
  }
  publishLineScrollDiagnostics();
  scheduleRender();
});
const cursorDecorationAnimator = new CanvasCursorDecorationAnimator(canvas, cursorDecorationCanvas);
const scrollAnimator = new CanvasScrollAnimator(canvas, scrollCanvas, (rows, metrics, scroll) =>
  cursorAnimator.shiftViewport(rows, metrics, scroll),
);
const composition = new CompositionInput();
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

let connection: NvimConnection | null = null;
let lastRequestedSize: GridDimensions | null = null;
let lastRenderedRevision = 0;
let pendingRenderRegions: GridRenderRegion[] | null = null;
let renderFrame: number | null = null;
let resizeFrame: number | null = null;
let activePointer: { readonly id: number; readonly button: "left" | "middle" | "right" } | null = null;
let lastVisualBell = 0;

function publishLineScrollDiagnostics(): void {
  const diagnostics = lineScrollAnimator.diagnostics();
  const state = diagnostics.animating
    ? diagnostics.frameCount === 0
      ? "pending"
      : "animating"
    : "idle";
  const firstPosition = [...diagnostics.positions.values()].find((position) => position !== 0) ?? 0;
  const firstVelocity = [...diagnostics.velocities.values()].find((velocity) => velocity !== 0) ?? 0;
  const lastDelta = diagnostics.lastDeltas.values().next().value ?? 0;
  canvas.dataset.lineScrollState = state;
  canvas.dataset.lineScrollAnimationCount = String(diagnostics.animationCount);
  canvas.dataset.lineScrollFrameCount = String(diagnostics.frameCount);
  canvas.dataset.lastLineScrollFrameCount = String(diagnostics.lastFrameCount);
  canvas.dataset.lineScrollPositions = JSON.stringify(Object.fromEntries(diagnostics.positions));
  canvas.dataset.lineScrollLastDeltas = JSON.stringify(Object.fromEntries(diagnostics.lastDeltas));
  canvas.dataset.lineScrollLastResetGrids = JSON.stringify(diagnostics.lastResetGrids);
  canvas.dataset.scrollState = state;
  canvas.dataset.scrollAnimationCount = String(diagnostics.animationCount);
  canvas.dataset.scrollFrameCount = String(diagnostics.frameCount);
  canvas.dataset.lastScrollFrameCount = String(diagnostics.lastFrameCount);
  canvas.dataset.scrollOffset = String(firstPosition);
  canvas.dataset.scrollVelocity = String(firstVelocity);
  canvas.dataset.lastScrollRowDelta = String(lastDelta);
  canvas.dataset.scrollTargetTranslationY = String(
    Math.round(firstPosition * renderer.metrics.lineHeight * renderer.metrics.pixelRatio),
  );
  canvas.dataset.reducedMotion = String(diagnostics.reducedMotion);
}

function setStatus(state: "starting" | "ready" | "error" | "closed", label: string): void {
  status.dataset.state = state;
  statusLabel.textContent = label;
}

function showFailure(message: string): void {
  setStatus("error", "Connection failed");
  overlay.dataset.state = "error";
  overlay.hidden = false;
  overlayMessage.textContent = message;
}

function sendWhenReady(action: (activeConnection: NvimConnection) => void): void {
  if (connection?.state !== "ready") {
    return;
  }
  try {
    action(connection);
  } catch (error: unknown) {
    showFailure(error instanceof Error ? error.message : String(error));
  }
}

function positionInput(snapshot: NvimUiSnapshot): void {
  const cursor = snapshot.cursor;
  if (cursor === null) {
    return;
  }
  const metrics = renderer.metrics;
  const point = screenGridPoint(
    resolveGridLayouts(snapshot),
    cursor.grid,
    cursor.row,
    cursor.column,
  );
  if (point === null) {
    return;
  }
  input.style.transform = `translate(${String(point.column * metrics.cellWidth)}px, ${String(point.row * metrics.lineHeight)}px)`;
}

function publishSnapshot(snapshot: NvimUiSnapshot): void {
  mirror.textContent =
    snapshot.placements.size === 0 ? snapshot.primaryText : composedGridText(snapshot);
  const modeName = snapshot.mode.current?.name ?? snapshot.mode.name ?? "normal";
  modeLabel.textContent = modeName.toUpperCase();
  const grid = snapshot.primaryGrid;
  if (grid !== null) {
    sizeLabel.textContent = `${String(grid.width)} × ${String(grid.height)}`;
  }
  canvas.dataset.mouse = snapshot.mouseEnabled ? "enabled" : "disabled";
  positionInput(snapshot);

  if (snapshot.visualBellCount > lastVisualBell) {
    frame.classList.remove("visual-bell");
    void frame.offsetWidth;
    frame.classList.add("visual-bell");
    lastVisualBell = snapshot.visualBellCount;
  }
}

function render(): void {
  renderFrame = null;
  const snapshot = renderer.render(gridState, pendingRenderRegions, lineScrollAnimator.views());
  const multigrid = snapshot.placements.size > 0;
  const cursorDecorationRegions = scrollAnimator.pendingCursorDecorationRegions;
  const scrollDestination =
    cursorDecorationRegions.length === 0
      ? undefined
      : renderer.captureScrollSource(gridState, cursorDecorationRegions);
  pendingRenderRegions = [];
  lastRenderedRevision = snapshot.revision;
  if (multigrid) {
    cursorDecorationAnimator.cancel();
    scrollAnimator.cancel();
  } else {
    cursorDecorationAnimator.commit();
    scrollAnimator.commit(renderer.metrics, scrollDestination);
  }
  const cursorPoint =
    snapshot.cursor === null
      ? null
      : screenGridPoint(
          resolveGridLayouts(snapshot),
          snapshot.cursor.grid,
          snapshot.cursor.row,
          snapshot.cursor.column,
        );
  cursorAnimator.commit(
    renderer.metrics,
    snapshot.cursor,
    multigrid
      ? lineScrollAnimator.viewportOffsetRows(snapshot.cursor?.grid ?? PRIMARY_GRID_ID)
      : scrollAnimator.cursorViewportOffsetRows(snapshot.cursor),
    cursorPoint,
  );
  publishSnapshot(snapshot);
  publishLineScrollDiagnostics();
}

function scheduleRender(): void {
  if (renderFrame === null) {
    renderFrame = requestAnimationFrame(render);
  }
}

function renderPendingState(): void {
  if (renderFrame !== null) {
    cancelAnimationFrame(renderFrame);
    renderFrame = null;
  }
  render();
}

function updateViewport(): GridDimensions {
  const bounds = frame.getBoundingClientRect();
  const dimensions = renderer.updateViewport(bounds.width, bounds.height);
  cursorDecorationAnimator.resize();
  scrollAnimator.resize();
  cursorAnimator.resize();
  lineScrollAnimator.snap();
  sizeLabel.textContent = `${String(dimensions.columns)} × ${String(dimensions.rows)}`;
  scheduleRender();

  if (
    connection?.state === "ready" &&
    (lastRequestedSize?.columns !== dimensions.columns || lastRequestedSize.rows !== dimensions.rows)
  ) {
    connection.resize(dimensions.columns, dimensions.rows);
    lastRequestedSize = dimensions;
  }
  return dimensions;
}

function scheduleResize(): void {
  if (resizeFrame === null) {
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = null;
      updateViewport();
    });
  }
}

function focusEditor(): void {
  input.focus({ preventScroll: true });
}

canvas.addEventListener("pointerdown", (event) => {
  focusEditor();
  const button = pointerButtonToNvim(event.button);
  if (!event.isPrimary || activePointer !== null || !gridState.mouseEnabled || button === null) {
    event.preventDefault();
    return;
  }
  const action = pointerActionToNvim(event);
  if (action === null) {
    return;
  }
  activePointer = { id: event.pointerId, button };
  canvas.setPointerCapture(event.pointerId);
  const point = renderer.pointFromClient(event.clientX, event.clientY);
  sendWhenReady((active) =>
    active.mouse({
      button,
      action,
      modifiers: formatMouseModifiers(event),
      grid: 0,
      row: point.row,
      column: point.column,
    }),
  );
  event.preventDefault();
});

canvas.addEventListener("pointermove", (event) => {
  if (!gridState.mouseEnabled || activePointer?.id !== event.pointerId) {
    return;
  }
  const action = pointerActionToNvim(event);
  if (action !== "drag") {
    return;
  }
  const point = renderer.pointFromClient(event.clientX, event.clientY);
  sendWhenReady((active) =>
    active.mouse({
      button: activePointer?.button ?? "left",
      action,
      modifiers: formatMouseModifiers(event),
      grid: 0,
      row: point.row,
      column: point.column,
    }),
  );
  event.preventDefault();
});

function releasePointer(event: PointerEvent): void {
  if (activePointer?.id !== event.pointerId) {
    return;
  }
  const button = activePointer.button;
  activePointer = null;
  if (!gridState.mouseEnabled || button === null) {
    return;
  }
  const point = renderer.pointFromClient(event.clientX, event.clientY);
  sendWhenReady((active) =>
    active.mouse({
      button,
      action: "release",
      modifiers: formatMouseModifiers(event),
      grid: 0,
      row: point.row,
      column: point.column,
    }),
  );
  event.preventDefault();
}

canvas.addEventListener("pointerup", releasePointer);
canvas.addEventListener("pointercancel", releasePointer);
canvas.addEventListener("lostpointercapture", releasePointer);
canvas.addEventListener(
  "wheel",
  (event) => {
    if (!gridState.mouseEnabled) {
      return;
    }
    const action = wheelToNvim(event.deltaX, event.deltaY);
    if (action === null) {
      return;
    }
    const point = renderer.pointFromClient(event.clientX, event.clientY);
    sendWhenReady((active) =>
      active.mouse({
        button: "wheel",
        action,
        modifiers: formatMouseModifiers(event),
        grid: 0,
        row: point.row,
        column: point.column,
      }),
    );
    event.preventDefault();
  },
  { passive: false },
);
canvas.addEventListener("contextmenu", (event) => {
  if (gridState.mouseEnabled) {
    event.preventDefault();
  }
});

input.addEventListener("keydown", (event) => {
  if (isBrowserPasteShortcut(event)) {
    return;
  }
  const keys = composition.keydown(event);
  if (keys !== null) {
    event.preventDefault();
    sendWhenReady((active) => active.input(keys));
  }
});

input.addEventListener("beforeinput", (event) => {
  const result = composition.beforeInput(event);
  if (result.preventDefault) {
    event.preventDefault();
    input.value = "";
  }
  if (result.keys !== null) {
    const keys = result.keys;
    sendWhenReady((active) => active.input(keys));
  }
});

input.addEventListener("input", () => {
  if (!composition.isComposing && input.value.length > 0) {
    const value = composition.inputFallback(input.value);
    input.value = "";
    if (value !== null) {
      sendWhenReady((active) => active.input(value));
    }
  }
});

input.addEventListener("compositionstart", () => composition.compositionStart());
input.addEventListener("compositionend", (event) => {
  const keys = composition.compositionEnd(event.data);
  input.value = "";
  if (keys !== null) {
    sendWhenReady((active) => active.input(keys));
  }
});

input.addEventListener("paste", (event) => {
  const text = event.clipboardData?.getData("text/plain");
  if (text !== undefined) {
    event.preventDefault();
    input.value = "";
    sendWhenReady((active) => active.paste(text));
  }
});

input.addEventListener("focus", () => {
  renderer.setFocused(true);
  scheduleRender();
  sendWhenReady((active) => active.focus(true));
});
input.addEventListener("blur", () => {
  renderer.setFocused(false);
  cursorDecorationAnimator.cancel();
  cursorAnimator.cancel();
  scheduleRender();
  sendWhenReady((active) => active.focus(false));
});

const resizeObserver = new ResizeObserver(scheduleResize);
resizeObserver.observe(frame);

scrollAnimator.setReducedMotion(reducedMotion.matches);
lineScrollAnimator.setReducedMotion(reducedMotion.matches);
cursorAnimator.setReducedMotion(reducedMotion.matches);
cursorDecorationAnimator.setReducedMotion(reducedMotion.matches);
reducedMotion.addEventListener("change", (event) => {
  cursorDecorationAnimator.setReducedMotion(event.matches);
  scrollAnimator.setReducedMotion(event.matches);
  lineScrollAnimator.setReducedMotion(event.matches);
  cursorAnimator.setReducedMotion(event.matches);
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    cursorDecorationAnimator.cancel();
    scrollAnimator.cancel();
    lineScrollAnimator.snap();
    cursorAnimator.cancel();
  }
});

async function start(): Promise<void> {
  await document.fonts.ready;
  const initialSize = updateViewport();
  lastRequestedSize = initialSize;
  document.documentElement.dataset.browserNvim = "ready";

  if (new URLSearchParams(location.search).has("manual")) {
    setStatus("starting", "Manual session mode");
    return;
  }

  connection = connectNvim({
    columns: initialSize.columns,
    rows: initialSize.rows,
    onStarting: () => setStatus("starting", "Attaching to Neovim"),
    onReady: (message) => {
      setStatus("ready", `Neovim ${String(message.version.major)}.${String(message.version.minor)}.${String(message.version.patch)}`);
      overlay.hidden = true;
      updateViewport();
      focusEditor();
    },
    onRedraw: (message) => {
      const commits = redrawBatcher.push(message.events);
      for (const events of commits) {
        const scrollDecision = scrollTracker.observe(events);
        const hasCursorDecorationMove =
          !scrollDecision.cancelAnimation &&
          scrollDecision.scroll === null &&
          scrollDecision.damage.length > 0 &&
          scrollCanvas.dataset.scrollState === "idle" &&
          hasPrimaryCursorRowMove(events, gridState.cursor);
        if (scrollDecision.cancelAnimation) {
          cursorDecorationAnimator.cancel();
          scrollAnimator.cancel();
        } else if (scrollDecision.scroll !== null) {
          cursorDecorationAnimator.cancel();
          if (gridState.revision !== lastRenderedRevision) {
            renderPendingState();
          }
          const cursorDecorationRegions = scrollDecision.scroll.cursorDecorationRegions ?? [];
          const scrollSource =
            cursorDecorationRegions.length === 0
              ? undefined
              : renderer.captureScrollSource(gridState, cursorDecorationRegions);
          scrollAnimator.prepare(scrollDecision.scroll, renderer.metrics, scrollSource);
        } else {
          if (scrollCanvas.dataset.scrollState !== "idle") {
            cursorDecorationAnimator.cancel();
          } else if (hasCursorDecorationMove) {
            if (gridState.revision !== lastRenderedRevision) {
              renderPendingState();
            }
            cursorDecorationAnimator.prepare();
          }
          if (scrollDecision.damage.length > 0) {
            scrollAnimator.invalidate(scrollDecision.damage);
          }
        }
        gridState.applyRedraw(events);
        const snapshot = gridState.snapshot();
        if (snapshot.placements.size > 0) {
          lineScrollAnimator.synchronize(snapshot, events, resolveGridLayouts(snapshot));
          publishLineScrollDiagnostics();
          cursorDecorationAnimator.cancel();
          scrollAnimator.cancel();
          pendingRenderRegions = null;
          continue;
        }
        const renderDamage = redrawRenderDamage(events);
        if (scrollDecision.cancelAnimation || renderDamage.forceFullRender) {
          pendingRenderRegions = null;
        } else if (pendingRenderRegions !== null) {
          pendingRenderRegions.push(...renderDamage.regions);
          if (scrollDecision.scroll !== null) {
            pendingRenderRegions.push({
              top: scrollDecision.scroll.top,
              bottom: scrollDecision.scroll.bottom,
              left: scrollDecision.scroll.left,
              right: scrollDecision.scroll.right,
            });
          }
        }
      }
      if (commits.length > 0) {
        scheduleRender();
      }
    },
    onError: (message) => {
      if (message.fatal) {
        showFailure(message.message);
      } else {
        statusLabel.textContent = message.message;
      }
    },
    onExit: (message) => {
      redrawBatcher.reset();
      scrollTracker.reset();
      cursorDecorationAnimator.cancel();
      scrollAnimator.cancel();
      lineScrollAnimator.reset();
      cursorAnimator.cancel();
      setStatus("closed", `Neovim exited${message.code === null ? "" : ` (${String(message.code)})`}`);
      overlay.dataset.state = "error";
      overlay.hidden = false;
      overlayMessage.textContent = "The Neovim session has ended. Reload to start another session.";
    },
  });
}

void start().catch((error: unknown) => showFailure(error instanceof Error ? error.message : String(error)));

window.addEventListener("beforeunload", () => {
  resizeObserver.disconnect();
  cursorDecorationAnimator.destroy();
  scrollAnimator.destroy();
  cursorAnimator.destroy();
  connection?.close();
});
window.addEventListener("resize", scheduleResize);

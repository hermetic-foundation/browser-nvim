import "./style.css";

import { consumeLaunchToken } from "./auth";
import { connectNvim, type NvimConnection } from "./connection";
import { CanvasCursorAnimator } from "./cursor";
import { FlushedRedrawBatcher, NvimGridState, PRIMARY_GRID_ID, type NvimUiSnapshot } from "./grid";
import { composedGridText, gridPointFromScreen, resolveGridLayouts, screenGridPoint } from "./layout";
import { LineScrollAnimator } from "./line_scroll";
import {
  CompositionInput,
  formatMouseModifiers,
  isBrowserPasteShortcut,
  keyboardVerticalScrollDirection,
  pointerActionToNvim,
  pointerButtonToNvim,
  wheelToNvim,
} from "./input";
import { CanvasGridRenderer, type GridDimensions } from "./renderer";
import { FramePerformanceMonitor, type FramePerformanceSnapshot } from "./performance";

function element<Type extends Element>(selector: string, constructor: { new (): Type }): Type {
  const value = document.querySelector(selector);
  if (!(value instanceof constructor)) {
    throw new Error(`Required element is missing: ${selector}`);
  }
  return value;
}

const frame = element("#editor-frame", HTMLElement);
const canvas = element("#nvim-grid", HTMLCanvasElement);
const cursorCanvas = element("#nvim-cursor-layer", HTMLCanvasElement);
const input = element("#nvim-input", HTMLTextAreaElement);
const mirror = element("#screen-reader-grid", HTMLPreElement);
const status = element("#session-status", HTMLElement);
const statusLabel = element("#status-label", HTMLElement);
const modeLabel = element("#mode-label", HTMLElement);
const sizeLabel = element("#size-label", HTMLElement);
const overlay = element("#connection-overlay", HTMLElement);
const overlayMessage = element("#overlay-message", HTMLElement);
const launchToken = consumeLaunchToken(location, history, sessionStorage);

const gridState = new NvimGridState();
const redrawBatcher = new FlushedRedrawBatcher();
const renderer = new CanvasGridRenderer(canvas, cursorCanvas);
const cursorAnimator = new CanvasCursorAnimator(cursorCanvas);
const performanceMonitor = new FramePerformanceMonitor(
  new URLSearchParams(location.search).has("profile"),
);
renderer.setProfiling(performanceMonitor.enabled);
const lineScrollAnimator = new LineScrollAnimator((timestamp) => {
  if (timestamp !== undefined) {
    performanceMonitor.recordAnimationFrame(timestamp);
  }
  const cursor = gridState.cursor;
  if (cursor !== null) {
    cursorAnimator.shiftViewport(
      lineScrollAnimator.viewportOffsetRows(cursor.grid),
      renderer.metrics,
    );
  }
  publishLineScrollDiagnostics();
  if (timestamp === undefined) {
    scheduleRender();
  } else {
    // The spring callback already runs inside requestAnimationFrame. Paint the
    // new position in this display frame instead of adding a second-frame hop.
    if (renderFrame !== null) {
      cancelAnimationFrame(renderFrame);
      renderFrame = null;
    }
    render();
  }
});
const composition = new CompositionInput();
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

let connection: NvimConnection | null = null;
let lastRequestedSize: GridDimensions | null = null;
let renderFrame: number | null = null;
let resizeFrame: number | null = null;
let activePointer: { readonly id: number; readonly button: "left" | "middle" | "right" } | null = null;
let lastVisualBell = 0;
let lastPublishedRevision = -1;
let lastInputTransform = "";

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
  canvas.dataset.lineScrollInputSources = JSON.stringify(
    Object.fromEntries(diagnostics.lastInputSources),
  );
  canvas.dataset.lineScrollVelocityImpulses = JSON.stringify(
    Object.fromEntries(diagnostics.lastVelocityImpulses),
  );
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
  const transform = `translate(${String(point.column * metrics.cellWidth)}px, ${String(point.row * metrics.lineHeight)}px)`;
  if (transform !== lastInputTransform) {
    input.style.transform = transform;
    lastInputTransform = transform;
  }
}

function publishSnapshot(snapshot: NvimUiSnapshot): void {
  positionInput(snapshot);
  if (snapshot.revision === lastPublishedRevision) {
    return;
  }
  lastPublishedRevision = snapshot.revision;
  mirror.textContent =
    snapshot.placements.size === 0 ? snapshot.primaryText : composedGridText(snapshot);
  const modeName = snapshot.mode.current?.name ?? snapshot.mode.name ?? "normal";
  modeLabel.textContent = modeName.toUpperCase();
  const grid = snapshot.primaryGrid;
  if (grid !== null) {
    sizeLabel.textContent = `${String(grid.width)} × ${String(grid.height)}`;
  }
  canvas.dataset.mouse = snapshot.mouseEnabled ? "enabled" : "disabled";

  if (snapshot.visualBellCount > lastVisualBell) {
    frame.classList.remove("visual-bell");
    void frame.offsetWidth;
    frame.classList.add("visual-bell");
    lastVisualBell = snapshot.visualBellCount;
  }
}

function render(): void {
  renderFrame = null;
  const renderStartedAt = performanceMonitor.start();
  const snapshot = renderer.render(gridState, null, lineScrollAnimator.views());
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
    lineScrollAnimator.viewportOffsetRows(snapshot.cursor?.grid ?? PRIMARY_GRID_ID),
    cursorPoint,
  );
  publishSnapshot(snapshot);
  performanceMonitor.recordRender(performanceMonitor.elapsed(renderStartedAt), renderer.frameStats);
}

function scheduleRender(): void {
  if (renderFrame === null) {
    renderFrame = requestAnimationFrame(render);
  }
}

function updateViewport(): GridDimensions {
  const bounds = frame.getBoundingClientRect();
  const dimensions = renderer.updateViewport(bounds.width, bounds.height);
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

function mouseGridPoint(clientX: number, clientY: number): { grid: number; row: number; column: number } {
  const screen = renderer.pointFromClient(clientX, clientY);
  return (
    gridPointFromScreen(resolveGridLayouts(gridState.snapshot()), screen.row, screen.column) ?? {
      grid: 0,
      row: screen.row,
      column: screen.column,
    }
  );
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
  const point = mouseGridPoint(event.clientX, event.clientY);
  sendWhenReady((active) =>
    active.mouse({
      button,
      action,
      modifiers: formatMouseModifiers(event),
      grid: point.grid,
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
  const point = mouseGridPoint(event.clientX, event.clientY);
  sendWhenReady((active) =>
    active.mouse({
      button: activePointer?.button ?? "left",
      action,
      modifiers: formatMouseModifiers(event),
      grid: point.grid,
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
  const point = mouseGridPoint(event.clientX, event.clientY);
  sendWhenReady((active) =>
    active.mouse({
      button,
      action: "release",
      modifiers: formatMouseModifiers(event),
      grid: point.grid,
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
    const point = mouseGridPoint(event.clientX, event.clientY);
    if (action === "up" || action === "down") {
      lineScrollAnimator.noteInput("wheel", action === "down" ? 1 : -1, point.grid);
    }
    sendWhenReady((active) =>
      active.mouse({
        button: "wheel",
        action,
        modifiers: formatMouseModifiers(event),
        grid: point.grid,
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
    const direction = keyboardVerticalScrollDirection(event);
    if (direction !== null) {
      lineScrollAnimator.noteInput("keyboard", direction);
    }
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
  cursorAnimator.cancel();
  scheduleRender();
  sendWhenReady((active) => active.focus(false));
});

const resizeObserver = new ResizeObserver(scheduleResize);
resizeObserver.observe(frame);

lineScrollAnimator.setReducedMotion(reducedMotion.matches);
cursorAnimator.setReducedMotion(reducedMotion.matches);
reducedMotion.addEventListener("change", (event) => {
  lineScrollAnimator.setReducedMotion(event.matches);
  cursorAnimator.setReducedMotion(event.matches);
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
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
    ...(launchToken === undefined ? {} : { token: launchToken }),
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
        const redrawStartedAt = performanceMonitor.start();
        gridState.applyRedraw(events);
        const snapshot = gridState.snapshot();
        const historyStartedAt = performanceMonitor.start();
        lineScrollAnimator.synchronize(snapshot, events, resolveGridLayouts(snapshot));
        const historySyncMs = performanceMonitor.elapsed(historyStartedAt);
        performanceMonitor.recordRedraw(
          performanceMonitor.elapsed(redrawStartedAt),
          historySyncMs,
          events.length,
        );
        publishLineScrollDiagnostics();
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

type ProfilingWindow = Window & {
  __browserNvimPerformance?: {
    readonly reset: () => void;
    readonly snapshot: () => FramePerformanceSnapshot;
  };
};

if (performanceMonitor.enabled) {
  (window as ProfilingWindow).__browserNvimPerformance = {
    reset: () => performanceMonitor.reset(),
    snapshot: () => performanceMonitor.snapshot(),
  };
  canvas.dataset.performanceProfiling = "enabled";
}

window.addEventListener("beforeunload", () => {
  resizeObserver.disconnect();
  cursorAnimator.destroy();
  connection?.close();
});
window.addEventListener("resize", scheduleResize);

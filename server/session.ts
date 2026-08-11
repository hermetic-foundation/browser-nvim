import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { TextDecoder } from "node:util";

import { decode } from "@msgpack/msgpack";
import WebSocket, { type RawData } from "ws";

import {
  MAX_TEXT_BYTES,
  PROTOCOL_VERSION,
  type ApiVersion,
  type ClientMessage,
  type ServerMessage,
} from "../shared/protocol";
import { InvalidClientMessageError, parseClientMessage } from "./messages";
import { NvimRpcClient, type RpcCloseInfo } from "./rpc";

interface ApiMetadata {
  readonly version: ApiVersion;
  readonly uiOptions: readonly string[];
}

interface ViewportGeometryTarget {
  readonly grid: number;
  readonly window: unknown;
}

interface ViewportRectangle {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

interface ViewportGeometry extends ViewportGeometryTarget {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly stationaryRectangles: readonly ViewportRectangle[];
}

interface ViewportGeometrySnapshot {
  readonly geometry: ViewportGeometry | null;
  readonly stable: boolean;
}

interface ViewportGeometryObservation {
  readonly enrichment: ViewportGeometry | null;
  readonly safeToEnrich: boolean;
  readonly snapshot: ViewportGeometrySnapshot;
}

interface WheelViewport extends ViewportGeometry {
  readonly topline: number;
}

interface WheelViewportScroll {
  readonly after: WheelViewport;
  readonly before: WheelViewport;
}

interface PendingWheelViewportScroll {
  readonly result: Promise<WheelViewportScroll | null>;
  used: boolean;
}

type ViewportGeometryResult =
  | { readonly status: "blocked" | "failed" | "unsupported" }
  | { readonly geometry: ViewportGeometry; readonly status: "ok" };

interface GridDimensions {
  readonly columns: number;
  readonly rows: number;
}

export interface NvimSessionOptions {
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly cwd: string;
  readonly closeGracePeriodMs?: number;
  readonly terminateGracePeriodMs?: number;
  readonly spawnProcess?: (
    executable: string,
    arguments_: readonly string[],
    cwd: string,
  ) => ChildProcessWithoutNullStreams;
}

const DEFAULT_CLOSE_GRACE_PERIOD_MS = 750;
const DEFAULT_TERMINATE_GRACE_PERIOD_MS = 750;
const BROWSER_NVIM_PREINIT_COMMAND = "let g:browser_nvim = v:true | setglobal scrolloff=5";
const INPUT_RETRY_DELAY_MS = 1;
const MAX_CONSECUTIVE_INPUT_STALLS = 100;
const MAX_QUEUED_CLIENT_MESSAGES = 512;
const MAX_WEBSOCKET_BUFFERED_BYTES = MAX_TEXT_BYTES * 4;
const MAX_VIEWPORT_GEOMETRY_TARGETS_PER_BATCH = 64;
const MAX_VIEWPORT_GEOMETRY_SNAPSHOTS = 256;
const VIEWPORT_GEOMETRY_BLOCKED_MARKER = "browser.nvim.viewport-geometry-blocked";
const VIEWPORT_GEOMETRY_MARKER = "browser.nvim.viewport-geometry";
const WHEEL_VIEWPORT_GEOMETRY_MARKER = "browser.nvim.wheel-viewport-geometry";
const VIEWPORT_GEOMETRY_LUA = `
local windows = ...
local tab = vim.api.nvim_get_current_tabpage()
local float_rectangles = {}

local function border_cell(border, index)
  local cell = border[index]
  if type(cell) == 'table' then
    cell = cell[1]
  end
  return type(cell) == 'string' and cell ~= ''
end

for _, visible_win in ipairs(vim.api.nvim_tabpage_list_wins(tab)) do
  local config = vim.api.nvim_win_get_config(visible_win)
  if config.relative ~= '' and not config.hide then
    local top_border = 0
    local right_border = 0
    local bottom_border = 0
    local left_border = 0
    if type(config.border) == 'string' then
      if config.border ~= '' and config.border ~= 'none' then
        top_border = 1
        right_border = 1
        bottom_border = 1
        left_border = 1
      end
    elseif type(config.border) == 'table' and #config.border > 0 then
      top_border = (border_cell(config.border, 1) or border_cell(config.border, 2) or border_cell(config.border, 3)) and 1 or 0
      right_border = (border_cell(config.border, 3) or border_cell(config.border, 4) or border_cell(config.border, 5)) and 1 or 0
      bottom_border = (border_cell(config.border, 5) or border_cell(config.border, 6) or border_cell(config.border, 7)) and 1 or 0
      left_border = (border_cell(config.border, 7) or border_cell(config.border, 8) or border_cell(config.border, 1)) and 1 or 0
    end
    local position = vim.api.nvim_win_get_position(visible_win)
    float_rectangles[#float_rectangles + 1] = {
      position[1],
      position[1] + top_border + vim.api.nvim_win_get_height(visible_win) + bottom_border,
      position[2],
      position[2] + left_border + vim.api.nvim_win_get_width(visible_win) + right_border,
    }
  end
end

local results = {}
for index, win in ipairs(windows) do
  if not vim.api.nvim_win_is_valid(win) then
    results[index] = { 'unsupported' }
  else
    local config = vim.api.nvim_win_get_config(win)
    if config.relative ~= '' or config.external or vim.api.nvim_win_get_tabpage(win) ~= tab then
      results[index] = { 'unsupported' }
    else
      local position = vim.api.nvim_win_get_position(win)
      local winbar = vim.api.nvim_get_option_value('winbar', { win = win })
      local top = position[1] + (winbar == '' and 0 or 1)
      local bottom = position[1] + vim.api.nvim_win_get_height(win)
      local left = position[2]
      local right = position[2] + vim.api.nvim_win_get_width(win)
      local stationary_rectangles = {}
      for _, rectangle in ipairs(float_rectangles) do
        if rectangle[1] < bottom and rectangle[2] > top and rectangle[3] < right and rectangle[4] > left then
          stationary_rectangles[#stationary_rectangles + 1] = {
            math.max(top, rectangle[1]),
            math.min(bottom, rectangle[2]),
            math.max(left, rectangle[3]),
            math.min(right, rectangle[4]),
          }
        end
      end
      results[index] = { 'ok', top, bottom, left, right, stationary_rectangles }
    end
  end
end
return results
`;
const WHEEL_VIEWPORT_LUA = `
local row, column = ...
local tab = vim.api.nvim_get_current_tabpage()
local windows = vim.api.nvim_tabpage_list_wins(tab)
local target = nil

for _, win in ipairs(windows) do
  local config = vim.api.nvim_win_get_config(win)
  if config.relative == '' and not config.external then
    local position = vim.api.nvim_win_get_position(win)
    local winbar = vim.api.nvim_get_option_value('winbar', { win = win })
    local top = position[1] + (winbar == '' and 0 or 1)
    local bottom = position[1] + vim.api.nvim_win_get_height(win)
    local left = position[2]
    local right = position[2] + vim.api.nvim_win_get_width(win)
    if row >= top and row < bottom and column >= left and column < right then
      target = { win, top, bottom, left, right }
      break
    end
  end
end

if target == nil then
  return { 'unsupported' }
end

local stationary = {}
for _, win in ipairs(windows) do
  local config = vim.api.nvim_win_get_config(win)
  if config.relative ~= '' and not config.hide then
    local position = vim.api.nvim_win_get_position(win)
    local top_border, right_border, bottom_border, left_border = 0, 0, 0, 0
    local function border_cell(border, index)
      local cell = border[index]
      if type(cell) == 'table' then cell = cell[1] end
      return type(cell) == 'string' and cell ~= ''
    end
    if type(config.border) == 'string' then
      if config.border ~= '' and config.border ~= 'none' then
        top_border, right_border, bottom_border, left_border = 1, 1, 1, 1
      end
    elseif type(config.border) == 'table' and #config.border > 0 then
      top_border = (border_cell(config.border, 1) or border_cell(config.border, 2) or border_cell(config.border, 3)) and 1 or 0
      right_border = (border_cell(config.border, 3) or border_cell(config.border, 4) or border_cell(config.border, 5)) and 1 or 0
      bottom_border = (border_cell(config.border, 5) or border_cell(config.border, 6) or border_cell(config.border, 7)) and 1 or 0
      left_border = (border_cell(config.border, 7) or border_cell(config.border, 8) or border_cell(config.border, 1)) and 1 or 0
    end
    local rectangle = {
      position[1],
      position[1] + top_border + vim.api.nvim_win_get_height(win) + bottom_border,
      position[2],
      position[2] + left_border + vim.api.nvim_win_get_width(win) + right_border,
    }
    if rectangle[1] < target[3] and rectangle[2] > target[2] and rectangle[3] < target[5] and rectangle[4] > target[4] then
      stationary[#stationary + 1] = {
        math.max(target[2], rectangle[1]),
        math.min(target[3], rectangle[2]),
        math.max(target[4], rectangle[3]),
        math.min(target[5], rectangle[4]),
      }
    end
  end
end

local topline = vim.api.nvim_win_call(target[1], function()
  return vim.fn.winsaveview().topline
end)
return { 'ok', target[1], topline, target[2], target[3], target[4], target[5], stationary }
`;

export interface SessionDiagnostics {
  readonly pid: number | null;
  readonly attached: boolean;
  readonly uis: readonly unknown[];
  readonly bufferLines: readonly string[];
  readonly mode: unknown;
  readonly closed: boolean;
}

function defaultSpawn(
  executable: string,
  arguments_: readonly string[],
  cwd: string,
): ChildProcessWithoutNullStreams {
  return spawn(executable, arguments_, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function nvimHandleId(value: unknown): number | null {
  if (integer(value)) {
    return value;
  }
  if (typeof value !== "object" || value === null || !("data" in value)) {
    return null;
  }
  const data = (value as { readonly data?: unknown }).data;
  if (!(data instanceof Uint8Array)) {
    return null;
  }
  try {
    const decoded = decode(data);
    return integer(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function viewportGeometryKey(target: ViewportGeometryTarget): string {
  const window = nvimHandleId(target.window);
  return `${String(target.grid)}:${String(window ?? "invalid")}`;
}

function viewportGeometryTargets(events: readonly unknown[]): ViewportGeometryTarget[] {
  const targets = new Map<string, ViewportGeometryTarget>();
  for (const rawEvent of events) {
    if (!Array.isArray(rawEvent) || rawEvent[0] !== "win_viewport") {
      continue;
    }
    for (let index = 1; index < rawEvent.length; index += 1) {
      const parameters = rawEvent[index];
      if (!Array.isArray(parameters)) {
        continue;
      }
      const grid = parameters[0];
      const window = parameters[1];
      if (!integer(grid) || nvimHandleId(window) === null) {
        continue;
      }
      const target = { grid, window };
      targets.set(viewportGeometryKey(target), target);
    }
  }
  return [...targets.values()];
}

function semanticViewportGeometryKeys(events: readonly unknown[]): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const rawEvent of events) {
    if (!Array.isArray(rawEvent) || rawEvent[0] !== "win_viewport") {
      continue;
    }
    for (let index = 1; index < rawEvent.length; index += 1) {
      const parameters = rawEvent[index];
      if (!Array.isArray(parameters)) {
        continue;
      }
      const grid = parameters[0];
      const window = parameters[1];
      const scrollDelta = parameters[7];
      if (
        integer(grid) &&
        nvimHandleId(window) !== null &&
        integer(scrollDelta) &&
        scrollDelta !== 0 &&
        parameters[8] !== VIEWPORT_GEOMETRY_MARKER &&
        parameters[8] !== WHEEL_VIEWPORT_GEOMETRY_MARKER &&
        parameters[8] !== VIEWPORT_GEOMETRY_BLOCKED_MARKER
      ) {
        keys.add(viewportGeometryKey({ grid, window }));
      }
    }
  }
  return keys;
}

function primaryGridDimensionsUpdate(events: readonly unknown[]): GridDimensions | null | undefined {
  let update: GridDimensions | null | undefined;
  for (const rawEvent of events) {
    if (!Array.isArray(rawEvent)) {
      continue;
    }
    if (rawEvent[0] === "grid_destroy") {
      if (rawEvent.slice(1).some((parameters) => Array.isArray(parameters) && parameters[0] === 1)) {
        update = null;
      }
      continue;
    }
    if (rawEvent[0] !== "grid_resize") {
      continue;
    }
    for (let index = 1; index < rawEvent.length; index += 1) {
      const parameters = rawEvent[index];
      if (!Array.isArray(parameters) || parameters[0] !== 1) {
        continue;
      }
      const columns = parameters[1];
      const rows = parameters[2];
      update = integer(columns) && columns > 0 && integer(rows) && rows > 0 ? { columns, rows } : null;
    }
  }
  return update;
}

function compareViewportRectangles(left: ViewportRectangle, right: ViewportRectangle): number {
  return left.top - right.top || left.bottom - right.bottom || left.left - right.left || left.right - right.right;
}

function normalizeViewportRectangles(
  rectangles: readonly ViewportRectangle[],
): readonly ViewportRectangle[] {
  const unique = new Map<string, ViewportRectangle>();
  for (const rectangle of rectangles) {
    unique.set(
      `${String(rectangle.top)}:${String(rectangle.bottom)}:${String(rectangle.left)}:${String(rectangle.right)}`,
      rectangle,
    );
  }
  return [...unique.values()].sort(compareViewportRectangles);
}

function parseViewportRectangle(value: unknown, bounds: ViewportRectangle): ViewportRectangle | null {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(integer)) {
    return null;
  }
  const [top, bottom, left, right] = value as [number, number, number, number];
  if (
    top < bounds.top ||
    bottom > bounds.bottom ||
    left < bounds.left ||
    right > bounds.right ||
    bottom <= top ||
    right <= left
  ) {
    return null;
  }
  return { top, bottom, left, right };
}

function parseViewportGeometry(value: unknown, target: ViewportGeometryTarget): ViewportGeometry | null {
  if (!Array.isArray(value) || value.length !== 5) {
    return null;
  }
  const [top, bottom, left, right, rawRectangles] = value;
  if (
    !integer(top) ||
    !integer(bottom) ||
    !integer(left) ||
    !integer(right) ||
    top < 0 ||
    left < 0 ||
    bottom <= top ||
    right <= left ||
    !Array.isArray(rawRectangles)
  ) {
    return null;
  }
  const bounds = { top, bottom, left, right };
  const rectangles: ViewportRectangle[] = [];
  for (const rawRectangle of rawRectangles) {
    const rectangle = parseViewportRectangle(rawRectangle, bounds);
    if (rectangle === null) {
      return null;
    }
    rectangles.push(rectangle);
  }
  return {
    ...target,
    ...bounds,
    stationaryRectangles: normalizeViewportRectangles(rectangles),
  };
}

function parseViewportGeometryResults(
  value: unknown,
  targets: readonly ViewportGeometryTarget[],
): readonly ViewportGeometryResult[] | null {
  if (!Array.isArray(value) || value.length !== targets.length) {
    return null;
  }
  const results: ViewportGeometryResult[] = [];
  for (let index = 0; index < targets.length; index += 1) {
    const rawResult = value[index];
    if (!Array.isArray(rawResult)) {
      return null;
    }
    const status = rawResult[0];
    if (status === "blocked" || status === "unsupported") {
      if (rawResult.length !== 1) {
        return null;
      }
      results.push({ status });
      continue;
    }
    if (status !== "ok") {
      return null;
    }
    const target = targets[index];
    if (target === undefined) {
      return null;
    }
    const geometry = parseViewportGeometry(rawResult.slice(1), target);
    if (geometry === null) {
      return null;
    }
    results.push({ geometry, status });
  }
  return results;
}

function parseWheelViewport(value: unknown): WheelViewport | null {
  if (!Array.isArray(value) || value[0] !== "ok" || value.length !== 8) {
    return null;
  }
  const [, window, topline, top, bottom, left, right, rawRectangles] = value;
  if (!integer(topline) || topline < 1) {
    return null;
  }
  const geometry = parseViewportGeometry([top, bottom, left, right, rawRectangles], {
    grid: 1,
    window,
  });
  return geometry === null ? null : { ...geometry, topline };
}

function wheelViewportScroll(before: WheelViewport | null, after: WheelViewport | null): WheelViewportScroll | null {
  return before !== null &&
    after !== null &&
    sameViewportBounds(before, after) &&
    before.topline !== after.topline
    ? { before, after }
    : null;
}

function hasPrimaryGridScroll(events: readonly unknown[]): boolean {
  return events.some(
    (event) =>
      Array.isArray(event) &&
      event[0] === "grid_scroll" &&
      event.slice(1).some((parameters) => Array.isArray(parameters) && parameters[0] === 1),
  );
}

function hasViewportDamage(events: readonly unknown[], geometry: ViewportGeometry): boolean {
  for (const event of events) {
    if (!Array.isArray(event) || event[0] !== "grid_line") {
      continue;
    }
    for (const parameters of event.slice(1)) {
      if (!Array.isArray(parameters) || parameters[0] !== 1) {
        continue;
      }
      const row = parameters[1];
      const column = parameters[2];
      const cells = parameters[3];
      if (!integer(row) || !integer(column) || !Array.isArray(cells)) {
        continue;
      }
      const width = cells.reduce<number>((total, cell) => {
        if (!Array.isArray(cell)) {
          return total;
        }
        const repeat = cell[2];
        return total + (integer(repeat) && repeat > 0 ? repeat : 1);
      }, 0);
      if (row >= geometry.top && row < geometry.bottom && column < geometry.right && column + width > geometry.left) {
        return true;
      }
    }
  }
  return false;
}

function enrichWheelViewportScroll(
  events: readonly unknown[],
  scroll: WheelViewportScroll,
): readonly unknown[] {
  if (hasPrimaryGridScroll(events) || !hasViewportDamage(events, scroll.after)) {
    return events;
  }
  const rowDelta = scroll.after.topline - scroll.before.topline;
  const stationaryRectangles = normalizeViewportRectangles([
    ...scroll.before.stationaryRectangles,
    ...scroll.after.stationaryRectangles,
  ]);
  const parameters = [
    1,
    scroll.after.window,
    scroll.after.topline - 1,
    scroll.after.topline - 1 + (scroll.after.bottom - scroll.after.top),
    0,
    0,
    0,
    rowDelta,
    WHEEL_VIEWPORT_GEOMETRY_MARKER,
    scroll.after.top,
    scroll.after.bottom,
    scroll.after.left,
    scroll.after.right,
    stationaryRectangles.map((rectangle) => [
      rectangle.top,
      rectangle.bottom,
      rectangle.left,
      rectangle.right,
    ]),
  ];
  const flushIndex = events.findIndex((event) => Array.isArray(event) && event[0] === "flush");
  const enriched = [...events];
  enriched.splice(flushIndex < 0 ? enriched.length : flushIndex, 0, ["win_viewport", parameters]);
  return enriched;
}

function geometryFitsGrid(geometry: ViewportGeometry, dimensions: GridDimensions | null): boolean {
  return (
    dimensions !== null &&
    geometry.bottom <= dimensions.rows &&
    geometry.right <= dimensions.columns
  );
}

function sameViewportBounds(left: ViewportGeometry | null, right: ViewportGeometry | null): boolean {
  return (
    left !== null &&
    right !== null &&
    left.grid === right.grid &&
    nvimHandleId(left.window) === nvimHandleId(right.window) &&
    left.top === right.top &&
    left.bottom === right.bottom &&
    left.left === right.left &&
    left.right === right.right
  );
}

function observeViewportGeometry(
  previous: ViewportGeometrySnapshot | undefined,
  geometry: ViewportGeometry | null,
): ViewportGeometryObservation {
  if (previous === undefined) {
    return {
      enrichment: null,
      safeToEnrich: false,
      snapshot: { geometry, stable: true },
    };
  }
  if (!sameViewportBounds(previous.geometry, geometry)) {
    return {
      enrichment: null,
      safeToEnrich: false,
      snapshot: { geometry, stable: false },
    };
  }
  const current = geometry as ViewportGeometry;
  const prior = previous.geometry as ViewportGeometry;
  const enrichment = {
    ...current,
    stationaryRectangles: normalizeViewportRectangles([
      ...prior.stationaryRectangles,
      ...current.stationaryRectangles,
    ]),
  };
  return {
    enrichment,
    safeToEnrich: true,
    snapshot: { geometry: current, stable: true },
  };
}

function enrichViewportEvents(
  events: readonly unknown[],
  geometries: ReadonlyMap<string, ViewportGeometry>,
  blockedKeys: ReadonlySet<string> = new Set(),
): readonly unknown[] {
  return events.map((rawEvent) => {
    if (!Array.isArray(rawEvent) || rawEvent[0] !== "win_viewport") {
      return rawEvent;
    }
    return rawEvent.map((parameters, index) => {
      if (index === 0 || !Array.isArray(parameters)) {
        return parameters;
      }
      const grid = parameters[0];
      const window = parameters[1];
      const scrollDelta = parameters[7];
      if (
        !integer(grid) ||
        nvimHandleId(window) === null ||
        !integer(scrollDelta) ||
        scrollDelta === 0 ||
        parameters[8] === VIEWPORT_GEOMETRY_MARKER ||
        parameters[8] === WHEEL_VIEWPORT_GEOMETRY_MARKER ||
        parameters[8] === VIEWPORT_GEOMETRY_BLOCKED_MARKER
      ) {
        return parameters;
      }
      const key = viewportGeometryKey({ grid, window });
      const geometry = geometries.get(key);
      if (geometry !== undefined) {
        return [
          ...parameters,
        VIEWPORT_GEOMETRY_MARKER,
          geometry.top,
          geometry.bottom,
          geometry.left,
          geometry.right,
          geometry.stationaryRectangles.map((rectangle) => [
            rectangle.top,
            rectangle.bottom,
            rectangle.left,
            rectangle.right,
          ]),
        ];
      }
      return blockedKeys.has(key) ? [...parameters, VIEWPORT_GEOMETRY_BLOCKED_MARKER] : parameters;
    });
  });
}

function parseApiMetadata(value: unknown): ApiMetadata {
  if (!Array.isArray(value) || value.length < 2) {
    throw new Error("Neovim returned malformed API metadata");
  }
  const metadata = value[1];
  if (typeof metadata !== "object" || metadata === null) {
    throw new Error("Neovim API metadata is not an object");
  }

  const candidate = metadata as { readonly version?: unknown; readonly ui_options?: unknown };
  const version = candidate.version;
  if (typeof version !== "object" || version === null) {
    throw new Error("Neovim API metadata has no version");
  }
  const fields = version as Record<string, unknown>;
  if (
    typeof fields.major !== "number" ||
    typeof fields.minor !== "number" ||
    typeof fields.patch !== "number"
  ) {
    throw new Error("Neovim API version is malformed");
  }
  if (!Array.isArray(candidate.ui_options) || !candidate.ui_options.every((option) => typeof option === "string")) {
    throw new Error("Neovim API metadata has malformed UI options");
  }

  return {
    version: {
      major: fields.major,
      minor: fields.minor,
      patch: fields.patch,
      ...(typeof fields.prerelease === "boolean" ? { prerelease: fields.prerelease } : {}),
    },
    uiOptions: candidate.ui_options,
  };
}

function remainingInputAfterBytes(input: string, consumedBytes: number): string {
  if (!Number.isSafeInteger(consumedBytes) || consumedBytes < 0) {
    throw new Error(`nvim_input returned an invalid byte count: ${String(consumedBytes)}`);
  }
  const totalBytes = Buffer.byteLength(input, "utf8");
  if (consumedBytes > totalBytes) {
    throw new Error(`nvim_input consumed ${consumedBytes} bytes from a ${totalBytes}-byte input`);
  }
  if (consumedBytes === totalBytes) {
    return "";
  }
  if (consumedBytes === 0) {
    throw new Error("nvim_input made no progress");
  }

  let byteOffset = 0;
  let stringOffset = 0;
  for (const character of input) {
    byteOffset += Buffer.byteLength(character, "utf8");
    stringOffset += character.length;
    if (byteOffset === consumedBytes) {
      return input.slice(stringOffset);
    }
    if (byteOffset > consumedBytes) {
      throw new Error("nvim_input stopped in the middle of a UTF-8 character");
    }
  }
  throw new Error("nvim_input returned an inconsistent byte count");
}

async function writeNvimInput(
  input: string,
  request: (remaining: string) => Promise<number>,
  wait: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, INPUT_RETRY_DELAY_MS)),
  maximumStalls = MAX_CONSECUTIVE_INPUT_STALLS,
): Promise<void> {
  let remaining = input;
  let consecutiveStalls = 0;
  while (remaining.length > 0) {
    const consumedBytes = await request(remaining);
    if (consumedBytes === 0) {
      consecutiveStalls += 1;
      if (consecutiveStalls > maximumStalls) {
        throw new Error(`nvim_input made no progress after ${String(maximumStalls)} retries`);
      }
      await wait();
      continue;
    }
    consecutiveStalls = 0;
    remaining = remainingInputAfterBytes(remaining, consumedBytes);
  }
}

export class NvimSession {
  public readonly closed: Promise<RpcCloseInfo>;
  public readonly ready: Promise<void>;

  private readonly socket: WebSocket;
  private readonly process: ChildProcessWithoutNullStreams;
  private readonly rpc: NvimRpcClient;
  private readonly metadata: Promise<ApiMetadata>;
  private readonly closeGracePeriodMs: number;
  private readonly terminateGracePeriodMs: number;
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private operationQueue: Promise<void> = Promise.resolve();
  private redrawSendQueue: Promise<void> = Promise.resolve();
  private readonly viewportGeometrySnapshots = new Map<string, ViewportGeometrySnapshot>();
  private pendingWheelViewportScroll: PendingWheelViewportScroll | null = null;
  private viewportGeometryGeneration = 0;
  private primaryGridDimensions: GridDimensions | null = null;
  private queuedClientMessages = 0;
  private attached = false;
  private closing = false;
  private readySettled = false;

  public constructor(socket: WebSocket, options: NvimSessionOptions) {
    this.socket = socket;
    const spawnProcess = options.spawnProcess ?? defaultSpawn;
    this.process = spawnProcess(
      options.executable,
      ["--embed", "--cmd", BROWSER_NVIM_PREINIT_COMMAND, ...options.arguments],
      options.cwd,
    );
    this.rpc = new NvimRpcClient(this.process);
    this.closeGracePeriodMs = options.closeGracePeriodMs ?? DEFAULT_CLOSE_GRACE_PERIOD_MS;
    this.terminateGracePeriodMs = options.terminateGracePeriodMs ?? DEFAULT_TERMINATE_GRACE_PERIOD_MS;
    this.closed = this.rpc.closed;
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    void this.ready.catch(() => undefined);

    this.process.stderr.setEncoding("utf8");
    this.process.stderr.on("data", (chunk: string | Buffer) => {
      const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      if (text.trim().length > 0) {
        console.error(`[nvim ${String(this.process.pid ?? "unstarted")}] ${text.trimEnd()}`);
      }
    });

    this.rpc.on("notification", (method, parameters) => this.handleNotification(method, parameters));
    this.socket.on("message", (data, isBinary) => this.enqueueMessage(data, isBinary));
    this.socket.once("close", () => {
      void this.close();
    });
    this.socket.once("error", () => {
      void this.close();
    });

    this.send({ type: "starting", protocolVersion: PROTOCOL_VERSION });
    this.metadata = this.initialize();
    void this.metadata.catch((error: unknown) => this.fail(error));
    void this.closed.then((info) => this.handleClosed(info));
  }

  public close(): Promise<RpcCloseInfo> {
    if (!this.closing) {
      this.closing = true;
      this.rejectReadyOnce(new Error("Neovim session closed before UI attachment"));
      void this.rpc.close();

      const terminate = setTimeout(() => this.signalProcess("SIGTERM"), this.closeGracePeriodMs);
      const kill = setTimeout(
        () => this.signalProcess("SIGKILL"),
        this.closeGracePeriodMs + this.terminateGracePeriodMs,
      );
      void this.closed.finally(() => {
        clearTimeout(terminate);
        clearTimeout(kill);
      });
    }
    return this.closed;
  }

  public async diagnostics(): Promise<SessionDiagnostics> {
    if (!this.attached || this.rpc.isClosed) {
      return {
        pid: this.process.pid ?? null,
        attached: this.attached,
        uis: [],
        bufferLines: [],
        mode: null,
        closed: this.rpc.isClosed,
      };
    }

    const [uis, bufferLines, mode] = await Promise.all([
      this.rpc.request<unknown[]>("nvim_list_uis"),
      this.rpc.request<string[]>("nvim_buf_get_lines", [0, 0, -1, true]),
      this.rpc.request<unknown>("nvim_get_mode"),
    ]);
    return {
      pid: this.process.pid ?? null,
      attached: true,
      uis,
      bufferLines,
      mode,
      closed: false,
    };
  }

  private async initialize(): Promise<ApiMetadata> {
    const metadata = parseApiMetadata(await this.rpc.request("nvim_get_api_info"));
    await this.rpc.request("nvim_set_client_info", [
      "browser.nvim",
      { major: 0, minor: 1, patch: 0 },
      "ui",
      {},
      {
        license: "MIT",
        website: "https://github.com/hermetic-foundation/browser-nvim",
      },
    ]);
    return metadata;
  }

  private enqueueMessage(data: RawData, isBinary: boolean): void {
    if (this.closing) {
      return;
    }
    if (this.queuedClientMessages >= MAX_QUEUED_CLIENT_MESSAGES) {
      this.send({ type: "error", message: "Too many queued client messages", fatal: true });
      if (this.socket.readyState === WebSocket.OPEN) {
        this.socket.close(1008, "client message queue exceeded");
      }
      void this.close();
      return;
    }
    this.queuedClientMessages += 1;
    this.operationQueue = this.operationQueue
      .then(async () => {
        if (isBinary) {
          throw new InvalidClientMessageError("binary WebSocket messages are not supported");
        }
        const message = parseClientMessage(data);
        try {
          await this.handleMessage(message);
        } catch (error: unknown) {
          if (message.type === "attach") {
            this.fail(error);
          } else {
            this.send({ type: "error", message: errorMessage(error), fatal: false });
          }
        }
      })
      .catch((error: unknown) => {
        if (!this.closing) {
          this.send({ type: "error", message: errorMessage(error), fatal: false });
        }
      })
      .finally(() => {
        this.queuedClientMessages -= 1;
      });
  }

  private async handleMessage(message: ClientMessage): Promise<void> {
    if (message.type === "attach") {
      await this.attach(message.columns, message.rows);
      return;
    }
    if (!this.attached) {
      throw new Error("attach must be the first UI message");
    }

    switch (message.type) {
      case "input":
        await this.input(message.keys);
        return;
      case "paste":
        await this.rpc.request("nvim_paste", [message.text, false, -1]);
        return;
      case "resize":
        await this.rpc.request("nvim_ui_try_resize", [message.columns, message.rows]);
        return;
      case "mouse":
        if (message.button === "wheel" && (message.action === "up" || message.action === "down")) {
          await this.wheel(message);
        } else {
          await this.rpc.request("nvim_input_mouse", [
            message.button,
            message.action,
            message.modifiers,
            message.grid,
            message.row,
            message.column,
          ]);
        }
        return;
      case "focus":
        await this.rpc.request("nvim_ui_set_focus", [message.focused]);
        return;
    }
  }

  private async attach(columns: number, rows: number): Promise<void> {
    if (this.attached) {
      throw new Error("Neovim UI is already attached");
    }
    const metadata = await this.metadata;
    if (!metadata.uiOptions.includes("ext_linegrid")) {
      throw new Error("This Neovim version does not support ext_linegrid");
    }
    if (!metadata.uiOptions.includes("ext_multigrid")) {
      throw new Error("This Neovim version does not support ext_multigrid");
    }

    await this.rpc.request("nvim_ui_attach", [
      columns,
      rows,
      { rgb: true, ext_linegrid: true, ext_multigrid: true },
    ]);
    this.attached = true;
    this.resolveReadyOnce();
    this.send({
      type: "ready",
      protocolVersion: PROTOCOL_VERSION,
      version: metadata.version,
      uiOptions: metadata.uiOptions,
    });
  }

  private async input(keys: string): Promise<void> {
    await writeNvimInput(keys, (remaining) => this.rpc.request<number>("nvim_input", [remaining]));
  }

  private async wheel(message: Extract<ClientMessage, { readonly type: "mouse" }>): Promise<void> {
    const before = await this.resolveWheelViewport(message.row, message.column).catch(() => null);
    let resolveScroll!: (scroll: WheelViewportScroll | null) => void;
    const pending: PendingWheelViewportScroll = {
      result: new Promise((resolve) => {
        resolveScroll = resolve;
      }),
      used: false,
    };
    this.pendingWheelViewportScroll = pending;
    try {
      await this.rpc.request("nvim_input_mouse", [
        message.button,
        message.action,
        message.modifiers,
        message.grid,
        message.row,
        message.column,
      ]);
      let after: WheelViewport | null = null;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, INPUT_RETRY_DELAY_MS));
        after = await this.resolveWheelViewport(message.row, message.column).catch(() => null);
        if (wheelViewportScroll(before, after) !== null || after === null) {
          break;
        }
      }
      resolveScroll(wheelViewportScroll(before, after));
    } catch (error: unknown) {
      resolveScroll(null);
      throw error;
    }
  }

  private async resolveWheelViewport(row: number, column: number): Promise<WheelViewport | null> {
    const value = await this.rpc.request<unknown>("nvim_exec_lua", [WHEEL_VIEWPORT_LUA, [row, column]]);
    return parseWheelViewport(value);
  }

  private handleNotification(method: string, parameters: readonly unknown[]): void {
    if (method === "redraw") {
      const dimensionsUpdate = primaryGridDimensionsUpdate(parameters);
      if (dimensionsUpdate !== undefined) {
        this.viewportGeometryGeneration += 1;
        this.viewportGeometrySnapshots.clear();
        this.primaryGridDimensions = dimensionsUpdate;
      }
      const generation = this.viewportGeometryGeneration;
      const pendingWheelViewportScroll = this.pendingWheelViewportScroll;
      this.redrawSendQueue = this.redrawSendQueue.then(async () => {
        const events = await this.enrichRedraw(parameters, generation, pendingWheelViewportScroll).catch(
          () => parameters,
        );
        this.send({ type: "redraw", events });
      });
      return;
    }
    if (method === "nvim_error_event") {
      const message = parameters.length > 1 ? String(parameters[1]) : "Neovim reported an error";
      this.send({ type: "error", message, fatal: false });
    }
  }

  private async enrichRedraw(
    events: readonly unknown[],
    generation: number,
    pendingWheelViewportScroll: PendingWheelViewportScroll | null = null,
  ): Promise<readonly unknown[]> {
    let enrichedEvents = events;
    if (pendingWheelViewportScroll !== null && !pendingWheelViewportScroll.used) {
      const wheelScroll = await pendingWheelViewportScroll.result;
      const viewportDamaged = wheelScroll !== null && hasViewportDamage(events, wheelScroll.after);
      if (viewportDamaged) {
        pendingWheelViewportScroll.used = true;
        enrichedEvents = enrichWheelViewportScroll(events, wheelScroll as WheelViewportScroll);
      } else if (events.some((event) => Array.isArray(event) && event[0] === "flush")) {
        pendingWheelViewportScroll.used = true;
      }
    }
    const semanticKeys = semanticViewportGeometryKeys(enrichedEvents);
    const blockedKeys = new Set(semanticKeys);
    if (generation !== this.viewportGeometryGeneration) {
      return enrichViewportEvents(enrichedEvents, new Map(), blockedKeys);
    }
    const targets = viewportGeometryTargets(enrichedEvents);
    const queriedTargets = targets.filter((target) => {
      const key = viewportGeometryKey(target);
      const snapshot = this.viewportGeometrySnapshots.get(key);
      return semanticKeys.has(key) || snapshot === undefined || !snapshot.stable;
    });
    if (queriedTargets.length === 0) {
      return enrichedEvents;
    }
    if (queriedTargets.length > MAX_VIEWPORT_GEOMETRY_TARGETS_PER_BATCH) {
      return enrichViewportEvents(enrichedEvents, new Map(), blockedKeys);
    }

    const geometries = new Map<string, ViewportGeometry>();
    const results = await this.resolveViewportGeometries(queriedTargets);
    if (generation !== this.viewportGeometryGeneration) {
      return enrichViewportEvents(events, new Map(), blockedKeys);
    }
    for (let index = 0; index < queriedTargets.length; index += 1) {
      const target = queriedTargets[index];
      const result = results[index];
      if (target === undefined || result === undefined || result.status === "blocked" || result.status === "failed") {
        continue;
      }
      const key = viewportGeometryKey(target);
      const geometry = result.status === "ok" && geometryFitsGrid(result.geometry, this.primaryGridDimensions)
        ? result.geometry
        : null;
      const observation = observeViewportGeometry(this.viewportGeometrySnapshots.get(key), geometry);
      this.rememberViewportGeometry(key, observation.snapshot);
      if (semanticKeys.has(key) && observation.safeToEnrich && observation.enrichment !== null) {
        geometries.set(key, observation.enrichment);
        blockedKeys.delete(key);
      }
    }
    return geometries.size === 0 && blockedKeys.size === 0
      ? enrichedEvents
      : enrichViewportEvents(enrichedEvents, geometries, blockedKeys);
  }

  private async resolveViewportGeometries(
    targets: readonly ViewportGeometryTarget[],
  ): Promise<readonly ViewportGeometryResult[]> {
    try {
      const value = await this.rpc.request<unknown>("nvim_exec_lua", [
        VIEWPORT_GEOMETRY_LUA,
        [targets.map((target) => target.window)],
      ]);
      return parseViewportGeometryResults(value, targets) ?? targets.map(() => ({ status: "failed" as const }));
    } catch {
      return targets.map(() => ({ status: "failed" as const }));
    }
  }

  private rememberViewportGeometry(key: string, snapshot: ViewportGeometrySnapshot): void {
    this.viewportGeometrySnapshots.delete(key);
    this.viewportGeometrySnapshots.set(key, snapshot);
    if (this.viewportGeometrySnapshots.size > MAX_VIEWPORT_GEOMETRY_SNAPSHOTS) {
      const oldestKey = this.viewportGeometrySnapshots.keys().next().value as string | undefined;
      if (oldestKey !== undefined) {
        this.viewportGeometrySnapshots.delete(oldestKey);
      }
    }
  }

  private handleClosed(info: RpcCloseInfo): void {
    this.rejectReadyOnce(info.error ?? new Error("Neovim exited before UI attachment"));
    this.send({
      type: "exit",
      code: info.code,
      signal: info.signal,
    });
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.close(info.requested ? 1000 : 1011, info.requested ? "session closed" : "Neovim exited");
    }
  }

  private fail(error: unknown): void {
    if (this.closing) {
      return;
    }
    const failure = error instanceof Error ? error : new Error(String(error));
    this.send({ type: "error", message: failure.message, fatal: true });
    this.rejectReadyOnce(failure);
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.close(1011, "Neovim session failed");
    }
    void this.close();
  }

  private send(message: ServerMessage): void {
    if (this.socket.readyState === WebSocket.OPEN) {
      if (this.socket.bufferedAmount > MAX_WEBSOCKET_BUFFERED_BYTES) {
        this.socket.close(1013, "browser is not consuming UI updates");
        void this.close();
        return;
      }
      this.socket.send(JSON.stringify(message));
    }
  }

  private signalProcess(signal: NodeJS.Signals): void {
    if (this.rpc.isClosed) {
      return;
    }
    try {
      this.process.kill(signal);
    } catch {
      // Process exit and escalation timers can race. The next close event or
      // escalation step remains responsible for settling the session.
    }
  }

  private resolveReadyOnce(): void {
    if (!this.readySettled) {
      this.readySettled = true;
      this.resolveReady();
    }
  }

  private rejectReadyOnce(error: Error): void {
    if (!this.readySettled) {
      this.readySettled = true;
      this.rejectReady(error);
    }
  }
}

export function createNvimSession(socket: WebSocket, options: NvimSessionOptions): NvimSession {
  return new NvimSession(socket, options);
}

export const sessionInternals = {
  enrichWheelViewportScroll,
  enrichViewportEvents,
  geometryFitsGrid,
  hasViewportDamage,
  observeViewportGeometry,
  parseApiMetadata,
  parseViewportGeometry,
  parseViewportGeometryResults,
  parseWheelViewport,
  primaryGridDimensionsUpdate,
  remainingInputAfterBytes,
  viewportGeometryTargets,
  wheelViewportScroll,
  writeNvimInput,
};

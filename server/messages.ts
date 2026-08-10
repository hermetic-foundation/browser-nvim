import type { RawData } from "ws";

import {
  MAX_GRID_COLUMNS,
  MAX_GRID_ROWS,
  MAX_TEXT_BYTES,
  MIN_GRID_COLUMNS,
  MIN_GRID_ROWS,
  type ClientMessage,
  type MouseAction,
  type MouseButton,
} from "../shared/protocol";

const mouseButtons = new Set<MouseButton>(["left", "middle", "right", "wheel"]);
const mouseActions = new Set<MouseAction>(["press", "drag", "release", "up", "down", "left", "right"]);
const modifierPattern = /^(?:(?:S|C|A|D)-)*$/;

export class InvalidClientMessageError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "InvalidClientMessageError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertInteger(value: unknown, name: string, minimum: number, maximum: number): number {
  if (!Number.isInteger(value) || typeof value !== "number" || value < minimum || value > maximum) {
    throw new InvalidClientMessageError(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function assertText(value: unknown, name: string): string {
  if (typeof value !== "string") {
    throw new InvalidClientMessageError(`${name} must be a string`);
  }
  if (Buffer.byteLength(value, "utf8") > MAX_TEXT_BYTES) {
    throw new InvalidClientMessageError(`${name} exceeds the ${MAX_TEXT_BYTES}-byte limit`);
  }
  return value;
}

function parseGridSize(value: Record<string, unknown>): { columns: number; rows: number } {
  return {
    columns: assertInteger(value.columns, "columns", MIN_GRID_COLUMNS, MAX_GRID_COLUMNS),
    rows: assertInteger(value.rows, "rows", MIN_GRID_ROWS, MAX_GRID_ROWS),
  };
}

export function parseClientMessage(raw: RawData | string): ClientMessage {
  let decoded: unknown;
  try {
    decoded = JSON.parse(typeof raw === "string" ? raw : raw.toString());
  } catch {
    throw new InvalidClientMessageError("message must be valid JSON");
  }

  if (!isRecord(decoded) || typeof decoded.type !== "string") {
    throw new InvalidClientMessageError("message must be an object with a type");
  }

  switch (decoded.type) {
    case "attach":
      return { type: "attach", ...parseGridSize(decoded) };
    case "resize":
      return { type: "resize", ...parseGridSize(decoded) };
    case "input":
      return { type: "input", keys: assertText(decoded.keys, "keys") };
    case "paste":
      return { type: "paste", text: assertText(decoded.text, "text") };
    case "focus":
      if (typeof decoded.focused !== "boolean") {
        throw new InvalidClientMessageError("focused must be a boolean");
      }
      return { type: "focus", focused: decoded.focused };
    case "mouse": {
      if (typeof decoded.button !== "string" || !mouseButtons.has(decoded.button as MouseButton)) {
        throw new InvalidClientMessageError("button is not supported");
      }
      if (typeof decoded.action !== "string" || !mouseActions.has(decoded.action as MouseAction)) {
        throw new InvalidClientMessageError("action is not supported");
      }
      if (typeof decoded.modifiers !== "string" || !modifierPattern.test(decoded.modifiers)) {
        throw new InvalidClientMessageError("modifiers must use Neovim's S-C-A-D- form");
      }
      return {
        type: "mouse",
        button: decoded.button as MouseButton,
        action: decoded.action as MouseAction,
        modifiers: decoded.modifiers,
        grid: assertInteger(decoded.grid, "grid", 0, Number.MAX_SAFE_INTEGER),
        row: assertInteger(decoded.row, "row", 0, MAX_GRID_ROWS - 1),
        column: assertInteger(decoded.column, "column", 0, MAX_GRID_COLUMNS - 1),
      };
    }
    default:
      throw new InvalidClientMessageError(`unsupported message type: ${decoded.type}`);
  }
}


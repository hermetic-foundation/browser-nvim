export const PROTOCOL_VERSION = 1;
export const MIN_GRID_COLUMNS = 12;
export const MIN_GRID_ROWS = 3;
export const MAX_GRID_COLUMNS = 1_000;
export const MAX_GRID_ROWS = 500;
export const MAX_TEXT_BYTES = 1024 * 1024;

export type MouseButton = "left" | "middle" | "right" | "wheel";
export type MouseAction = "press" | "drag" | "release" | "up" | "down" | "left" | "right";

export interface AttachMessage {
  readonly type: "attach";
  readonly columns: number;
  readonly rows: number;
}

export interface InputMessage {
  readonly type: "input";
  readonly keys: string;
}

export interface PasteMessage {
  readonly type: "paste";
  readonly text: string;
}

export interface ResizeMessage {
  readonly type: "resize";
  readonly columns: number;
  readonly rows: number;
}

export interface MouseMessage {
  readonly type: "mouse";
  readonly button: MouseButton;
  readonly action: MouseAction;
  readonly modifiers: string;
  readonly grid: number;
  readonly row: number;
  readonly column: number;
}

export interface FocusMessage {
  readonly type: "focus";
  readonly focused: boolean;
}

export type ClientMessage =
  | AttachMessage
  | InputMessage
  | PasteMessage
  | ResizeMessage
  | MouseMessage
  | FocusMessage;

export interface ApiVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease?: boolean;
}

export interface StartingMessage {
  readonly type: "starting";
  readonly protocolVersion: number;
}

export interface ReadyMessage {
  readonly type: "ready";
  readonly protocolVersion: number;
  readonly sessionId: string;
  readonly version: ApiVersion;
  readonly uiOptions: readonly string[];
}

export interface RedrawMessage {
  readonly type: "redraw";
  readonly events: readonly unknown[];
}

export interface ErrorMessage {
  readonly type: "error";
  readonly message: string;
  readonly fatal: boolean;
}

export interface ExitMessage {
  readonly type: "exit";
  readonly code: number | null;
  readonly signal: string | null;
}

export type ServerMessage = StartingMessage | ReadyMessage | RedrawMessage | ErrorMessage | ExitMessage;

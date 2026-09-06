export const DEFAULT_SHORTCUT = "Ctrl+Shift+Space";

export function isShortcut(value: unknown): value is string {
  return typeof value === "string" && /^(?:(?:Ctrl\+)(?:Alt\+)?(?:Shift\+)?(?:Meta\+)?|Alt\+(?:Shift\+)?(?:Meta\+)?|(?:Shift\+)?Meta\+)(?:[A-Z0-9]|Space|F(?:[1-9]|1\d|2[0-4]))$/.test(value);
}

export interface Preferences {
  readonly keyboard: { readonly passthroughKey: string };
}

export function parsePreferences(value: unknown): Preferences {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("configuration must be a JSON object");
  }
  const root = value as Record<string, unknown>;
  if (Object.keys(root).some((key) => key !== "keyboard")) throw new Error("unknown configuration option");
  const keyboard = root.keyboard === undefined ? {} : root.keyboard;
  if (typeof keyboard !== "object" || keyboard === null || Array.isArray(keyboard)) {
    throw new Error("keyboard must be an object");
  }
  const options = keyboard as Record<string, unknown>;
  if (Object.keys(options).some((key) => key !== "passthroughKey")) throw new Error("unknown keyboard option");
  const shortcut = options.passthroughKey === undefined ? DEFAULT_SHORTCUT : options.passthroughKey;
  if (!isShortcut(shortcut)) throw new Error("keyboard.passthroughKey must be a modified shortcut such as Ctrl+Shift+Space");
  return { keyboard: { passthroughKey: shortcut } };
}

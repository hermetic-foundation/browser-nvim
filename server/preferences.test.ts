import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPreferences } from "./preferences";
import { parsePreferences } from "../shared/preferences";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "browser-nvim-preferences-"));
  roots.push(root);
  return root;
}
function config(directory: string, source: string): void {
  mkdirSync(join(directory, "browser-nvim"), { recursive: true });
  writeFileSync(join(directory, "browser-nvim", "config.json"), source);
}
describe("XDG preferences", () => {
  it("uses defaults with no file", () => {
    const root = fixture();
    expect(readPreferences({ HOME: root, XDG_CONFIG_DIRS: root }).keyboard.passthroughKey).toBe("Ctrl+Shift+Space");
  });
  it.each([undefined, "", "relative/path"])("falls back to HOME for %s XDG_CONFIG_HOME", (xdg) => {
    const root = fixture();
    config(join(root, ".config"), '{"keyboard":{"passthroughKey":"Ctrl+Alt+Y"}}');
    expect(readPreferences({ HOME: root, XDG_CONFIG_HOME: xdg, XDG_CONFIG_DIRS: root }).keyboard.passthroughKey).toBe("Ctrl+Alt+Y");
  });
  it("uses first system file, with user file taking precedence without merging", () => {
    const root = fixture();
    const user = join(root, "user");
    const system = join(root, "system");
    config(system, '{"keyboard":{"passthroughKey":"Meta+Y"}}');
    const env = { XDG_CONFIG_HOME: user, XDG_CONFIG_DIRS: `relative:${system}:${root}` };
    expect(readPreferences(env).keyboard.passthroughKey).toBe("Meta+Y");
    config(user, '{}');
    expect(readPreferences(env).keyboard.passthroughKey).toBe("Ctrl+Shift+Space");
  });
  it("reports the path without echoing malformed file contents", () => {
    const root = fixture();
    config(root, 'secret invalid json');
    expect(() => readPreferences({ XDG_CONFIG_HOME: root })).toThrow(join(root, "browser-nvim", "config.json"));
    expect(() => readPreferences({ XDG_CONFIG_HOME: root })).toThrow("invalid JSON");
  });
  it.each([null, [], { keyboard: null }, { keyboard: [] }, { keyboard: { passthroughKey: null } },
    { keyboard: { passthroughKey: "j" } }, { keyboard: { passthroughKey: "ctrl+y" } },
    { typo: true }, { keyboard: { typo: true } }])("rejects malformed preferences %j", (value) => {
    expect(() => parsePreferences(value)).toThrow();
  });
});

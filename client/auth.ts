const TOKEN_STORAGE_KEY = "browser-nvim-token";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface LaunchLocation {
  readonly hash: string;
  readonly pathname: string;
  readonly search: string;
}

export interface LaunchHistory {
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

export interface TokenStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function consumeLaunchToken(
  location: LaunchLocation,
  history: LaunchHistory,
  storage: TokenStorage,
): string | undefined {
  const token = new URLSearchParams(location.hash.replace(/^#/, "")).get("token");
  if (token !== null) {
    history.replaceState(null, "", `${location.pathname}${location.search}`);
    if (!TOKEN_PATTERN.test(token)) {
      return undefined;
    }
    storage.setItem(TOKEN_STORAGE_KEY, token);
    return token;
  }
  const stored = storage.getItem(TOKEN_STORAGE_KEY);
  return stored !== null && TOKEN_PATTERN.test(stored) ? stored : undefined;
}

export function nvimWebSocketProtocols(token: string | undefined): readonly string[] | undefined {
  return token === undefined ? undefined : ["browser-nvim", `browser-nvim.auth.${token}`];
}

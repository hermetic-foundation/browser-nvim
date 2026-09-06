/** Native browser zoom is hostname-scoped, even across different ports. */
export function windowUrl(address: string): string {
  const url = new URL(address);
  if (url.protocol === "http:" && (
    url.hostname === "127.0.0.1" || url.hostname === "localhost" ||
    /^browser-nvim-[a-f0-9]{32}\.localhost$/.test(url.hostname)
  )) {
    url.hostname = `browser-nvim-${crypto.randomUUID().replaceAll("-", "")}.localhost`;
  }
  return url.href;
}

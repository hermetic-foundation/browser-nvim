import { createHash, randomBytes } from "node:crypto";

export const LAUNCH_TICKET_TTL_MS = 5 * 60 * 1_000;
const MAX_TICKETS = 128;
const TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

interface Record {
  readonly cwd: string;
  readonly expiresAt: number;
}

/** Bounded, in-memory capabilities. Issuing one never starts an editor. */
export class LaunchTickets {
  private readonly records = new Map<string, Record>();

  public constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = LAUNCH_TICKET_TTL_MS,
  ) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error("Invalid ticket lifetime");
  }

  public issue(cwd: string): { ticket: string; expiresAt: number } {
    const now = this.now();
    for (const [digest, record] of this.records) {
      if (record.expiresAt <= now) this.records.delete(digest);
    }
    // Fail explicitly instead of silently invalidating a link already handed out.
    if (this.records.size >= MAX_TICKETS) throw new Error("Too many outstanding launch links");
    const ticket = randomBytes(32).toString("base64url");
    const expiresAt = now + this.ttlMs;
    this.records.set(this.digest(ticket), { cwd, expiresAt });
    return { ticket, expiresAt };
  }

  public consume(ticket: unknown): string | undefined {
    if (typeof ticket !== "string" || !TICKET_PATTERN.test(ticket)) return undefined;
    const digest = this.digest(ticket);
    const record = this.records.get(digest);
    this.records.delete(digest);
    return record !== undefined && record.expiresAt > this.now() ? record.cwd : undefined;
  }

  private digest(ticket: string): string {
    return createHash("sha256").update(ticket).digest("hex");
  }
}

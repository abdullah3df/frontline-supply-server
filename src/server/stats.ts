/**
 * FRONTLINE: SUPPLY — lifetime player counters for the online server.
 *
 * Three numbers are persisted in a small JSON file that sits next to the
 * accounts file and uses the same atomic write (tmp file + rename), so a
 * crash mid-save can never tear it:
 *
 *   accountsRegistered — how many accounts exist. It is incremented the
 *     moment a new account is created (password registration OR a first
 *     Google sign-in) and reconciled against the real account store at
 *     boot, so it can never drift below the truth.
 *   matchesPlayed — online matches that STARTED with at least one human
 *     in them (public queue and private rooms alike), counted exactly
 *     once, at match start.
 *   guestMatches — the subset of those matches that included at least
 *     one guest (a player with no account).
 *
 * The live numbers (humans connected right now, matches running right
 * now) are deliberately NOT stored here — they are memory-only and the
 * server computes them per request in server.ts.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface PersistedStats {
  accountsRegistered: number;
  matchesPlayed: number;
  guestMatches: number;
}

interface StatsFile extends PersistedStats {
  version: 1;
}

const ZERO: PersistedStats = { accountsRegistered: 0, matchesPlayed: 0, guestMatches: 0 };

function saneCount(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

export class StatsStore {
  private readonly filePath: string;
  private stats: PersistedStats = { ...ZERO };

  constructor(filePath: string) {
    this.filePath = filePath;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<StatsFile>;
      this.stats = {
        accountsRegistered: saneCount(parsed.accountsRegistered),
        matchesPlayed: saneCount(parsed.matchesPlayed),
        guestMatches: saneCount(parsed.guestMatches),
      };
    } catch {
      // A corrupt stats file must not brick the server; the counters
      // restart from zero and the next save overwrites.
      this.stats = { ...ZERO };
    }
  }

  private save(): void {
    const data: StatsFile = { version: 1, ...this.stats };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  /** A brand-new account was just created (any auth provider). */
  recordAccountCreated(): void {
    this.stats.accountsRegistered += 1;
    this.save();
  }

  /**
   * Boot-time reconciliation: the persisted counter can only ever be a
   * lower bound that forgot pre-stats accounts (e.g. an accounts file
   * older than this feature). Raise it to the real store size; never
   * lower it.
   */
  reconcileAccounts(actualCount: number): void {
    if (actualCount > this.stats.accountsRegistered) {
      this.stats.accountsRegistered = actualCount;
      this.save();
    }
  }

  /**
   * One online match just started. Every match the server starts has at
   * least one human by construction; `hasGuest` marks matches that a
   * guest took part in starting (queued or roomed without an account).
   */
  recordMatchStart(hasGuest: boolean): void {
    this.stats.matchesPlayed += 1;
    if (hasGuest) this.stats.guestMatches += 1;
    this.save();
  }

  snapshot(): PersistedStats {
    return { ...this.stats };
  }
}

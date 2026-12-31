/**
 * FRONTLINE: SUPPLY — email account store for the online server.
 *
 * Accounts live in a single JSON file on the server. Passwords are NEVER
 * stored or logged in plain text: every password is hashed with scrypt
 * (Node's built-in crypto) under its own random salt, and verification
 * compares hashes in constant time.
 *
 * Accounts come in two flavours (StoredAccount.authProvider): classic
 * email+password accounts, and Google accounts created by "Continue with
 * Google" (see google.ts) — those hold no password at all, and a password
 * sign-in attempt against one is refused with a dedicated error so the
 * player is told to use the Google button instead.
 *
 * DEVELOPER ACCOUNT: the account registered under OWNER_EMAIL is the
 * owner's developer account. Its role ("developer") and the full-content
 * unlock are computed HERE, server-side, from the normalised email at
 * register/login time — no client-supplied flag can grant them, and the
 * role is re-derived on every read so it can never be forged or stale.
 */
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AccountRole, AccountStats, AccountView } from "../shared/protocol.js";

/** The owner's email. The account registered under exactly this address
 *  (after trim + lowercase normalisation) is the developer account. */
export const OWNER_EMAIL = "abdullah.hkatm@gmail.com";

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Role is a pure function of the account email — nothing else. */
export function roleForEmail(email: string): AccountRole {
  return normalizeEmail(email) === OWNER_EMAIL ? "developer" : "player";
}

/** How the account authenticates. Absent in older store files = password. */
export type AuthProvider = "password" | "google";

interface StoredAccount {
  email: string;
  name: string;
  authProvider?: AuthProvider;
  /** "scrypt$<saltHex>$<hashHex>" — never a plain password.
   *  Empty string for Google accounts: they have no password at all. */
  passwordHash: string;
  createdAt: number;
  stats: AccountStats;
}

interface StoreFile {
  version: 1;
  accounts: StoredAccount[];
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SCRYPT_KEYLEN = 64;

function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[1] as string, "hex");
  const expected = Buffer.from(parts[2] as string, "hex");
  const actual = scryptSync(password, salt, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export type AuthError =
  | "email_invalid"
  | "password_short"
  | "name_invalid"
  | "email_taken"
  | "bad_credentials"
  | "google_account"
  | "no_session";

export type AuthResult =
  | { ok: true; token: string; account: AccountView }
  | { ok: false; error: AuthError };

export class AccountStore {
  private readonly filePath: string;
  private accounts = new Map<string, StoredAccount>();
  /** Live session tokens → account email. In-memory by design: a server
   *  restart simply asks players to sign in again. */
  private sessions = new Map<string, string>();
  /** Fired once per brand-new account, at the moment it is inserted
   *  (password registration or first Google sign-in — never on login).
   *  The server wires this to the lifetime stats counters. */
  private readonly onAccountCreated: (() => void) | null;

  constructor(filePath: string, opts?: { onAccountCreated?: () => void }) {
    this.filePath = filePath;
    this.onAccountCreated = opts?.onAccountCreated ?? null;
    this.load();
  }

  /** How many accounts exist right now (the stats reconciliation input). */
  get size(): number {
    return this.accounts.size;
  }

  // ---------------------------------------------------------- persistence
  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as StoreFile;
      if (parsed && Array.isArray(parsed.accounts)) {
        for (const acc of parsed.accounts) {
          this.accounts.set(normalizeEmail(acc.email), acc);
        }
      }
    } catch {
      // A corrupt store must not brick the server; start empty and let the
      // next save overwrite. (Operators: back the file up before edits.)
      this.accounts.clear();
    }
  }

  private save(): void {
    const data: StoreFile = { version: 1, accounts: [...this.accounts.values()] };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  // -------------------------------------------------------------- helpers
  private view(acc: StoredAccount): AccountView {
    const role = roleForEmail(acc.email);
    return {
      email: acc.email,
      name: acc.name,
      role,
      allUnlocked: role === "developer",
      stats: { ...acc.stats },
    };
  }

  private openSession(acc: StoredAccount): AuthResult {
    const token = randomBytes(32).toString("hex");
    this.sessions.set(token, acc.email);
    return { ok: true, token, account: this.view(acc) };
  }

  /** The public view for an email, or undefined when no such account. */
  viewOf(email: string): AccountView | undefined {
    const acc = this.accounts.get(normalizeEmail(email));
    return acc ? this.view(acc) : undefined;
  }

  /** Resolves a session token to its account (undefined when unknown). */
  accountForToken(token: string): AccountView | undefined {
    const email = this.sessions.get(token);
    return email ? this.viewOf(email) : undefined;
  }

  // ----------------------------------------------------------------- auth
  register(emailRaw: string, password: string, nameRaw: string): AuthResult {
    const email = normalizeEmail(emailRaw);
    const name = nameRaw.trim();
    if (!EMAIL_RE.test(email)) return { ok: false, error: "email_invalid" };
    if (typeof password !== "string" || password.length < 6) {
      return { ok: false, error: "password_short" };
    }
    if (name.length < 1 || name.length > 24) return { ok: false, error: "name_invalid" };
    if (this.accounts.has(email)) return { ok: false, error: "email_taken" };
    const acc: StoredAccount = {
      email,
      name,
      authProvider: "password",
      passwordHash: hashPassword(password),
      createdAt: Date.now(),
      stats: { matches: 0, wins: 0, captures: 0 },
    };
    this.accounts.set(email, acc);
    this.save();
    this.onAccountCreated?.();
    return this.openSession(acc);
  }

  login(emailRaw: string, password: string): AuthResult {
    const email = normalizeEmail(emailRaw);
    const acc = this.accounts.get(email);
    // A Google account has no password: say so plainly (its owner is the
    // one typing, and the fix — the Google button — is one tap away).
    if (acc && (acc.authProvider ?? "password") === "google") {
      return { ok: false, error: "google_account" };
    }
    // Same error for unknown email and wrong password: no account oracle.
    if (!acc || typeof password !== "string" || !verifyPassword(password, acc.passwordHash)) {
      return { ok: false, error: "bad_credentials" };
    }
    return this.openSession(acc);
  }

  /**
   * Sign-in via a VERIFIED Google ID token (verification happens in
   * google.ts before this is called — the email here is already proven
   * to belong to the caller). Finds the account for that email or
   * creates a passwordless Google account named from the token, then
   * opens a session exactly like a password login. The developer rule
   * needs no special case: the role is derived from the email in view().
   */
  loginWithGoogle(emailRaw: string, nameRaw: string): AuthResult {
    const email = normalizeEmail(emailRaw);
    if (!EMAIL_RE.test(email)) return { ok: false, error: "email_invalid" };
    let acc = this.accounts.get(email);
    if (!acc) {
      let name = typeof nameRaw === "string" ? nameRaw.trim().slice(0, 24) : "";
      if (name.length === 0) name = (email.split("@")[0] ?? "Player").slice(0, 24) || "Player";
      acc = {
        email,
        name,
        authProvider: "google",
        passwordHash: "",
        createdAt: Date.now(),
        stats: { matches: 0, wins: 0, captures: 0 },
      };
      this.accounts.set(email, acc);
      this.save();
      this.onAccountCreated?.();
    }
    return this.openSession(acc);
  }

  resume(token: string): AuthResult {
    const email = typeof token === "string" ? this.sessions.get(token) : undefined;
    const acc = email ? this.accounts.get(email) : undefined;
    if (!acc) return { ok: false, error: "no_session" };
    return { ok: true, token, account: this.view(acc) };
  }

  logout(token: string): void {
    this.sessions.delete(token);
  }

  // ---------------------------------------------------------------- stats
  /** Folds one finished online match into the account's lifetime stats. */
  recordMatch(emailRaw: string, won: boolean, captures: number): AccountView | undefined {
    const acc = this.accounts.get(normalizeEmail(emailRaw));
    if (!acc) return undefined;
    acc.stats.matches += 1;
    if (won) acc.stats.wins += 1;
    acc.stats.captures += Math.max(0, Math.floor(captures));
    this.save();
    return this.view(acc);
  }
}

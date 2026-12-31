/**
 * FRONTLINE: SUPPLY — Google ID-token verification for "Continue with
 * Google" sign-in.
 *
 * The client obtains an ID token from Google Identity Services and sends
 * it over the socket; the server NEVER trusts it blindly. The token is
 * verified against Google's official tokeninfo endpoint and the returned
 * claims are checked here: the audience must be our own OAuth client,
 * the issuer must be Google, the email must be verified, and the token
 * must not be expired.
 *
 * The verifier is a plain function type so tests can inject a fake —
 * no test ever talks to Google. The production verifier is built by
 * createGoogleVerifier() and itself takes an injectable fetch.
 */
export interface GoogleClaims {
  email: string;
  /** Display name from the token; may be empty. */
  name: string;
}

/** Resolves an ID token to its verified claims, or null when invalid. */
export type GoogleVerifier = (idToken: string) => Promise<GoogleClaims | null>;

/**
 * Built-in OAuth client id. The literal placeholder is replaced with the
 * real client id by the coordinator before publish; until then it simply
 * matches nothing, so Google sign-in rejects every token (email + guest
 * sign-in are unaffected). The GOOGLE_CLIENT_ID env var wins over this.
 */
export const DEFAULT_GOOGLE_CLIENT_ID = "435400592219-k12tjjb0rvvidk7s58g8i5o25v3j82ll.apps.googleusercontent.com";

export function resolveGoogleClientId(override?: string): string {
  return override || process.env["GOOGLE_CLIENT_ID"] || DEFAULT_GOOGLE_CLIENT_ID;
}

const TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo";

/**
 * Pure claim validation over a tokeninfo JSON payload — exported so the
 * checks are unit-testable without any network at all.
 */
export function validateTokenInfo(
  data: Record<string, unknown>,
  clientId: string,
  nowMs: number,
): GoogleClaims | null {
  // Audience: the token must have been minted for THIS app.
  if (data["aud"] !== clientId) return null;
  // Issuer: Google, in either of its two spellings.
  const iss = data["iss"];
  if (iss !== "accounts.google.com" && iss !== "https://accounts.google.com") return null;
  // The email must be one Google has verified for the account.
  const verified = data["email_verified"];
  if (verified !== "true" && verified !== true) return null;
  // Expiry (tokeninfo reports `exp` in epoch seconds).
  const exp = Number(data["exp"]);
  if (!Number.isFinite(exp) || exp * 1000 <= nowMs) return null;
  const email = data["email"];
  if (typeof email !== "string" || email.length === 0) return null;
  const name = typeof data["name"] === "string" ? data["name"] : "";
  return { email, name };
}

/** The production verifier: asks Google's tokeninfo endpoint, then runs
 *  the local claim checks above. Any network/parse failure is a reject. */
export function createGoogleVerifier(
  clientId: string,
  fetchFn: typeof fetch = fetch,
): GoogleVerifier {
  return async (idToken: string): Promise<GoogleClaims | null> => {
    if (typeof idToken !== "string" || idToken.length === 0 || idToken.length > 4096) {
      return null;
    }
    let res: Response;
    try {
      res = await fetchFn(`${TOKENINFO_URL}?id_token=${encodeURIComponent(idToken)}`);
    } catch {
      return null;
    }
    if (!res.ok) return null;
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      return null;
    }
    if (typeof data !== "object" || data === null) return null;
    return validateTokenInfo(data as Record<string, unknown>, clientId, Date.now());
  };
}

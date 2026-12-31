/**
 * FRONTLINE: SUPPLY — wire protocol between the authoritative server
 * (src/server) and the browser client (src/client/net.ts). Pure types and
 * constants: this file is shared verbatim by both ends and must stay free
 * of DOM / Node imports.
 *
 * Transport: JSON messages over a single WebSocket. The server is the only
 * authority — clients send *intents* (auth, queue, commands); the server
 * validates every one against the shared engine and broadcasts state.
 */
import type { GameMap, GameState, TechId } from "./types.js";

/** Account roles. "developer" is derived server-side from the account
 *  email (see src/server/accounts.ts) — a client can never grant it. */
export type AccountRole = "player" | "developer";

export interface AccountStats {
  matches: number;
  wins: number;
  /** Sectors captured across all finished online matches. */
  captures: number;
}

/** Public account view the server hands back after a successful auth. */
export interface AccountView {
  email: string;
  name: string;
  role: AccountRole;
  /** True when every progression-gated feature starts unlocked. */
  allUnlocked: boolean;
  stats: AccountStats;
}

// ------------------------------------------------------------ commands ---
/** Game intents a seated player may send. The server applies them through
 *  the shared engine under the sender's own player id; anything illegal
 *  (wrong owner, dead player, pact-protected target…) is silently dropped. */
export type GameCommand =
  | { kind: "dispatch"; from: number; to: number; pct: number }
  | { kind: "buildBunker"; sector: number }
  | { kind: "buildDepot"; sector: number }
  | { kind: "buyTech"; tech: TechId }
  | { kind: "shield" }
  | { kind: "para"; from: number; to: number; pct: number }
  | { kind: "proposePact"; to: number }
  | { kind: "acceptPact"; from: number }
  | { kind: "declinePact"; from: number }
  | { kind: "breakPact"; other: number };

// ------------------------------------------------------ client → server --
export type ClientMessage =
  | { t: "auth"; op: "register"; email: string; password: string; name: string }
  | { t: "auth"; op: "login"; email: string; password: string }
  | { t: "auth"; op: "resume"; token: string }
  /** "Continue with Google": a Google Identity Services ID token. The
   *  server verifies it against Google before trusting any claim in it
   *  (see src/server/google.ts) and answers with the usual auth_ok. */
  | { t: "auth_google"; idToken: string }
  | { t: "guest"; name: string }
  | { t: "queue" }
  | { t: "room_create" }
  | { t: "room_join"; code: string }
  | { t: "room_start" }
  | { t: "leave" }
  | { t: "cmd"; cmd: GameCommand };

// ------------------------------------------------------ server → client --
/** Presentation events, mirroring the client's SessionEvent kinds so the
 *  remote session can feed the same HUD/SFX pipeline as a local match. */
export type NetEvent =
  | { kind: "capture"; sector: number; byPlayer: number }
  | { kind: "combatHit"; sector: number; byPlayer: number; damage: number }
  | { kind: "reinforce"; sector: number; byPlayer: number; troops: number }
  | { kind: "supplyCut"; sector: number; owner: number }
  | { kind: "supplyRestored"; sector: number; owner: number }
  | { kind: "hqFallen"; player: number; sector: number }
  | { kind: "eliminated"; player: number }
  | { kind: "pactFormed"; a: number; b: number }
  | { kind: "pactBroken"; by: number; other: number }
  | { kind: "pactExpired"; a: number; b: number }
  | { kind: "proposalReceived"; from: number }
  | { kind: "techBought"; player: number; tech: TechId }
  | { kind: "paraDrop"; player: number; from: number; to: number }
  | { kind: "shieldUp"; player: number }
  | { kind: "matchEnd"; winner: number; reason: NetEndReason };

export type NetEndReason = "time" | "landVictory" | "elimination" | "soleSurvivor";

/** Compact per-sector dynamic tuple: [id, owner, troops, building, supplied, hqOf]. */
export type SectorTuple = [number, number, number, string, boolean, number | null];

/** The dynamic half of a GameState, as broadcast by the server. A message
 *  with `full: true` carries every entity (join / resync); otherwise only
 *  the entities that changed since the previous broadcast. */
export interface StateSync {
  tick: number;
  full: boolean;
  sectors: SectorTuple[];
  /** Full player objects for the players that changed (gold moves most
   *  ticks, so this is usually everyone who owns territory). */
  players: GameState["players"];
  /** Packets are short-lived; the whole live list rides along whenever it
   *  changed, and is omitted when identical to the previous broadcast. */
  packets?: GameState["packets"];
  pacts?: GameState["pacts"];
  proposals?: GameState["proposals"];
  stats?: GameState["stats"];
  finished: boolean;
  winner: number;
  endReason: GameState["endReason"];
  events: NetEvent[];
}

export type ServerMessage =
  | { t: "auth_ok"; token: string; account: AccountView }
  | { t: "auth_error"; error: string }
  | { t: "guest_ok"; name: string }
  | { t: "queued" }
  | { t: "room_code"; code: string }
  | { t: "room_waiting"; code: string; humans: number }
  | {
      t: "match_start";
      you: number;
      map: GameMap;
      names: string[];
      /** Role per player id (1-based index = player id - 1). */
      roles: AccountRole[];
      matchTicks: number;
    }
  | { t: "state"; sync: StateSync }
  | {
      t: "match_end";
      winner: number;
      reason: NetEndReason;
      /** Your updated lifetime account stats (registered players only). */
      stats?: AccountStats;
    }
  | { t: "error"; error: string };

/** Builds the initial dynamic snapshot payload for a fresh state. */
export function sectorTuple(s: GameState["sectors"][number]): SectorTuple {
  return [s.id, s.owner, round2(s.troops), s.building, s.supplied, s.hqOf];
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

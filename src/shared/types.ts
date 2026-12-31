/**
 * Shared types for FRONTLINE: SUPPLY. Everything in src/shared is pure and
 * headless: it runs identically on the authoritative server and in the
 * browser (solo bot matches). No DOM, no I/O, no wall-clock time.
 */

export type Terrain = "PLAINS" | "MOUNTAIN" | "POWER_HUB" | "PORT" | "WATER";

export type Building = "NONE" | "BUNKER" | "DEPOT";

/** Static geometry + terrain for one Voronoi sector (from the map generator). */
export interface SectorGeom {
  id: number;
  /** Centroid (after Lloyd relaxation). */
  x: number;
  y: number;
  /** Voronoi cell polygon, closed ring of [x, y] points. */
  polygon: ReadonlyArray<readonly [number, number]>;
  /** Land adjacency (shares a Voronoi edge). Sorted ascending. */
  neighbors: number[];
  /** Sea lanes to other PORT sectors (amphibious / sea-supply links). Sorted. */
  seaNeighbors: number[];
  terrain: Terrain;
  /** Neutral garrison strength assigned at generation time. */
  garrison: number;
}

export interface GameMap {
  seed: number;
  width: number;
  height: number;
  sectors: SectorGeom[];
  /** Sector ids chosen as HQ spawns, one per player, fairly spaced. */
  spawns: number[];
  /** Deterministic fingerprint: same seed => same signature, byte for byte. */
  signature: string;
}

/** Mutable per-sector simulation state. */
export interface SectorState {
  id: number;
  /** 0 = neutral, otherwise the owning player's id (1-based). */
  owner: number;
  troops: number;
  building: Building;
  /** Result of the latest supply BFS. Neutral sectors are always supplied. */
  supplied: boolean;
  /** Player id whose HQ sits here, or null. */
  hqOf: number | null;
}

export interface PlayerState {
  id: number;
  name: string;
  gold: number;
  alive: boolean;
  /** Current HQ sector id, or -1 while an emergency HQ is pending. */
  hqSector: number;
  /** Number of Supply Depots built (max 2 per the design spec). */
  depots: number;
  /** Tick at which the capital-fall supply shock ends; -1 when not shocked. */
  shockUntilTick: number;
  /** Tick at which a pending emergency HQ is installed; -1 when none. */
  emergencyHqAtTick: number;
  // Strategic modifiers. Defaults are neutral in Phase 1; the tech tree
  // (Phase 3) flips them, and the engine already honors every one of them.
  speedMult: number;
  attackMult: number;
  shieldUntilTick: number;
  /** Owned technologies (Phase 3 tech tree). All false at match start. */
  techs: Record<TechId, boolean>;
  /** Tick at which the Paratroop Drop ability is ready again. */
  paraReadyAtTick: number;
  /** Tick at which the Supply Shield ability is ready again. */
  shieldReadyAtTick: number;
  /** Tick until which this player wears the Traitor mark (pact-breaking). */
  traitorUntilTick: number;
}

export interface TroopPacket {
  id: number;
  owner: number;
  from: number;
  to: number;
  troops: number;
  departTick: number;
  arriveTick: number;
  viaSea: boolean;
  /** True for Paratroop Drop packets (air insertion, not an adjacency move). */
  viaAir: boolean;
}

/** An active Non-Aggression Pact between two players (unordered pair). */
export interface Pact {
  a: number;
  b: number;
  /** Tick at which the pact lapses peacefully. */
  expiresTick: number;
}

/** A pending NAP offer awaiting the recipient's answer. */
export interface PactProposal {
  from: number;
  to: number;
  /** Tick at which the unanswered offer lapses. */
  expiresTick: number;
}

/** Running match statistics, maintained by the engine itself. */
export interface MatchStats {
  /** Sectors that changed hands through combat. */
  captures: number;
  /** Times an owned sector flipped from supplied to cut off. */
  encirclements: number;
  /** Pacts broken early (betrayals). Peaceful expiries do not count. */
  betrayals: number;
}

export interface GameState {
  map: GameMap;
  tick: number;
  /** Match length in ticks (8 min at 10 Hz = 4800). */
  matchTicks: number;
  finished: boolean;
  winner: number;
  /** Why the match ended: the clock, or an early land-share victory. */
  endReason: "time" | "land" | null;
  sectors: SectorState[];
  players: PlayerState[];
  packets: TroopPacket[];
  nextPacketId: number;
  /** Engine-private deterministic RNG stream (emergency HQ picks, etc.). */
  rngState: number;
  /** Active Non-Aggression Pacts (Phase 3 diplomacy). */
  pacts: Pact[];
  /** Pending, unanswered pact proposals. */
  proposals: PactProposal[];
  /** Engine-maintained match statistics. */
  stats: MatchStats;
}

/** Terrain defense multipliers from the design spec. */
export const TERRAIN_DEFENSE: Readonly<Record<Terrain, number>> = {
  PLAINS: 1.0,
  MOUNTAIN: 1.65,
  POWER_HUB: 1.0,
  PORT: 1.0,
  WATER: 1.0,
};

/** Troop regeneration per second for a supplied, player-owned sector. */
export const TERRAIN_REGEN_PER_SEC: Readonly<Record<Terrain, number>> = {
  PLAINS: 0.55,
  MOUNTAIN: 0.38,
  POWER_HUB: 0.55 * 1.35,
  PORT: 0.55,
  WATER: 0,
};

export const TICK_RATE = 10; // Hz — one tick = 100 ms of match time

// ---------------------------------------------------------------------------
// Phase 3 — tech tree, abilities, diplomacy.
// ---------------------------------------------------------------------------

/** The six technologies: 3 branches × 2 tiers, per the design spec. */
export type TechId =
  | "MOTORIZED_ROUTES"
  | "FORWARD_DEPOT"
  | "BUNKERS"
  | "SUPPLY_SHIELD"
  | "SHOCK_ASSAULT"
  | "PARATROOP";

export type TechBranch = "LOGISTICS" | "FORTIFICATION" | "BLITZ";

export interface TechDef {
  branch: TechBranch;
  tier: 1 | 2;
  /** Gold price. */
  cost: number;
  /** Tier-1 technology of the same branch that must be owned first. */
  requires: TechId | null;
}

export const TECH_DEFS: Readonly<Record<TechId, TechDef>> = {
  // LOGISTICS — movement & supply reach.
  MOTORIZED_ROUTES: { branch: "LOGISTICS", tier: 1, cost: 50, requires: null },
  FORWARD_DEPOT: { branch: "LOGISTICS", tier: 2, cost: 70, requires: "MOTORIZED_ROUTES" },
  // FORTIFICATION — static defense & attrition resistance.
  BUNKERS: { branch: "FORTIFICATION", tier: 1, cost: 50, requires: null },
  SUPPLY_SHIELD: { branch: "FORTIFICATION", tier: 2, cost: 70, requires: "BUNKERS" },
  // BLITZ / SPEC-OPS — offensive edge & deep strikes.
  SHOCK_ASSAULT: { branch: "BLITZ", tier: 1, cost: 50, requires: null },
  PARATROOP: { branch: "BLITZ", tier: 2, cost: 80, requires: "SHOCK_ASSAULT" },
};

export const TECH_IDS = Object.keys(TECH_DEFS) as TechId[];

/** Motorized Routes: +30% troop movement speed. */
export const MOTORIZED_SPEED_MULT = 1.3;
/** Shock Assault: +20% attack efficiency vs bunkers and mountain sectors. */
export const SHOCK_ASSAULT_MULT = 1.2;
/** Supply Shield: active window (15 s) and re-arm time (60 s). */
export const SHIELD_TICKS = 15 * TICK_RATE;
export const SHIELD_COOLDOWN_TICKS = 60 * TICK_RATE;
/** Paratroop Drop: max graph distance from the launch sector, in hops. */
export const PARA_MAX_HOPS = 3;
/** Paratroop Drop: re-arm time (45 s) and flight time per hop. */
export const PARA_COOLDOWN_TICKS = 45 * TICK_RATE;
export const PARA_TICKS_PER_HOP = 9;

/** Non-Aggression Pacts last 2 minutes; offers lapse unanswered after 30 s. */
export const NAP_TICKS = 120 * TICK_RATE;
export const PROPOSAL_TICKS = 30 * TICK_RATE;
/** Breaking a pact marks the breaker as Traitor for 30 s. */
export const TRAITOR_TICKS = 30 * TICK_RATE;
export const SUPPLY_RECALC_TICKS = 5; // BFS every 0.5 s
export const ATTRITION_PER_SEC = 0.05; // cut-off sectors lose 5%/s
export const ENCIRCLED_DEFENSE_MULT = 0.6; // -40% defense when cut off
export const SHOCK_DEFENSE_MULT = 0.7; // -30% defense during capital shock
export const SHOCK_TICKS = 10 * TICK_RATE; // 10 seconds
export const BUNKER_DEFENSE_MULT = 1.5; // +50% defense
export const SECTOR_GOLD_PER_SEC = 0.04;
/**
 * Extra gold/s for a POWER_HUB sector, on top of SECTOR_GOLD_PER_SEC.
 * A hub sector therefore yields 0.32 gold/s against a plain sector's
 * 0.04 gold/s — exactly 8x (rebalanced down from 51x in the Claude
 * playtest fixes; see consult-claude-playtest.md).
 */
export const HUB_GOLD_PER_SEC = 0.28;
export const MAX_DEPOTS_PER_PLAYER = 2;
/** First bunker costs 40; each further bunker the player owns adds +20. */
export const BUNKER_COST = 40;
export const BUNKER_COST_STEP = 20;
export const DEPOT_COST = 60;
/** Owning at least this share of all land sectors wins the match at once. */
export const EARLY_VICTORY_LAND_SHARE = 0.35;
/** Diplomacy anti-spam: no player may hold more active NAPs than this. */
export const MAX_ACTIVE_PACTS = 3;

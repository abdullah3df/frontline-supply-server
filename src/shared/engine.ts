/**
 * FRONTLINE: SUPPLY — shared deterministic simulation engine.
 *
 * Pure and headless: no DOM, no timers, no Math.random. One `step()` call is
 * exactly one 100 ms tick (10 Hz). The authoritative server and the local
 * solo mode run this identical code, so a match replays bit-for-bit from
 * (map seed, player actions).
 */
import { computeSupply } from "./supply.js";
import {
  ATTRITION_PER_SEC,
  BUNKER_COST,
  BUNKER_COST_STEP,
  BUNKER_DEFENSE_MULT,
  DEPOT_COST,
  EARLY_VICTORY_LAND_SHARE,
  ENCIRCLED_DEFENSE_MULT,
  HUB_GOLD_PER_SEC,
  MAX_ACTIVE_PACTS,
  MAX_DEPOTS_PER_PLAYER,
  MOTORIZED_SPEED_MULT,
  NAP_TICKS,
  PARA_COOLDOWN_TICKS,
  PARA_MAX_HOPS,
  PARA_TICKS_PER_HOP,
  PROPOSAL_TICKS,
  SECTOR_GOLD_PER_SEC,
  SHIELD_COOLDOWN_TICKS,
  SHIELD_TICKS,
  SHOCK_ASSAULT_MULT,
  SHOCK_DEFENSE_MULT,
  SHOCK_TICKS,
  SUPPLY_RECALC_TICKS,
  TECH_DEFS,
  TERRAIN_DEFENSE,
  TERRAIN_REGEN_PER_SEC,
  TICK_RATE,
  TRAITOR_TICKS,
  type GameMap,
  type GameState,
  type Pact,
  type PlayerState,
  type SectorState,
  type TechId,
  type TroopPacket,
} from "./types.js";

export const MATCH_TICKS = 8 * 60 * TICK_RATE; // 8 minutes
export const START_TROOPS = 50;
export const START_GOLD = 50;
export const SECTOR_TROOP_CAP = 600;
const PACKET_SPEED_PX_PER_TICK = 26;

export interface CreateMatchOptions {
  playerNames?: string[];
  matchTicks?: number;
}

/** A fresh, all-locked tech record for a new player. */
export function emptyTechs(): Record<TechId, boolean> {
  return {
    MOTORIZED_ROUTES: false,
    FORWARD_DEPOT: false,
    BUNKERS: false,
    SUPPLY_SHIELD: false,
    SHOCK_ASSAULT: false,
    PARATROOP: false,
  };
}

/** Builds the initial match state from a generated map. */
export function createMatch(map: GameMap, options: CreateMatchOptions = {}): GameState {
  const playerCount = map.spawns.length;
  const sectors: SectorState[] = map.sectors.map((g) => ({
    id: g.id,
    owner: 0,
    troops: g.garrison,
    building: "NONE",
    supplied: true,
    hqOf: null,
  }));
  const players: PlayerState[] = [];
  for (let i = 0; i < playerCount; i++) {
    const id = i + 1;
    const spawn = map.spawns[i] as number;
    const sector = sectors[spawn] as SectorState;
    sector.owner = id;
    sector.troops = START_TROOPS;
    sector.hqOf = id;
    players.push({
      id,
      name: options.playerNames?.[i] ?? `Player ${id}`,
      gold: START_GOLD,
      alive: true,
      hqSector: spawn,
      depots: 0,
      shockUntilTick: -1,
      emergencyHqAtTick: -1,
      speedMult: 1,
      attackMult: 1,
      shieldUntilTick: -1,
      techs: emptyTechs(),
      paraReadyAtTick: 0,
      shieldReadyAtTick: 0,
      traitorUntilTick: -1,
    });
  }
  const state: GameState = {
    map,
    tick: 0,
    matchTicks: options.matchTicks ?? MATCH_TICKS,
    finished: false,
    winner: 0,
    endReason: null,
    sectors,
    players,
    packets: [],
    nextPacketId: 1,
    rngState: (map.seed ^ 0x9e3779b9) >>> 0,
    pacts: [],
    proposals: [],
    stats: { captures: 0, encirclements: 0, betrayals: 0 },
  };
  computeSupply(state);
  return state;
}

export function getPlayer(state: GameState, playerId: number): PlayerState | undefined {
  return state.players[playerId - 1];
}

export function isShocked(state: GameState, player: PlayerState): boolean {
  return player.shockUntilTick >= 0 && state.tick < player.shockUntilTick;
}

/** Defense multiplier stack for a sector, per the design spec. */
export function defenseMult(state: GameState, sector: SectorState): number {
  const geom = state.map.sectors[sector.id];
  let mult = TERRAIN_DEFENSE[geom?.terrain ?? "PLAINS"];
  if (sector.building === "BUNKER") mult *= BUNKER_DEFENSE_MULT;
  if (sector.owner !== 0 && !sector.supplied) mult *= ENCIRCLED_DEFENSE_MULT;
  const owner = sector.owner !== 0 ? getPlayer(state, sector.owner) : undefined;
  if (owner && isShocked(state, owner)) mult *= SHOCK_DEFENSE_MULT;
  return mult;
}

export interface CombatResult {
  captured: boolean;
  attackerRemaining: number;
  defenderRemaining: number;
}

/**
 * Transparent deterministic combat: attack power vs. stacked defense power.
 * The loser is ground down proportionally; no randomness, never NaN.
 */
export function resolveCombat(
  attackerTroops: number,
  attackMult: number,
  defenderTroops: number,
  defMult: number,
): CombatResult {
  const atk = Math.max(0, attackerTroops);
  const def = Math.max(0, defenderTroops);
  const atkPower = atk * Math.max(0.01, attackMult);
  const defPower = def * Math.max(0.01, defMult);
  if (def <= 0) {
    return { captured: true, attackerRemaining: Math.round(atk), defenderRemaining: 0 };
  }
  if (atkPower > defPower) {
    const remaining = Math.max(1, Math.round((atkPower - defPower) / Math.max(0.01, attackMult)));
    return { captured: true, attackerRemaining: remaining, defenderRemaining: 0 };
  }
  const defRemaining = Math.max(0, Math.round((defPower - atkPower) / Math.max(0.01, defMult)));
  return { captured: false, attackerRemaining: 0, defenderRemaining: defRemaining };
}

export interface AttackPreview {
  /** Troops the order would actually send (after the 5–95% clamp). */
  sent: number;
  attackPower: number;
  defensePower: number;
  /** True when the real combat resolution captures the sector. */
  captured: boolean;
  attackerRemaining: number;
  defenderRemaining: number;
  /** Coarse verdict for the UI: clear win, clear loss, or too close to call. */
  verdict: "win" | "lose" | "close";
}

/**
 * Exact preview of a dispatch's combat outcome, computed with the very
 * same numbers arrivePacket() will use (Shock Assault rule, stacked
 * defense multipliers, the real resolveCombat). Pure: mutates nothing.
 * Returns null for orders dispatch() itself would refuse.
 */
export function previewAttack(
  state: GameState,
  playerId: number,
  fromId: number,
  toId: number,
  pct: number,
): AttackPreview | null {
  const player = getPlayer(state, playerId);
  const from = state.sectors[fromId];
  const to = state.sectors[toId];
  if (!player || !from || !to || from.owner !== playerId) return null;
  if (state.map.sectors[toId]?.terrain === "WATER") return null;
  if (to.owner !== 0 && to.owner !== playerId && areAllied(state, playerId, to.owner)) {
    return null;
  }
  if (!areConnected(state.map, fromId, toId)) return null;
  const clampedPct = Math.min(0.95, Math.max(0.05, pct));
  const sent = Math.floor(from.troops * clampedPct);
  if (sent < 1 || from.troops - sent < 1) return null;
  let atkMult = player.attackMult;
  if (
    player.techs.SHOCK_ASSAULT &&
    (to.building === "BUNKER" || state.map.sectors[toId]?.terrain === "MOUNTAIN")
  ) {
    atkMult *= SHOCK_ASSAULT_MULT;
  }
  const defMult = defenseMult(state, to);
  const attackPower = sent * Math.max(0.01, atkMult);
  const defensePower = Math.max(0, to.troops) * Math.max(0.01, defMult);
  const result = resolveCombat(sent, atkMult, to.troops, defMult);
  const ratio = defensePower <= 0 ? Infinity : attackPower / defensePower;
  const verdict: AttackPreview["verdict"] =
    ratio >= 1.15 ? "win" : ratio <= 0.87 ? "lose" : "close";
  return {
    sent,
    attackPower,
    defensePower,
    captured: result.captured,
    attackerRemaining: result.attackerRemaining,
    defenderRemaining: result.defenderRemaining,
    verdict,
  };
}

/** Are two sectors connected for a troop dispatch (land edge or sea lane)? */
export function areConnected(map: GameMap, from: number, to: number): "land" | "sea" | null {
  const g = map.sectors[from];
  if (!g) return null;
  if (g.neighbors.includes(to)) return "land";
  if (g.seaNeighbors.includes(to)) return "sea";
  return null;
}

/**
 * Dispatch a percentage of a sector's troops to a connected sector.
 * Returns the created packet, or null when the order is illegal.
 * A sector always keeps at least 1 troop behind.
 */
export function dispatch(
  state: GameState,
  playerId: number,
  fromId: number,
  toId: number,
  pct: number,
): TroopPacket | null {
  if (state.finished) return null;
  const player = getPlayer(state, playerId);
  if (!player || !player.alive) return null;
  const from = state.sectors[fromId];
  const to = state.sectors[toId];
  if (!from || !to || from.owner !== playerId) return null;
  if (state.map.sectors[toId]?.terrain === "WATER") return null;
  // Diplomacy: an active NAP makes allied sectors unattackable. The only
  // way back to war is an explicit breakPact() — never an accidental click.
  if (to.owner !== 0 && to.owner !== playerId && areAllied(state, playerId, to.owner)) {
    return null;
  }
  const link = areConnected(state.map, fromId, toId);
  if (!link) return null;
  const clampedPct = Math.min(0.95, Math.max(0.05, pct));
  const count = Math.floor(from.troops * clampedPct);
  if (count < 1 || from.troops - count < 1) return null;

  const a = state.map.sectors[fromId];
  const b = state.map.sectors[toId];
  if (!a || !b) return null;
  const dist = Math.hypot(a.x - b.x, a.y - b.y);
  let travel = Math.max(3, Math.ceil(dist / (PACKET_SPEED_PX_PER_TICK * player.speedMult)));
  if (b.terrain === "MOUNTAIN") travel += 4; // slow troop entry into mountains

  from.troops -= count;
  const packet: TroopPacket = {
    id: state.nextPacketId++,
    owner: playerId,
    from: fromId,
    to: toId,
    troops: count,
    departTick: state.tick,
    arriveTick: state.tick + travel,
    viaSea: link === "sea",
    viaAir: false,
  };
  state.packets.push(packet);
  return packet;
}

function onCapture(state: GameState, sector: SectorState, newOwner: number): void {
  const prevOwner = sector.owner;
  const wasHqOf = sector.hqOf;
  sector.owner = newOwner;
  if (prevOwner !== newOwner) state.stats.captures += 1;
  if (sector.building === "BUNKER") {
    // Bunkers are wrecked in the fighting: the capturer inherits rubble,
    // never a ready-made fortification.
    sector.building = "NONE";
  }
  if (sector.building === "DEPOT" && prevOwner !== 0) {
    const prev = getPlayer(state, prevOwner);
    if (prev && prev.depots > 0) prev.depots -= 1;
    sector.building = "NONE"; // depots are destroyed when their sector falls
  }
  if (wasHqOf !== null && wasHqOf !== newOwner) {
    sector.hqOf = null;
    const victim = getPlayer(state, wasHqOf);
    if (victim && victim.alive) {
      victim.hqSector = -1;
      victim.shockUntilTick = state.tick + SHOCK_TICKS;
      victim.emergencyHqAtTick = state.tick + SHOCK_TICKS;
    }
  }
  // Capturing a sector never auto-creates an HQ; emergency capitals are
  // installed by the shock timer in step().
  updateAlive(state, prevOwner);
  updateAlive(state, newOwner);
}

function updateAlive(state: GameState, playerId: number): void {
  if (playerId === 0) return;
  const player = getPlayer(state, playerId);
  if (!player) return;
  const ownsAny = state.sectors.some((s) => s.owner === playerId);
  if (!ownsAny && player.alive) {
    player.alive = false;
    player.hqSector = -1;
    player.emergencyHqAtTick = -1;
    clearDiplomacy(state, playerId);
    // No ghosts: a dead command's marching columns dissolve on the spot
    // instead of capturing sectors for a player who no longer exists.
    state.packets = state.packets.filter((p) => p.owner !== playerId);
  }
}

function arrivePacket(state: GameState, packet: TroopPacket): void {
  const target = state.sectors[packet.to];
  if (!target) return;
  if (target.owner === packet.owner) {
    target.troops = Math.min(SECTOR_TROOP_CAP, target.troops + packet.troops);
    return;
  }
  // Peace signed mid-march: a column that reaches a sector whose owner has
  // become an ally since the order was given stands down and disperses —
  // it never attacks a friend it was sent to fight yesterday.
  if (
    target.owner !== 0 &&
    packet.owner !== 0 &&
    areAllied(state, packet.owner, target.owner)
  ) {
    return;
  }
  const attacker = getPlayer(state, packet.owner);
  let atkMult = attacker?.attackMult ?? 1;
  // Shock Assault (BLITZ I): +20% attack efficiency, but only against
  // fortified positions — bunker buildings and mountain terrain.
  if (
    attacker?.techs.SHOCK_ASSAULT &&
    (target.building === "BUNKER" ||
      state.map.sectors[target.id]?.terrain === "MOUNTAIN")
  ) {
    atkMult *= SHOCK_ASSAULT_MULT;
  }
  const result = resolveCombat(packet.troops, atkMult, target.troops, defenseMult(state, target));
  if (result.captured) {
    onCapture(state, target, packet.owner);
    target.troops = Math.min(SECTOR_TROOP_CAP, result.attackerRemaining);
  } else {
    target.troops = result.defenderRemaining;
  }
}

/**
 * Gold price of the player's NEXT bunker: 40 for the first, +20 for every
 * bunker they already own. Fortifying the whole map gets expensive fast —
 * the flat 40-for-everything price let players bunker ~90% of the land.
 */
export function nextBunkerCost(state: GameState, playerId: number): number {
  let owned = 0;
  for (const s of state.sectors) {
    if (s.owner === playerId && s.building === "BUNKER") owned += 1;
  }
  return BUNKER_COST + owned * BUNKER_COST_STEP;
}

/** Build a Bunker (+50% defense) on an owned sector. Needs FORTIFICATION I. */
export function buildBunker(state: GameState, playerId: number, sectorId: number): boolean {
  const player = getPlayer(state, playerId);
  const sector = state.sectors[sectorId];
  if (!player || !sector) return false;
  if (!player.techs.BUNKERS) return false;
  if (sector.owner !== playerId || sector.building !== "NONE") return false;
  const cost = nextBunkerCost(state, playerId);
  if (player.gold < cost) return false;
  player.gold -= cost;
  sector.building = "BUNKER";
  return true;
}

/** Build a Supply Depot (extra supply source, max 2) on a supplied sector. Needs LOGISTICS II. */
export function buildDepot(state: GameState, playerId: number, sectorId: number): boolean {
  const player = getPlayer(state, playerId);
  const sector = state.sectors[sectorId];
  if (!player || !sector) return false;
  if (!player.techs.FORWARD_DEPOT) return false;
  if (sector.owner !== playerId || sector.building !== "NONE") return false;
  if (!sector.supplied) return false;
  if (player.depots >= MAX_DEPOTS_PER_PLAYER) return false;
  if (player.gold < DEPOT_COST) return false;
  player.gold -= DEPOT_COST;
  player.depots += 1;
  sector.building = "DEPOT";
  computeSupply(state);
  return true;
}

// ---------------------------------------------------------------------------
// Phase 3 — tech tree purchases & activated abilities.
// ---------------------------------------------------------------------------

/** True when the player could buy this tech right now (UI hint helper). */
export function canBuyTech(state: GameState, playerId: number, techId: TechId): boolean {
  const player = getPlayer(state, playerId);
  if (!player || !player.alive || state.finished) return false;
  const def = TECH_DEFS[techId];
  if (player.techs[techId]) return false;
  if (def.requires !== null && !player.techs[def.requires]) return false;
  return player.gold >= def.cost;
}

/**
 * Buys a technology for gold. Tier 2 requires the same branch's Tier 1.
 * Passive effects are read live by the engine (speed, shock assault, build
 * gates, ability unlocks), so buying only flips the flag — plus Motorized
 * Routes, which rewrites the player's movement multiplier.
 */
export function buyTech(state: GameState, playerId: number, techId: TechId): boolean {
  if (!canBuyTech(state, playerId, techId)) return false;
  const player = getPlayer(state, playerId);
  if (!player) return false;
  player.gold -= TECH_DEFS[techId].cost;
  player.techs[techId] = true;
  if (techId === "MOTORIZED_ROUTES") player.speedMult = MOTORIZED_SPEED_MULT;
  return true;
}

/**
 * Activates the Supply Shield (FORTIFICATION II): for SHIELD_TICKS the
 * player's cut-off sectors suffer half attrition. Re-arms after a cooldown.
 */
export function activateSupplyShield(state: GameState, playerId: number): boolean {
  const player = getPlayer(state, playerId);
  if (!player || !player.alive || state.finished) return false;
  if (!player.techs.SUPPLY_SHIELD) return false;
  if (state.tick < player.shieldReadyAtTick) return false;
  player.shieldUntilTick = state.tick + SHIELD_TICKS;
  player.shieldReadyAtTick = state.tick + SHIELD_COOLDOWN_TICKS;
  return true;
}

// ---------------------------------------------------------------------------
// Phase 3 — diplomacy: Non-Aggression Pacts & betrayal.
// ---------------------------------------------------------------------------

/** The active pact between two players, if any (order-independent). */
export function getPact(state: GameState, a: number, b: number): Pact | undefined {
  return state.pacts.find(
    (p) => (p.a === a && p.b === b) || (p.a === b && p.b === a),
  );
}

export function areAllied(state: GameState, a: number, b: number): boolean {
  return a !== b && getPact(state, a, b) !== undefined;
}

/** True while the player's Traitor mark (from breaking a pact) is visible. */
export function isTraitor(state: GameState, player: PlayerState): boolean {
  return player.traitorUntilTick >= 0 && state.tick < player.traitorUntilTick;
}

/** How many active NAPs a player currently holds. */
export function activePactCount(state: GameState, playerId: number): number {
  return state.pacts.filter((p) => p.a === playerId || p.b === playerId).length;
}

/** Offers a 2-minute NAP to another living player. One open offer per pair. */
export function proposePact(state: GameState, fromId: number, toId: number): boolean {
  if (state.finished || fromId === toId) return false;
  const from = getPlayer(state, fromId);
  const to = getPlayer(state, toId);
  if (!from?.alive || !to?.alive) return false;
  // A marked Traitor signs nothing until the mark fades — and nobody can
  // sign with one either. Betrayal has to cost something.
  if (isTraitor(state, from) || isTraitor(state, to)) return false;
  // Anti-spam cap: a pact web over the whole lobby is not diplomacy.
  if (
    activePactCount(state, fromId) >= MAX_ACTIVE_PACTS ||
    activePactCount(state, toId) >= MAX_ACTIVE_PACTS
  ) {
    return false;
  }
  if (areAllied(state, fromId, toId)) return false;
  const duplicate = state.proposals.some(
    (p) =>
      (p.from === fromId && p.to === toId) || (p.from === toId && p.to === fromId),
  );
  if (duplicate) return false;
  state.proposals.push({ from: fromId, to: toId, expiresTick: state.tick + PROPOSAL_TICKS });
  return true;
}

/** Accepts an open offer addressed to this player, forming the pact. */
export function acceptPact(state: GameState, playerId: number, fromId: number): boolean {
  const idx = state.proposals.findIndex((p) => p.from === fromId && p.to === playerId);
  if (idx < 0) return false;
  const from = getPlayer(state, fromId);
  const me = getPlayer(state, playerId);
  if (!from?.alive || !me?.alive || state.finished) return false;
  // The traitor ban and the pact cap bind at signing time too, not just
  // at offer time — marks and pacts may have changed while the offer sat.
  if (isTraitor(state, from) || isTraitor(state, me)) return false;
  if (
    activePactCount(state, fromId) >= MAX_ACTIVE_PACTS ||
    activePactCount(state, playerId) >= MAX_ACTIVE_PACTS
  ) {
    return false;
  }
  state.proposals.splice(idx, 1);
  // A reverse offer between the same pair is now moot.
  state.proposals = state.proposals.filter(
    (p) => !(p.from === playerId && p.to === fromId),
  );
  state.pacts.push({ a: fromId, b: playerId, expiresTick: state.tick + NAP_TICKS });
  return true;
}

/** Declines (removes) an open offer addressed to this player. */
export function declinePact(state: GameState, playerId: number, fromId: number): boolean {
  const idx = state.proposals.findIndex((p) => p.from === fromId && p.to === playerId);
  if (idx < 0) return false;
  state.proposals.splice(idx, 1);
  return true;
}

/**
 * Breaks an active pact early. This is the betrayal act: the pact dissolves
 * immediately, the breaker is marked Traitor for TRAITOR_TICKS, and the
 * match's betrayal counter rises. Attacks become legal again at once.
 */
export function breakPact(state: GameState, playerId: number, otherId: number): boolean {
  const idx = state.pacts.findIndex(
    (p) => (p.a === playerId && p.b === otherId) || (p.a === otherId && p.b === playerId),
  );
  if (idx < 0) return false;
  const breaker = getPlayer(state, playerId);
  if (!breaker) return false;
  state.pacts.splice(idx, 1);
  breaker.traitorUntilTick = state.tick + TRAITOR_TICKS;
  state.stats.betrayals += 1;
  return true;
}

/** Removes every pact and open offer touching a player (elimination cleanup). */
function clearDiplomacy(state: GameState, playerId: number): void {
  state.pacts = state.pacts.filter((p) => p.a !== playerId && p.b !== playerId);
  state.proposals = state.proposals.filter(
    (p) => p.from !== playerId && p.to !== playerId,
  );
}

// ---------------------------------------------------------------------------
// Phase 3 — Paratroop / Sabotage Drop (BLITZ II).
// ---------------------------------------------------------------------------

/**
 * Land-graph distance in hops between two sectors (ownership ignored), or
 * -1 when unreachable. Sea lanes do not count — paratroops fly over land.
 */
export function hopDistance(state: GameState, fromId: number, toId: number): number {
  if (fromId === toId) return 0;
  const seen = new Set<number>([fromId]);
  let frontier: number[] = [fromId];
  for (let hops = 1; hops <= PARA_MAX_HOPS; hops++) {
    const next: number[] = [];
    for (const cur of frontier) {
      const geom = state.map.sectors[cur];
      if (!geom) continue;
      for (const nb of geom.neighbors) {
        if (seen.has(nb)) continue;
        if (nb === toId) return hops;
        seen.add(nb);
        next.push(nb);
      }
    }
    if (next.length === 0) return -1;
    frontier = next;
  }
  return -1;
}

/**
 * Drops a percentage of a sector's troops by air onto an enemy/neutral
 * sector up to PARA_MAX_HOPS hops away — the classic move for severing a
 * supply line behind the front. Requires BLITZ II and a ready cooldown.
 * Allied (NAP) targets are protected exactly like ground attacks.
 */
export function paratroopDrop(
  state: GameState,
  playerId: number,
  fromId: number,
  toId: number,
  pct: number,
): TroopPacket | null {
  if (state.finished) return null;
  const player = getPlayer(state, playerId);
  if (!player || !player.alive) return null;
  if (!player.techs.PARATROOP) return null;
  if (state.tick < player.paraReadyAtTick) return null;
  const from = state.sectors[fromId];
  const to = state.sectors[toId];
  if (!from || !to || from.owner !== playerId || fromId === toId) return null;
  if (to.owner === playerId) return null;
  if (state.map.sectors[toId]?.terrain === "WATER") return null;
  if (to.owner !== 0 && areAllied(state, playerId, to.owner)) return null;
  const hops = hopDistance(state, fromId, toId);
  if (hops < 1 || hops > PARA_MAX_HOPS) return null;
  const clampedPct = Math.min(0.95, Math.max(0.05, pct));
  const count = Math.floor(from.troops * clampedPct);
  if (count < 1 || from.troops - count < 1) return null;

  from.troops -= count;
  player.paraReadyAtTick = state.tick + PARA_COOLDOWN_TICKS;
  const packet: TroopPacket = {
    id: state.nextPacketId++,
    owner: playerId,
    from: fromId,
    to: toId,
    troops: count,
    departTick: state.tick,
    arriveTick: state.tick + hops * PARA_TICKS_PER_HOP,
    viaSea: false,
    viaAir: true,
  };
  state.packets.push(packet);
  return packet;
}

/** Advances the simulation exactly one tick (100 ms). */
export function step(state: GameState): void {
  if (state.finished) return;
  state.tick += 1;
  const dt = 1 / TICK_RATE;

  // 1) Troop packets arrive (reinforce or fight).
  if (state.packets.length > 0) {
    const arriving = state.packets.filter((p) => p.arriveTick <= state.tick);
    state.packets = state.packets.filter((p) => p.arriveTick > state.tick);
    arriving.sort((a, b) => a.id - b.id);
    for (const packet of arriving) arrivePacket(state, packet);
  }

  // 2) Emergency HQ installation after the capital-fall shock.
  for (const player of state.players) {
    if (
      player.alive &&
      player.emergencyHqAtTick >= 0 &&
      state.tick >= player.emergencyHqAtTick &&
      player.hqSector < 0
    ) {
      const owned = state.sectors.filter((s) => s.owner === player.id);
      if (owned.length > 0) {
        // The emergency capital rises where the army actually is: the
        // strongest remaining garrison (ties break to the lowest id, so
        // the choice is deterministic) — never a random backwater.
        let chosen = owned[0] as SectorState;
        for (const s of owned) {
          if (s.troops > chosen.troops) chosen = s;
        }
        chosen.hqOf = player.id;
        player.hqSector = chosen.id;
      }
      player.emergencyHqAtTick = -1;
      player.shockUntilTick = -1;
    }
  }

  // 2b) Diplomacy maintenance: pacts and offers lapse with time. A pact
  // that runs its full course ends peacefully — no Traitor mark, no
  // betrayal counted. Only breakPact() is a betrayal.
  if (state.pacts.length > 0) {
    state.pacts = state.pacts.filter((p) => state.tick < p.expiresTick);
  }
  if (state.proposals.length > 0) {
    state.proposals = state.proposals.filter((p) => state.tick < p.expiresTick);
  }

  // 3) Supply BFS on schedule.
  if (state.tick % SUPPLY_RECALC_TICKS === 0) computeSupply(state);

  // 4) Regeneration, gold income, and encirclement attrition.
  for (const player of state.players) {
    if (!player.alive) continue;
    let income = 0;
    for (const s of state.sectors) {
      if (s.owner !== player.id) continue;
      const geom = state.map.sectors[s.id];
      if (!geom) continue;
      income += SECTOR_GOLD_PER_SEC;
      if (geom.terrain === "POWER_HUB") income += HUB_GOLD_PER_SEC;
    }
    player.gold += income * dt;
  }
  for (const s of state.sectors) {
    if (s.owner === 0) continue;
    const geom = state.map.sectors[s.id];
    if (!geom) continue;
    if (s.supplied) {
      const regen = TERRAIN_REGEN_PER_SEC[geom.terrain] * dt;
      s.troops = Math.min(SECTOR_TROOP_CAP, s.troops + regen);
    } else {
      // Attrition: -5%/s down to a minimum of 1 (Supply Shield halves it).
      const owner = getPlayer(state, s.owner);
      const shielded = owner && owner.shieldUntilTick >= 0 && state.tick < owner.shieldUntilTick;
      const rate = ATTRITION_PER_SEC * (shielded ? 0.5 : 1);
      if (s.troops > 1) {
        s.troops = Math.max(1, s.troops * (1 - rate * dt));
      }
    }
    if (!Number.isFinite(s.troops) || s.troops < 0) s.troops = 0;
  }

  // 5) Early victory: a player holding >= 35% of all land sectors has
  // won the continent — the match ends on the spot instead of idling to
  // the clock with the outcome already decided.
  if (!state.finished) {
    let landTotal = 0;
    const landOwned = new Map<number, number>();
    for (const g of state.map.sectors) {
      if (g.terrain === "WATER") continue;
      landTotal += 1;
      const owner = state.sectors[g.id]?.owner ?? 0;
      if (owner !== 0) landOwned.set(owner, (landOwned.get(owner) ?? 0) + 1);
    }
    if (landTotal > 0) {
      for (const player of state.players) {
        if (!player.alive) continue;
        if ((landOwned.get(player.id) ?? 0) / landTotal >= EARLY_VICTORY_LAND_SHARE) {
          state.finished = true;
          state.winner = player.id;
          state.endReason = "land";
          break;
        }
      }
    }
  }

  // 6) Match end at the clock: most sectors wins (ties broken by troops).
  if (!state.finished && state.tick >= state.matchTicks) {
    state.finished = true;
    state.endReason = "time";
    let bestId = 0;
    let bestScore = -1;
    for (const player of state.players) {
      if (!player.alive) continue;
      let score = 0;
      for (const s of state.sectors) {
        if (s.owner === player.id) score += 1000 + s.troops;
      }
      if (score > bestScore) {
        bestScore = score;
        bestId = player.id;
      }
    }
    state.winner = bestId;
  }
}

/** Runs the simulation forward n ticks. Convenience for tests and the server. */
export function runTicks(state: GameState, ticks: number): void {
  for (let i = 0; i < ticks; i++) step(state);
}

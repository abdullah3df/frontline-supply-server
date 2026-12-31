/**
 * FRONTLINE: SUPPLY — tactical bot brains (Phase 3).
 *
 * Pure and deterministic, exactly like the engine: a bot sees only the
 * public GameState and acts exclusively through the engine's command API
 * (dispatch, buyTech, buildBunker, buildDepot, paratroopDrop, pact calls) —
 * the same commands a human issues. No internal writes, no cheats, no
 * Math.random: every brain owns a seeded RNG stream, so a bot match
 * replays bit-for-bit from (map seed, bot seed).
 *
 * Personalities:
 *  - EXPANSIONIST: grabs land fast, thin margins, tech for speed & shock.
 *  - FORTRESS: bunkers chokepoints, hoards gold, only attacks sure things.
 *  - FLANKER: hunts thin corridors and severs supply lines, paratroop drops.
 *
 * Mandatory behaviors (all personalities, weighted differently): value
 * POWER_HUB / MOUNTAIN sectors, detect and cut enemy supply corridors,
 * defend threatened chokepoints, spend gold on tech and bunkers, and run
 * opportunistic diplomacy (accept when weak, betray when it pays).
 */
import {
  acceptPact,
  activateSupplyShield,
  areAllied,
  breakPact,
  buildBunker,
  buildDepot,
  buyTech,
  declinePact,
  defenseMult,
  dispatch,
  getPlayer,
  isTraitor,
  nextBunkerCost,
  paratroopDrop,
  proposePact,
} from "./engine.js";
import { createRng, type Rng } from "./rng.js";
import {
  DEPOT_COST,
  TECH_DEFS,
  type GameState,
  type PlayerState,
  type SectorState,
  type TechId,
  type Terrain,
} from "./types.js";

export type BotPersonality = "EXPANSIONIST" | "FORTRESS" | "FLANKER";

export const BOT_PERSONALITIES: readonly BotPersonality[] = [
  "EXPANSIONIST",
  "FORTRESS",
  "FLANKER",
];

interface BotBrain {
  playerId: number;
  personality: BotPersonality;
  rng: Rng;
  nextThinkTick: number;
  thinkInterval: number;
  /** Per-target tick before which this bot will not re-offer a pact. */
  proposalCooldown: Map<number, number>;
  lastBreakTick: number;
}

/** Terrain desirability when choosing what to capture. */
const TERRAIN_VALUE: Readonly<Record<Terrain, number>> = {
  PLAINS: 8,
  MOUNTAIN: 22,
  POWER_HUB: 30,
  PORT: 16,
  WATER: -1000,
};

/** Tech purchase order per personality (engine enforces tier prerequisites). */
const TECH_PRIORITY: Readonly<Record<BotPersonality, readonly TechId[]>> = {
  EXPANSIONIST: [
    "MOTORIZED_ROUTES",
    "SHOCK_ASSAULT",
    "FORWARD_DEPOT",
    "PARATROOP",
    "BUNKERS",
    "SUPPLY_SHIELD",
  ],
  FORTRESS: [
    "BUNKERS",
    "SUPPLY_SHIELD",
    "FORWARD_DEPOT",
    "MOTORIZED_ROUTES",
    "SHOCK_ASSAULT",
    "PARATROOP",
  ],
  FLANKER: [
    "MOTORIZED_ROUTES",
    "FORWARD_DEPOT",
    "PARATROOP",
    "SHOCK_ASSAULT",
    "BUNKERS",
    "SUPPLY_SHIELD",
  ],
};

/** Attack confidence required per personality (attack power / defense power). */
const ATTACK_MARGIN: Readonly<Record<BotPersonality, number>> = {
  EXPANSIONIST: 1.02,
  FLANKER: 1.12,
  FORTRESS: 1.3,
};

/** Gold a bot tries to keep unspent for builds after buying tech. */
const GOLD_RESERVE: Readonly<Record<BotPersonality, number>> = {
  EXPANSIONIST: 10,
  FLANKER: 20,
  FORTRESS: 30,
};

export class BotManager {
  private readonly brains: BotBrain[] = [];

  /**
   * @param state      the match state (used for the current tick only)
   * @param playerIds  seats driven by bots
   * @param seed       bot seed — same seed + same match = same bot match
   */
  constructor(state: GameState, playerIds: readonly number[], seed: number) {
    const offset = Math.abs(seed) % BOT_PERSONALITIES.length;
    playerIds.forEach((playerId, i) => {
      const personality =
        BOT_PERSONALITIES[(offset + i) % BOT_PERSONALITIES.length] ?? "EXPANSIONIST";
      const rng = createRng((seed ^ Math.imul(playerId, 0x85ebca6b)) >>> 0);
      this.brains.push({
        playerId,
        personality,
        rng,
        nextThinkTick: state.tick + ((playerId * 3) % 9) + rng.int(4),
        thinkInterval:
          personality === "EXPANSIONIST" ? 8 : personality === "FLANKER" ? 9 : 12,
        proposalCooldown: new Map(),
        lastBreakTick: -100000,
      });
    });
  }

  personalityOf(playerId: number): BotPersonality | undefined {
    return this.brains.find((b) => b.playerId === playerId)?.personality;
  }

  /** Advances every bot by one tick; brains act on their own think cadence. */
  step(state: GameState): void {
    if (state.finished) return;
    for (const brain of this.brains) {
      const player = getPlayer(state, brain.playerId);
      if (!player?.alive) continue;
      if (state.tick < brain.nextThinkTick) continue;
      brain.nextThinkTick = state.tick + brain.thinkInterval + brain.rng.int(5);
      think(state, brain);
    }
  }
}

// ---------------------------------------------------------------------------
// Shared tactical analysis helpers (public state only).
// ---------------------------------------------------------------------------

function ownedSectors(state: GameState, playerId: number): SectorState[] {
  return state.sectors.filter((s) => s.owner === playerId);
}

function sectorCount(state: GameState, playerId: number): number {
  let n = 0;
  for (const s of state.sectors) if (s.owner === playerId) n += 1;
  return n;
}

/** Supply sources of a player: HQ sector + depot sectors (mirrors supply.ts). */
function supplySources(state: GameState, playerId: number): number[] {
  const sources: number[] = [];
  const player = getPlayer(state, playerId);
  if (player && player.hqSector >= 0) {
    const hq = state.sectors[player.hqSector];
    if (hq && hq.owner === playerId) sources.push(hq.id);
  }
  for (const s of state.sectors) {
    if (s.owner === playerId && s.building === "DEPOT") sources.push(s.id);
  }
  return sources;
}

/**
 * Sectors of `playerId` reachable from their supply sources while treating
 * `excludeId` as lost. Mirrors the supply BFS rules (friendly land + owned
 * port-to-port sea lanes).
 */
function reachableSupplied(
  state: GameState,
  playerId: number,
  excludeId: number,
): Set<number> {
  const visited = new Set<number>();
  const queue: number[] = [];
  for (const src of supplySources(state, playerId)) {
    if (src === excludeId || visited.has(src)) continue;
    visited.add(src);
    queue.push(src);
  }
  while (queue.length > 0) {
    const curId = queue.shift() as number;
    const geom = state.map.sectors[curId];
    if (!geom) continue;
    const visit = (nbId: number): void => {
      if (nbId === excludeId || visited.has(nbId)) return;
      const nb = state.sectors[nbId];
      if (!nb || nb.owner !== playerId) return;
      visited.add(nbId);
      queue.push(nbId);
    };
    for (const nbId of geom.neighbors) {
      if (state.map.sectors[nbId]?.terrain !== "WATER") visit(nbId);
    }
    if (geom.terrain === "PORT") {
      for (const seaId of geom.seaNeighbors) visit(seaId);
    }
  }
  return visited;
}

/**
 * How many of the victim's currently-supplied sectors would be cut off if
 * `sectorId` fell — the collateral damage of severing a corridor there.
 * This is the flanker's core sense: thin bridges with fat tails.
 */
export function disconnectionImpact(
  state: GameState,
  victimId: number,
  sectorId: number,
): number {
  const reachable = reachableSupplied(state, victimId, sectorId);
  let impact = 0;
  for (const s of state.sectors) {
    if (s.owner !== victimId || s.id === sectorId) continue;
    if (s.supplied && !reachable.has(s.id)) impact += 1;
  }
  return impact;
}

/** BFS land-graph distances from a sector (ownership ignored), capped. */
function landDistances(
  state: GameState,
  fromId: number,
  maxHops: number,
): Map<number, number> {
  const dist = new Map<number, number>([[fromId, 0]]);
  let frontier: number[] = [fromId];
  for (let d = 1; d <= maxHops; d++) {
    const next: number[] = [];
    for (const cur of frontier) {
      const geom = state.map.sectors[cur];
      if (!geom) continue;
      for (const nb of geom.neighbors) {
        if (dist.has(nb)) continue;
        if (state.map.sectors[nb]?.terrain === "WATER") continue;
        dist.set(nb, d);
        next.push(nb);
      }
    }
    if (next.length === 0) break;
    frontier = next;
  }
  return dist;
}

/** Estimated attack power of sending `pct` of a sector's troops. */
function attackPowerOf(
  state: GameState,
  player: PlayerState,
  from: SectorState,
  target: SectorState,
  pct: number,
): number {
  const sent = Math.floor(from.troops * pct);
  let mult = player.attackMult;
  if (
    player.techs.SHOCK_ASSAULT &&
    (target.building === "BUNKER" ||
      state.map.sectors[target.id]?.terrain === "MOUNTAIN")
  ) {
    mult *= 1.2;
  }
  return sent * mult;
}

function defensePowerOf(state: GameState, sector: SectorState): number {
  return sector.troops * defenseMult(state, sector);
}

function isBorderSector(state: GameState, sector: SectorState): boolean {
  const geom = state.map.sectors[sector.id];
  if (!geom) return false;
  for (const nb of geom.neighbors) {
    const n = state.sectors[nb];
    if (n && n.owner !== sector.owner && state.map.sectors[nb]?.terrain !== "WATER") {
      return true;
    }
  }
  return geom.seaNeighbors.some((nb) => state.sectors[nb]?.owner !== sector.owner);
}

/** All land/sea links of a sector as target ids. */
function linksOf(state: GameState, sectorId: number): number[] {
  const geom = state.map.sectors[sectorId];
  if (!geom) return [];
  return [...geom.neighbors, ...geom.seaNeighbors];
}

// ---------------------------------------------------------------------------
// The think cycle.
// ---------------------------------------------------------------------------

function think(state: GameState, brain: BotBrain): void {
  const me = getPlayer(state, brain.playerId);
  if (!me?.alive || state.finished) return;

  answerProposals(state, brain, me);
  runEconomy(state, brain, me);
  runDiplomacy(state, brain, me);
  runMilitary(state, brain, me);
}

// --- diplomacy in -----------------------------------------------------------

function answerProposals(state: GameState, brain: BotBrain, me: PlayerState): void {
  const mine = sectorCount(state, me.id);
  const myTrouble = ownedSectors(state, me.id).some((s) => !s.supplied);
  for (const offer of [...state.proposals]) {
    if (offer.to !== me.id) continue;
    const proposer = getPlayer(state, offer.from);
    if (!proposer?.alive) continue;
    // Nobody signs with a marked Traitor: a commander who just broke a
    // pact gets a flat refusal until the mark fades.
    if (isTraitor(state, proposer)) {
      declinePact(state, me.id, offer.from);
      brain.proposalCooldown.set(offer.from, state.tick + 900);
      continue;
    }
    const theirs = sectorCount(state, offer.from);
    // Never sign away a meal: a much weaker proposer is a target, not a
    // partner — except for fortress minds, who take peace where offered.
    if (theirs < mine * 0.45 && brain.personality !== "FORTRESS") {
      declinePact(state, me.id, offer.from);
      brain.proposalCooldown.set(offer.from, state.tick + 900);
      continue;
    }
    const base =
      brain.personality === "FORTRESS" ? 0.9 : brain.personality === "FLANKER" ? 0.72 : 0.62;
    const acceptChance = myTrouble || theirs >= mine ? Math.min(0.97, base + 0.2) : base;
    if (brain.rng.next() < acceptChance) {
      acceptPact(state, me.id, offer.from);
    } else {
      declinePact(state, me.id, offer.from);
      brain.proposalCooldown.set(offer.from, state.tick + 600);
    }
  }
}

// --- economy ----------------------------------------------------------------

function runEconomy(state: GameState, brain: BotBrain, me: PlayerState): void {
  // Supply Shield the moment territory is cut and the ability is armed.
  if (
    me.techs.SUPPLY_SHIELD &&
    state.tick >= me.shieldReadyAtTick &&
    ownedSectors(state, me.id).some((s) => !s.supplied)
  ) {
    activateSupplyShield(state, me.id);
  }

  // Tech: first affordable item on the personality's shopping list.
  const reserve = GOLD_RESERVE[brain.personality];
  for (const techId of TECH_PRIORITY[brain.personality]) {
    if (me.techs[techId]) continue;
    const def = TECH_DEFS[techId];
    if (def.requires !== null && !me.techs[def.requires]) continue;
    if (me.gold < def.cost + reserve) continue;
    buyTech(state, me.id, techId);
    break; // one purchase per think keeps gold for builds
  }

  // Bunkers on the sectors that hurt most to lose: HQ, mountain passes,
  // depot sites and supply chokepoints on the border. The price climbs
  // with every bunker already owned (engine-side escalation).
  if (me.techs.BUNKERS && me.gold >= nextBunkerCost(state, me.id) + 10) {
    const candidate = pickBunkerSite(state, me.id);
    if (candidate >= 0) buildBunker(state, me.id, candidate);
  }

  // Forward depots anchor deep pushes: supplied, on the front, far from HQ.
  if (
    me.techs.FORWARD_DEPOT &&
    me.depots < 2 &&
    me.gold >= DEPOT_COST + 15 &&
    me.hqSector >= 0
  ) {
    const candidate = pickDepotSite(state, me.id);
    if (candidate >= 0) buildDepot(state, me.id, candidate);
  }
}

function pickBunkerSite(state: GameState, playerId: number): number {
  let best = -1;
  let bestScore = 0;
  for (const s of ownedSectors(state, playerId)) {
    if (s.building !== "NONE") continue;
    const geom = state.map.sectors[s.id];
    if (!geom || geom.terrain === "WATER") continue;
    let score = 0;
    if (s.hqOf === playerId) score += 50;
    if (geom.terrain === "MOUNTAIN") score += 26;
    if (geom.terrain === "POWER_HUB") score += 14;
    if (isBorderSector(state, s)) score += 12;
    // A chokepoint whose loss strands friendly sectors is priceless.
    score += disconnectionImpact(state, playerId, s.id) * 9;
    if (score > bestScore) {
      bestScore = score;
      best = s.id;
    }
  }
  return bestScore >= 12 ? best : -1;
}

function pickDepotSite(state: GameState, playerId: number): number {
  const me = getPlayer(state, playerId);
  if (!me || me.hqSector < 0) return -1;
  const dist = landDistances(state, me.hqSector, 10);
  let best = -1;
  let bestScore = 0;
  for (const s of ownedSectors(state, playerId)) {
    if (s.building !== "NONE" || !s.supplied) continue;
    const d = dist.get(s.id);
    if (d === undefined || d < 4) continue; // must anchor a real push
    if (!isBorderSector(state, s)) continue;
    const score = d * 4 + s.troops * 0.05;
    if (score > bestScore) {
      bestScore = score;
      best = s.id;
    }
  }
  return best;
}

// --- diplomacy out ----------------------------------------------------------

function runDiplomacy(state: GameState, brain: BotBrain, me: PlayerState): void {
  const mine = sectorCount(state, me.id);

  // Opportunistic betrayal: an ally grown fat and weak next to a strong
  // stack of mine is a meal. Flankers and expansionists take it; the
  // traitor mark is a price, not a deterrent.
  if (
    brain.personality !== "FORTRESS" &&
    state.tick > 900 &&
    state.tick - brain.lastBreakTick > 1200
  ) {
    for (const pact of state.pacts) {
      const otherId = pact.a === me.id ? pact.b : pact.b === me.id ? pact.a : -1;
      if (otherId < 0) continue;
      const other = getPlayer(state, otherId);
      if (!other?.alive) continue;
      if (sectorCount(state, otherId) > mine * 0.55) continue;
      const strike = findStrike(state, me, otherId, 1.05);
      if (strike && brain.rng.next() < 0.55) {
        if (breakPact(state, me.id, otherId)) {
          brain.lastBreakTick = state.tick;
          dispatch(state, me.id, strike.from, strike.to, 0.75);
          return;
        }
      }
    }
  }

  // Self-preservation: offer peace to a clearly stronger bordering rival.
  const threat = strongestBorderRival(state, me.id);
  if (threat > 0) {
    const theirCount = sectorCount(state, threat);
    const cooldownUntil = brain.proposalCooldown.get(threat) ?? -1;
    const fortressDiplomacy = brain.personality === "FORTRESS" && state.tick < 2400;
    if (
      state.tick >= cooldownUntil &&
      !areAllied(state, me.id, threat) &&
      (theirCount > mine * 1.3 || fortressDiplomacy)
    ) {
      if (proposePact(state, me.id, threat)) {
        brain.proposalCooldown.set(threat, state.tick + 1200);
      }
    }
  }
}

/** A winning strike from my strongest border stack into `victimId`'s land. */
function findStrike(
  state: GameState,
  me: PlayerState,
  victimId: number,
  margin: number,
): { from: number; to: number } | null {
  let best: { from: number; to: number } | null = null;
  let bestPower = 0;
  for (const s of ownedSectors(state, me.id)) {
    for (const nbId of linksOf(state, s.id)) {
      const target = state.sectors[nbId];
      if (!target || target.owner !== victimId) continue;
      if (state.map.sectors[nbId]?.terrain === "WATER") continue;
      const power = attackPowerOf(state, me, s, target, 0.75);
      if (power > defensePowerOf(state, target) * margin && power > bestPower) {
        bestPower = power;
        best = { from: s.id, to: nbId };
      }
    }
  }
  return best;
}

function strongestBorderRival(state: GameState, playerId: number): number {
  const counts = new Map<number, number>();
  for (const s of ownedSectors(state, playerId)) {
    for (const nbId of linksOf(state, s.id)) {
      const n = state.sectors[nbId];
      if (!n || n.owner === 0 || n.owner === playerId) continue;
      counts.set(n.owner, (counts.get(n.owner) ?? 0) + 1);
    }
  }
  let best = -1;
  let bestSectors = 0;
  for (const [rivalId] of counts) {
    const c = sectorCount(state, rivalId);
    if (c > bestSectors) {
      bestSectors = c;
      best = rivalId;
    }
  }
  return best;
}

// --- military ---------------------------------------------------------------

function runMilitary(state: GameState, brain: BotBrain, me: PlayerState): void {
  const mine = ownedSectors(state, me.id);
  if (mine.length === 0) return;

  // 1) Defend what is threatened — chokepoints and the capital first.
  if (defendThreatened(state, brain, me)) return;

  // 2) Sever an enemy supply corridor when the collateral is worth it.
  const severThreshold = brain.personality === "EXPANSIONIST" ? 3 : 2;
  if (severAttack(state, brain, me, severThreshold)) return;

  // 2b) Combined assault: when no single border stack can crack a target
  // but two or three neighbouring stacks arriving together can, mass them
  // — capitals and passive, dug-in players are the prime victims. This is
  // what makes sitting still and doing nothing dangerous.
  if (combinedAssault(state, brain, me)) return;

  // 3) Paratroop sabotage (flankers live for this; others rarely).
  if (me.techs.PARATROOP && state.tick >= me.paraReadyAtTick) {
    const eager = brain.personality === "FLANKER" || brain.rng.next() < 0.3;
    if (eager && paratroopSabotage(state, brain, me)) return;
  }

  // 4) Expand or attack the best-scoring border target.
  if (attackBestTarget(state, brain, me)) return;

  // 5) Nothing to strike: stage interior troops toward the front.
  stageTowardFront(state, me);
}

function defendThreatened(
  state: GameState,
  brain: BotBrain,
  me: PlayerState,
): boolean {
  // Inbound enemy power per target sector.
  const inbound = new Map<number, number>();
  for (const p of state.packets) {
    const target = state.sectors[p.to];
    if (target && target.owner === me.id && p.owner !== me.id) {
      inbound.set(p.to, (inbound.get(p.to) ?? 0) + p.troops);
    }
  }

  let worst: SectorState | null = null;
  let worstDanger = 0;
  for (const s of ownedSectors(state, me.id)) {
    let danger = 0;
    const incoming = inbound.get(s.id) ?? 0;
    if (incoming > 0) danger += incoming * 1.6;
    for (const nbId of linksOf(state, s.id)) {
      const n = state.sectors[nbId];
      if (!n || n.owner === 0 || n.owner === me.id) continue;
      if (areAllied(state, me.id, n.owner)) continue;
      if (n.troops > s.troops * 1.25) danger += n.troops - s.troops;
    }
    if (danger <= 0) continue;
    // Importance weights what is worth saving.
    let importance = 1;
    if (s.hqOf === me.id) importance = 3;
    else if (s.building === "DEPOT") importance = 2.2;
    else if (s.building === "BUNKER") importance = 1.6;
    else if (state.map.sectors[s.id]?.terrain === "MOUNTAIN") importance = 1.8;
    else if (disconnectionImpact(state, me.id, s.id) >= 2) importance = 2;
    const weighted = danger * importance;
    if (weighted > worstDanger) {
      worstDanger = weighted;
      worst = s;
    }
  }
  if (!worst) return false;

  // Reinforce from the strongest adjacent friendly sector that can spare it.
  let donor: SectorState | null = null;
  for (const nbId of linksOf(state, worst.id)) {
    const n = state.sectors[nbId];
    if (!n || n.owner !== me.id || n.id === worst.id) continue;
    if (n.troops < 14) continue;
    if (!donor || n.troops > donor.troops) donor = n;
  }
  if (!donor) return false;
  void brain;
  return dispatch(state, me.id, donor.id, worst.id, 0.5) !== null;
}

function severAttack(
  state: GameState,
  brain: BotBrain,
  me: PlayerState,
  minImpact: number,
): boolean {
  let best: { from: number; to: number; impact: number } | null = null;
  for (const s of ownedSectors(state, me.id)) {
    if (s.troops < 15) continue;
    for (const nbId of linksOf(state, s.id)) {
      const target = state.sectors[nbId];
      if (!target || target.owner === 0 || target.owner === me.id) continue;
      if (state.map.sectors[nbId]?.terrain === "WATER") continue;
      if (areAllied(state, me.id, target.owner)) continue;
      if (state.packets.some((p) => p.owner === me.id && p.to === nbId)) continue;
      // Cheap gate first: only run the supply analysis on plausible cuts.
      const power = attackPowerOf(state, me, s, target, 0.75);
      if (power <= defensePowerOf(state, target) * 0.95) continue;
      const impact = disconnectionImpact(state, target.owner, nbId);
      if (impact < minImpact) continue;
      if (!best || impact > best.impact) best = { from: s.id, to: nbId, impact };
    }
  }
  if (!best) return false;
  void brain;
  return dispatch(state, me.id, best.from, best.to, 0.75) !== null;
}

/**
 * Massed attack on one hard target from up to three adjacent sectors at
 * once. Only fires when no single source beats the target alone (the
 * normal attack flow owns those) but the combined weight clears the
 * personality's margin — the fix for "doing nothing is safer than
 * playing": an idle player's capital is exactly the kind of fat,
 * static target this hunts.
 */
function combinedAssault(
  state: GameState,
  brain: BotBrain,
  me: PlayerState,
): boolean {
  const margin = ATTACK_MARGIN[brain.personality];
  // Group my usable border stacks by the enemy sector they can hit.
  const byTarget = new Map<number, SectorState[]>();
  for (const s of ownedSectors(state, me.id)) {
    if (s.troops < 15) continue;
    for (const nbId of linksOf(state, s.id)) {
      const target = state.sectors[nbId];
      if (!target || target.owner === 0 || target.owner === me.id) continue;
      if (state.map.sectors[nbId]?.terrain === "WATER") continue;
      if (areAllied(state, me.id, target.owner)) continue;
      const arr = byTarget.get(nbId) ?? [];
      arr.push(s);
      byTarget.set(nbId, arr);
    }
  }

  let best: { target: number; sources: SectorState[]; score: number } | null = null;
  for (const [targetId, sources] of byTarget) {
    if (sources.length < 2) continue;
    // A wave is already inbound on this target — let it land first.
    if (state.packets.some((p) => p.owner === me.id && p.to === targetId)) continue;
    const target = state.sectors[targetId];
    if (!target) continue;
    const defense = defensePowerOf(state, target);
    const ranked = sources
      .map((s) => ({ s, power: attackPowerOf(state, me, s, target, 0.75) }))
      .sort((a, b) => b.power - a.power);
    const strongest = ranked[0];
    if (!strongest || strongest.power > defense * margin) continue; // solo job
    const chosen = ranked.slice(0, 3);
    const total = chosen.reduce((n, c) => n + c.power, 0);
    if (total <= defense * margin) continue;
    const geom = state.map.sectors[targetId];
    let score = geom ? TERRAIN_VALUE[geom.terrain] : 0;
    if (target.hqOf !== null && target.hqOf !== me.id) score += 34; // capitals first
    score += disconnectionImpact(state, target.owner, targetId) * 7;
    score += (total - defense) * 0.1; // prefer comfortable overkill
    score += brain.rng.next() * 2;
    if (!best || score > best.score) {
      best = { target: targetId, sources: chosen.map((c) => c.s), score };
    }
  }
  if (!best) return false;
  let launched = 0;
  for (const src of best.sources) {
    if (dispatch(state, me.id, src.id, best.target, 0.75) !== null) launched += 1;
  }
  return launched >= 2;
}

function paratroopSabotage(
  state: GameState,
  brain: BotBrain,
  me: PlayerState,
): boolean {
  // Candidate targets: enemy sectors within 3 hops of my strongest stacks
  // whose capture strands at least two supplied enemy sectors.
  let best: { from: number; to: number; score: number } | null = null;
  const stacks = ownedSectors(state, me.id)
    .filter((s) => s.troops >= 25)
    .sort((a, b) => b.troops - a.troops)
    .slice(0, 4);
  for (const from of stacks) {
    const near = landDistances(state, from.id, 3);
    for (const [targetId, hops] of near) {
      if (hops === 0) continue;
      const target = state.sectors[targetId];
      if (!target || target.owner === 0 || target.owner === me.id) continue;
      if (areAllied(state, me.id, target.owner)) continue;
      const power = attackPowerOf(state, me, from, target, 0.75);
      if (power <= defensePowerOf(state, target) * 1.05) continue;
      const impact = disconnectionImpact(state, target.owner, targetId);
      if (impact < 2) continue;
      const score = impact * 20 - hops * 3 + brain.rng.next() * 4;
      if (!best || score > best.score) best = { from: from.id, to: targetId, score };
    }
  }
  if (!best) return false;
  return paratroopDrop(state, me.id, best.from, best.to, 0.75) !== null;
}

function attackBestTarget(
  state: GameState,
  brain: BotBrain,
  me: PlayerState,
): boolean {
  const margin = ATTACK_MARGIN[brain.personality];
  let best: { from: number; to: number; score: number } | null = null;
  for (const s of ownedSectors(state, me.id)) {
    if (s.troops < 12) continue;
    for (const nbId of linksOf(state, s.id)) {
      const target = state.sectors[nbId];
      if (!target || target.owner === me.id) continue;
      const geom = state.map.sectors[nbId];
      if (!geom || geom.terrain === "WATER") continue;
      if (target.owner !== 0 && areAllied(state, me.id, target.owner)) continue;
      if (state.packets.some((p) => p.owner === me.id && p.to === nbId)) continue;
      const power = attackPowerOf(state, me, s, target, 0.75);
      const defense = defensePowerOf(state, target);
      // Fortress minds leave rival players alone unless it is a sure thing
      // against a starving sector; everyone expands into neutrals freely.
      const needed =
        target.owner !== 0 && brain.personality === "FORTRESS" && target.supplied
          ? defense * margin * 1.25
          : defense * margin;
      if (power <= needed) continue;
      let score = TERRAIN_VALUE[geom.terrain];
      if (!target.supplied && target.owner !== 0) score += 20; // finish the starving
      if (target.owner === 0) score += 6;
      if (target.hqOf !== null && target.hqOf !== me.id) score += 26; // decapitation
      score -= defense * 0.35;
      score += brain.rng.next() * 3;
      if (!best || score > best.score) best = { from: s.id, to: nbId, score };
    }
  }
  if (!best) return false;
  return dispatch(state, me.id, best.from, best.to, 0.75) !== null;
}

function stageTowardFront(state: GameState, me: PlayerState): boolean {
  // Distance-to-front over my own territory: border sectors are 0.
  const dist = new Map<number, number>();
  const queue: number[] = [];
  for (const s of ownedSectors(state, me.id)) {
    if (isBorderSector(state, s)) {
      dist.set(s.id, 0);
      queue.push(s.id);
    }
  }
  while (queue.length > 0) {
    const cur = queue.shift() as number;
    const d = dist.get(cur) as number;
    for (const nbId of linksOf(state, cur)) {
      const n = state.sectors[nbId];
      if (!n || n.owner !== me.id || dist.has(nbId)) continue;
      dist.set(nbId, d + 1);
      queue.push(nbId);
    }
  }

  let moved = false;
  for (const s of ownedSectors(state, me.id)) {
    const d = dist.get(s.id);
    if (d === undefined || d === 0) continue;
    if (s.troops < 40 || !s.supplied) continue;
    // Move half the garrison one step closer to the front.
    let nextHop = -1;
    for (const nbId of linksOf(state, s.id)) {
      const nd = dist.get(nbId);
      if (nd !== undefined && nd < d) {
        nextHop = nbId;
        break;
      }
    }
    if (nextHop >= 0 && dispatch(state, me.id, s.id, nextHop, 0.5) !== null) {
      moved = true;
    }
  }
  return moved;
}

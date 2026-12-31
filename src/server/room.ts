/**
 * FRONTLINE: SUPPLY — one authoritative online match ("room").
 *
 * A Room owns a GameState built by the exact shared engine the solo client
 * uses, advances it at 10 Hz, drives every non-human seat with the shared
 * BotManager, and broadcasts state as full snapshots + per-tick diffs.
 * Human commands arrive as intents and are applied through the engine API
 * under the sender's seat — the engine itself rejects anything illegal,
 * so a forged or confused client cannot break the match.
 *
 * Disconnect = takeover: when a human's socket drops mid-match, a bot
 * brain takes over their seat and the match plays on without them.
 *
 * DEVELOPER SEATS: a seat whose account role is "developer" (derived
 * server-side from the account email — see accounts.ts) starts the match
 * with every technology already researched and every gated feature open,
 * at no gold cost. This is decided here, on the server, from the seat's
 * authenticated role — never from anything the client sends.
 */
import { BotManager } from "../shared/bots.js";
import {
  acceptPact,
  activateSupplyShield,
  breakPact,
  buildBunker,
  buildDepot,
  buyTech,
  createMatch,
  declinePact,
  dispatch,
  paratroopDrop,
  proposePact,
  step,
} from "../shared/engine.js";
import { generateMap } from "../shared/mapgen.js";
import {
  MOTORIZED_SPEED_MULT,
  TECH_IDS,
  TICK_RATE,
  type GameState,
} from "../shared/types.js";
import {
  round2,
  sectorTuple,
  type AccountRole,
  type GameCommand,
  type NetEndReason,
  type NetEvent,
  type SectorTuple,
  type ServerMessage,
} from "../shared/protocol.js";

export const ONLINE_PLAYER_COUNT = 20;
export const ONLINE_SECTOR_COUNT = 200;
/** Full resync cadence: a complete snapshot every 10 s of match time. */
const FULL_SYNC_EVERY_TICKS = 100;

const BOT_NAMES: readonly string[] = [
  "Vega", "Sable", "Falcon", "Ironside", "Nomad", "Harrier", "Cinder",
  "Bastion", "Tempest", "Onyx", "Raptor", "Monsoon", "Cobalt", "Ember",
  "Warden", "Zephyr", "Havoc", "Quarry", "Sirocco", "Talon", "Umbra",
  "Vertex", "Yonder", "Zenith",
];

export interface Seat {
  playerId: number;
  name: string;
  /** Authenticated account email, or null for guests and bot seats. */
  email: string | null;
  role: AccountRole;
  /** True while a connected human drives this seat. Bot seats and
   *  taken-over seats are bot-driven. */
  human: boolean;
}

export interface RoomHooks {
  /** Delivers a message to one seat's live connection (no-op if away). */
  sendTo(playerId: number, msg: ServerMessage): void;
  /** Fired once when the room's match is completely over. */
  onMatchOver(room: Room): void;
  /** Folds a finished match into a registered account's lifetime stats
   *  and returns the updated totals (undefined for guests/unknown). */
  onRecordStats(
    email: string,
    won: boolean,
    captures: number,
  ): import("../shared/protocol.js").AccountStats | undefined;
}

interface SeatConn {
  attached: boolean;
  /** This seat's human has already been sent their personal match_end. */
  endSent: boolean;
}

export class Room {
  readonly code: string | null;
  readonly state: GameState;
  readonly seats: Seat[] = [];
  private readonly hooks: RoomHooks;
  private readonly botManagers: BotManager[] = [];
  private readonly conns = new Map<number, SeatConn>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private over = false;
  /** Captures scored by each player id, for account stats. */
  private readonly capturesBy = new Map<number, number>();
  /** Seats whose lifetime stats were already folded in (exactly once). */
  private readonly statsRecorded = new Set<number>();

  // Differ baselines (last broadcast values).
  private prevSectors: SectorTuple[] = [];
  private prevPlayersJson: string[] = [];
  private prevPacketsJson = "";
  private prevPactsJson = "";
  private prevProposalsJson = "";
  private prevStatsJson = "";
  private prevSupplied: boolean[] = [];
  private prevAlive: boolean[] = [];
  private prevHqOf: Array<number | null> = [];
  private prevPacts = new Set<string>();
  private prevProposalKeys = new Set<string>();
  private prevTraitorUntil: number[] = [];
  private prevTechs: boolean[][] = [];
  private prevShieldUntil: number[] = [];

  constructor(opts: {
    code: string | null;
    /** Human seats in join order; the rest of the 20 seats become bots. */
    humans: Array<{ name: string; email: string | null; role: AccountRole }>;
    seed: number;
    matchTicks?: number;
    hooks: RoomHooks;
  }) {
    this.code = opts.code;
    this.hooks = opts.hooks;

    const names: string[] = [];
    opts.humans.forEach((h, i) => {
      this.seats.push({
        playerId: i + 1,
        name: h.name,
        email: h.email,
        role: h.role,
        human: true,
      });
      names.push(h.name);
    });
    let botIdx = 0;
    for (let id = opts.humans.length + 1; id <= ONLINE_PLAYER_COUNT; id++) {
      const name = BOT_NAMES[botIdx++ % BOT_NAMES.length] as string;
      this.seats.push({ playerId: id, name, email: null, role: "player", human: false });
      names.push(name);
    }

    const map = generateMap(opts.seed, {
      sectorCount: ONLINE_SECTOR_COUNT,
      playerCount: ONLINE_PLAYER_COUNT,
    });
    this.state = createMatch(map, {
      playerNames: names,
      ...(opts.matchTicks !== undefined ? { matchTicks: opts.matchTicks } : {}),
    });

    // Developer unlock — server-side, from the authenticated role only:
    // every technology researched from tick 0 (including the Motorized
    // Routes movement multiplier that buyTech would have applied), so
    // bunkers, depots, the supply shield and paratroop drops are all open
    // with no gold spent and no research order to follow.
    for (const seat of this.seats) {
      if (seat.role !== "developer") continue;
      const player = this.state.players[seat.playerId - 1];
      if (!player) continue;
      for (const tech of TECH_IDS) player.techs[tech] = true;
      player.speedMult = MOTORIZED_SPEED_MULT;
    }

    const botIds = this.seats.filter((s) => !s.human).map((s) => s.playerId);
    if (botIds.length > 0) {
      this.botManagers.push(new BotManager(this.state, botIds, opts.seed));
    }
    for (const seat of this.seats) {
      this.conns.set(seat.playerId, { attached: false, endSent: false });
    }
    this.snapshotBaselines();
  }

  // ------------------------------------------------------------ lifecycle
  start(): void {
    if (this.timer) return;
    // Everyone connected gets the match_start + a full first snapshot.
    for (const seat of this.seats) {
      if (!seat.human) continue;
      this.hooks.sendTo(seat.playerId, {
        t: "match_start",
        you: seat.playerId,
        map: this.state.map,
        names: this.state.players.map((p) => p.name),
        roles: this.seats.map((s) => s.role),
        matchTicks: this.state.matchTicks,
      });
    }
    this.broadcastSync(true, []);
    this.timer = setInterval(() => this.tick(), 1000 / TICK_RATE);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get finished(): boolean {
    return this.over;
  }

  /** Marks a seat as connected (its messages may be delivered). */
  attach(playerId: number): void {
    const conn = this.conns.get(playerId);
    if (conn) conn.attached = true;
  }

  /** A human's socket dropped: a bot brain takes over the seat at once. */
  detach(playerId: number): void {
    const conn = this.conns.get(playerId);
    if (conn) conn.attached = false;
    const seat = this.seats[playerId - 1];
    if (!seat || !seat.human || this.over) return;
    seat.human = false;
    const player = this.state.players[playerId - 1];
    if (player?.alive) {
      // A fresh BotManager for just this seat (brains act independently).
      this.botManagers.push(new BotManager(this.state, [playerId], this.state.map.seed ^ 0x5eed));
    }
    this.checkRoomDead();
  }

  // ------------------------------------------------------------- commands
  /** Applies one client intent. Illegal intents die quietly in the engine. */
  applyCommand(playerId: number, cmd: GameCommand): void {
    if (this.over) return;
    const seat = this.seats[playerId - 1];
    if (!seat || !seat.human) return; // taken-over seats ignore their ghost
    const st = this.state;
    const player = st.players[playerId - 1];
    if (!player?.alive || st.finished) return;
    switch (cmd.kind) {
      case "dispatch":
        dispatch(st, playerId, cmd.from, cmd.to, cmd.pct);
        break;
      case "buildBunker":
        buildBunker(st, playerId, cmd.sector);
        break;
      case "buildDepot":
        buildDepot(st, playerId, cmd.sector);
        break;
      case "buyTech":
        buyTech(st, playerId, cmd.tech);
        break;
      case "shield":
        activateSupplyShield(st, playerId);
        break;
      case "para":
        paratroopDrop(st, playerId, cmd.from, cmd.to, cmd.pct);
        break;
      case "proposePact":
        proposePact(st, playerId, cmd.to);
        break;
      case "acceptPact":
        acceptPact(st, playerId, cmd.from);
        break;
      case "declinePact":
        declinePact(st, playerId, cmd.from);
        break;
      case "breakPact":
        breakPact(st, playerId, cmd.other);
        break;
    }
  }

  // ----------------------------------------------------------------- tick
  private tick(): void {
    if (this.over) return;
    const st = this.state;
    const nextTick = st.tick + 1;

    // Attribute this tick's packet arrivals before the step (same method
    // as the local session: compare targets before/after).
    const arrivals = new Map<number, { troops: number; owner: number }>();
    const arriving = st.packets.filter((p) => p.arriveTick <= nextTick);
    for (const p of arriving) {
      const target = st.sectors[p.to];
      if (target && !arrivals.has(p.to)) {
        arrivals.set(p.to, { troops: target.troops, owner: target.owner });
      }
    }

    for (const bots of this.botManagers) bots.step(st);
    step(st);

    const events = this.diffEvents(arriving, arrivals);
    const forceFull = st.tick % FULL_SYNC_EVERY_TICKS === 0;
    this.broadcastSync(forceFull, events);
    this.checkEndings();
  }

  private diffEvents(
    arriving: GameState["packets"],
    arrivals: Map<number, { troops: number; owner: number }>,
  ): NetEvent[] {
    const st = this.state;
    const events: NetEvent[] = [];

    for (const packet of arriving) {
      const before = arrivals.get(packet.to);
      const target = st.sectors[packet.to];
      if (!before || !target) continue;
      if (target.owner === packet.owner && before.owner !== packet.owner) {
        events.push({ kind: "capture", sector: packet.to, byPlayer: packet.owner });
        this.capturesBy.set(packet.owner, (this.capturesBy.get(packet.owner) ?? 0) + 1);
      } else if (target.owner === packet.owner && before.owner === packet.owner) {
        events.push({
          kind: "reinforce",
          sector: packet.to,
          byPlayer: packet.owner,
          troops: packet.troops,
        });
      } else if (before.owner !== packet.owner) {
        const damage = Math.max(0, Math.round(before.troops - target.troops));
        if (damage > 0) {
          events.push({ kind: "combatHit", sector: packet.to, byPlayer: packet.owner, damage });
        }
      }
    }

    st.sectors.forEach((s, i) => {
      const wasHqOf = this.prevHqOf[i];
      if (wasHqOf !== null && wasHqOf !== undefined && s.hqOf === null && s.owner !== wasHqOf) {
        events.push({ kind: "hqFallen", player: wasHqOf, sector: s.id });
      }
      const wasSupplied = this.prevSupplied[i];
      if (wasSupplied !== undefined && s.owner !== 0) {
        if (wasSupplied && !s.supplied) {
          events.push({ kind: "supplyCut", sector: s.id, owner: s.owner });
        } else if (!wasSupplied && s.supplied) {
          events.push({ kind: "supplyRestored", sector: s.id, owner: s.owner });
        }
      }
    });

    st.players.forEach((p, i) => {
      if (this.prevAlive[i] && !p.alive) events.push({ kind: "eliminated", player: p.id });
    });

    // Diplomacy: fresh traitors expose this tick's pact-breaker.
    const freshTraitors = new Set<number>();
    st.players.forEach((p, i) => {
      const before = this.prevTraitorUntil[i] ?? -1;
      if (p.traitorUntilTick !== before && p.traitorUntilTick > st.tick) freshTraitors.add(p.id);
    });
    const pactKey = (a: number, b: number): string => (a < b ? `${a}-${b}` : `${b}-${a}`);
    for (const pact of st.pacts) {
      if (!this.prevPacts.has(pactKey(pact.a, pact.b))) {
        events.push({ kind: "pactFormed", a: pact.a, b: pact.b });
      }
    }
    for (const key of this.prevPacts) {
      if (st.pacts.some((p) => pactKey(p.a, p.b) === key)) continue;
      const [aStr, bStr] = key.split("-");
      const a = Number(aStr);
      const b = Number(bStr);
      const breaker = freshTraitors.has(a) ? a : freshTraitors.has(b) ? b : -1;
      if (breaker > 0) {
        events.push({ kind: "pactBroken", by: breaker, other: breaker === a ? b : a });
      } else {
        events.push({ kind: "pactExpired", a, b });
      }
    }
    // Brand-new offers only (recipients filter client-side against their
    // own proposals list before announcing anything).
    for (const offer of st.proposals) {
      if (!this.prevProposalKeys.has(`${offer.from}->${offer.to}`)) {
        events.push({ kind: "proposalReceived", from: offer.from });
      }
    }

    // Tech + shield activations.
    st.players.forEach((p, i) => {
      TECH_IDS.forEach((tech, j) => {
        if (p.techs[tech] && this.prevTechs[i]?.[j] === false) {
          events.push({ kind: "techBought", player: p.id, tech });
        }
      });
      const shieldUntil = p.shieldUntilTick;
      if (shieldUntil > st.tick && (this.prevShieldUntil[i] ?? -1) <= st.tick) {
        events.push({ kind: "shieldUp", player: p.id });
      }
    });
    // Paratroop drops announce themselves via brand-new air packets.
    for (const pkt of st.packets) {
      if (pkt.viaAir && pkt.departTick === st.tick) {
        events.push({ kind: "paraDrop", player: pkt.owner, from: pkt.from, to: pkt.to });
      }
    }

    this.snapshotBaselines();
    return events;
  }

  private snapshotBaselines(): void {
    const st = this.state;
    this.prevSupplied = st.sectors.map((s) => s.supplied);
    this.prevAlive = st.players.map((p) => p.alive);
    this.prevHqOf = st.sectors.map((s) => s.hqOf);
    this.prevPacts = new Set(st.pacts.map((p) => (p.a < p.b ? `${p.a}-${p.b}` : `${p.b}-${p.a}`)));
    this.prevProposalKeys = new Set(st.proposals.map((p) => `${p.from}->${p.to}`));
    this.prevTraitorUntil = st.players.map((p) => p.traitorUntilTick);
    this.prevTechs = st.players.map((p) => TECH_IDS.map((t) => p.techs[t]));
    this.prevShieldUntil = st.players.map((p) => p.shieldUntilTick);
  }

  // ----------------------------------------------------------------- sync
  private broadcastSync(full: boolean, events: NetEvent[]): void {
    const st = this.state;

    const sectorTuples: SectorTuple[] = [];
    st.sectors.forEach((s, i) => {
      const tuple = sectorTuple(s);
      const prev = this.prevSectors[i];
      if (
        full ||
        !prev ||
        prev[1] !== tuple[1] ||
        prev[2] !== tuple[2] ||
        prev[3] !== tuple[3] ||
        prev[4] !== tuple[4] ||
        prev[5] !== tuple[5]
      ) {
        sectorTuples.push(tuple);
      }
      this.prevSectors[i] = tuple;
    });

    const changedPlayers: GameState["players"] = [];
    st.players.forEach((p, i) => {
      const json = JSON.stringify({ ...p, gold: round2(p.gold) });
      if (full || this.prevPlayersJson[i] !== json) {
        changedPlayers.push({ ...p, gold: round2(p.gold) });
      }
      this.prevPlayersJson[i] = json;
    });

    const packetsJson = JSON.stringify(st.packets);
    const pactsJson = JSON.stringify(st.pacts);
    const proposalsJson = JSON.stringify(st.proposals);
    const statsJson = JSON.stringify(st.stats);

    const sync: import("../shared/protocol.js").StateSync = {
      tick: st.tick,
      full,
      sectors: sectorTuples,
      players: changedPlayers,
      finished: st.finished,
      winner: st.winner,
      endReason: st.endReason,
      events,
      ...(full || packetsJson !== this.prevPacketsJson ? { packets: st.packets } : {}),
      ...(full || pactsJson !== this.prevPactsJson ? { pacts: st.pacts } : {}),
      ...(full || proposalsJson !== this.prevProposalsJson ? { proposals: st.proposals } : {}),
      ...(full || statsJson !== this.prevStatsJson ? { stats: st.stats } : {}),
    };
    this.prevPacketsJson = packetsJson;
    this.prevPactsJson = pactsJson;
    this.prevProposalsJson = proposalsJson;
    this.prevStatsJson = statsJson;

    for (const seat of this.seats) {
      if (!this.conns.get(seat.playerId)?.attached) continue;
      this.hooks.sendTo(seat.playerId, { t: "state", sync });
    }
  }

  // --------------------------------------------------------------- ending
  private scoreLeader(): number {
    let bestId = 0;
    let bestScore = -1;
    for (const player of this.state.players) {
      if (!player.alive) continue;
      let score = 0;
      for (const s of this.state.sectors) {
        if (s.owner === player.id) score += 1000 + s.troops;
      }
      if (score > bestScore) {
        bestScore = score;
        bestId = player.id;
      }
    }
    return bestId;
  }

  private checkEndings(): void {
    const st = this.state;

    // A human who just died gets their personal result screen at once;
    // the match itself plays on for everyone else.
    for (const seat of this.seats) {
      const conn = this.conns.get(seat.playerId);
      const player = st.players[seat.playerId - 1];
      if (!conn || !player) continue;
      if (seat.human && conn.attached && !conn.endSent && !player.alive && !st.finished) {
        conn.endSent = true;
        this.hooks.sendTo(seat.playerId, {
          t: "match_end",
          winner: this.scoreLeader(),
          reason: "elimination",
        });
      }
    }

    if (st.finished) {
      this.endMatch(st.winner, st.endReason === "land" ? "landVictory" : "time");
      return;
    }
    const alive = st.players.filter((p) => p.alive);
    if (alive.length === 1 && st.tick > 0) {
      this.endMatch((alive[0] as (typeof alive)[number]).id, "soleSurvivor");
      return;
    }
    this.checkRoomDead();
  }

  /** Ends the room when no connected human remains to play or watch. */
  private checkRoomDead(): void {
    if (this.over) return;
    const anyHumanAttached = this.seats.some(
      (s) => s.human && this.conns.get(s.playerId)?.attached,
    );
    if (!anyHumanAttached && this.timer) this.endMatch(this.scoreLeader(), "time");
  }

  private endMatch(winner: number, reason: NetEndReason): void {
    if (this.over) return;
    this.over = true;
    this.dispose();
    // One last full snapshot so every client settles on the final state.
    this.broadcastSync(true, [{ kind: "matchEnd", winner, reason }]);
    for (const seat of this.seats) {
      const conn = this.conns.get(seat.playerId);
      if (!conn?.attached || conn.endSent) continue;
      conn.endSent = true;
      let stats: import("../shared/protocol.js").AccountStats | undefined;
      if (seat.email) {
        const view = this.hooksRecord(seat, winner);
        stats = view;
      }
      this.hooks.sendTo(seat.playerId, {
        t: "match_end",
        winner,
        reason,
        ...(stats ? { stats } : {}),
      });
    }
    // Registered players who already left, or who received their personal
    // elimination result earlier, still played this match — record them
    // too (hooksRecord dedupes, so nobody is ever counted twice).
    for (const seat of this.seats) {
      if (seat.email) this.hooksRecord(seat, winner);
    }
    this.hooks.onMatchOver(this);
  }

  private hooksRecord(
    seat: Seat,
    winner: number,
  ): import("../shared/protocol.js").AccountStats | undefined {
    if (!seat.email || this.statsRecorded.has(seat.playerId)) return undefined;
    this.statsRecorded.add(seat.playerId);
    return this.hooks.onRecordStats(
      seat.email,
      winner === seat.playerId,
      this.capturesBy.get(seat.playerId) ?? 0,
    );
  }
}

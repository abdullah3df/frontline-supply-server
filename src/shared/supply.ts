/**
 * Supply-line solver. Every SUPPLY_RECALC_TICKS the engine runs this BFS per
 * player from all of that player's supply sources (HQ + built Supply Depots),
 * traversing contiguous friendly sectors and sea lanes between friendly
 * ports. Owned sectors the BFS cannot reach are encircled: they stop
 * regenerating, defend at -40%, and bleed troops to attrition (the attrition
 * itself is applied by the engine each tick using these flags).
 */
import type { GameState } from "./types.js";

/**
 * Recomputes `supplied` on every sector, in place.
 * Neutral sectors (owner 0) are always considered supplied.
 */
export function computeSupply(state: GameState): void {
  const { sectors, players } = state;

  // Remember the previous flags so the engine can count fresh encirclements
  // (an owned sector flipping supplied -> cut off) in its match statistics.
  const wasSupplied = sectors.map((s) => s.supplied);

  for (const s of sectors) {
    if (s.owner === 0) s.supplied = true;
    else s.supplied = false;
  }

  for (const player of players) {
    if (!player.alive) continue;

    // Gather this player's supply sources: HQ sector + depot sectors.
    const sources: number[] = [];
    if (player.hqSector >= 0) {
      const hq = sectors[player.hqSector];
      if (hq && hq.owner === player.id) sources.push(hq.id);
    }
    for (const s of sectors) {
      if (s.owner === player.id && s.building === "DEPOT") sources.push(s.id);
    }
    if (sources.length === 0) continue;

    // BFS across friendly land adjacency + friendly port-to-port sea lanes.
    const visited = new Set<number>(sources);
    const queue: number[] = [...sources];
    while (queue.length > 0) {
      const curId = queue.shift() as number;
      const cur = sectors[curId];
      if (!cur) continue;
      cur.supplied = true;
      const geom = state.map.sectors[curId];
      if (!geom) continue;
      for (const nbId of geom.neighbors) {
        if (visited.has(nbId)) continue;
        const nb = sectors[nbId];
        if (!nb || nb.owner !== player.id) continue;
        if (state.map.sectors[nbId]?.terrain === "WATER") continue;
        visited.add(nbId);
        queue.push(nbId);
      }
      // Sea supply: only between ports the player owns at both ends.
      if (geom.terrain === "PORT") {
        for (const seaId of geom.seaNeighbors) {
          if (visited.has(seaId)) continue;
          const nb = sectors[seaId];
          if (!nb || nb.owner !== player.id) continue;
          visited.add(seaId);
          queue.push(seaId);
        }
      }
    }
  }

  // Count sectors that just became encircled by this recomputation.
  for (const s of sectors) {
    if (s.owner !== 0 && wasSupplied[s.id] === true && !s.supplied) {
      state.stats.encirclements += 1;
    }
  }
}

/** True when the sector currently defends at full strength re: supply. */
export function isSupplied(state: GameState, sectorId: number): boolean {
  return state.sectors[sectorId]?.supplied ?? false;
}

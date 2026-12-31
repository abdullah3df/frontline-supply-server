/**
 * Deterministic seeded Voronoi map generator.
 *
 * Same seed => byte-identical map (see `signature`). Points are relaxed with
 * Lloyd's algorithm for clean, readable cells; water is carved as a border
 * sea plus internal lakes, and any landmass that is not part of the largest
 * connected land component is flooded, guaranteeing a single playable
 * continent (no isolated islands) for the adjacency/connectivity tests and
 * for fair matches.
 */
import { Delaunay } from "d3-delaunay";
import { createRng, fnv1a, type Rng } from "./rng.js";
import type { GameMap, SectorGeom, Terrain } from "./types.js";

export const MAP_WIDTH = 1000;
export const MAP_HEIGHT = 1000;
export const MIN_SECTORS = 180;
export const MAX_SECTORS = 220;

const GARRISON: Readonly<Record<Terrain, number>> = {
  PLAINS: 10,
  MOUNTAIN: 20,
  POWER_HUB: 26,
  PORT: 14,
  WATER: 0,
};

interface RawCell {
  x: number;
  y: number;
  polygon: Array<readonly [number, number]>;
  neighbors: number[];
}

function buildCells(points: Array<[number, number]>): RawCell[] {
  const delaunay = Delaunay.from(points);
  const voronoi = delaunay.voronoi([0, 0, MAP_WIDTH, MAP_HEIGHT]);
  const cells: RawCell[] = [];
  for (let i = 0; i < points.length; i++) {
    const poly = voronoi.cellPolygon(i);
    const polygon: Array<readonly [number, number]> = poly
      ? poly.map((p) => [p[0] ?? 0, p[1] ?? 0] as const)
      : [[points[i]?.[0] ?? 0, points[i]?.[1] ?? 0] as const];
    const neighbors = [...voronoi.neighbors(i)].sort((a, b) => a - b);
    cells.push({ x: points[i]?.[0] ?? 0, y: points[i]?.[1] ?? 0, polygon, neighbors });
  }
  return cells;
}

function relax(points: Array<[number, number]>, iterations: number): Array<[number, number]> {
  let pts = points;
  for (let it = 0; it < iterations; it++) {
    const cells = buildCells(pts);
    pts = cells.map((cell) => {
      let sx = 0;
      let sy = 0;
      for (const [px, py] of cell.polygon) {
        sx += px;
        sy += py;
      }
      const n = Math.max(1, cell.polygon.length);
      return [sx / n, sy / n] as [number, number];
    });
  }
  return pts;
}

/** Farthest-point sampling: greedily pick well-spread sector ids. */
function farthestPointSample(candidates: SectorGeom[], count: number, rng: Rng): number[] {
  if (candidates.length === 0 || count <= 0) return [];
  const picked: SectorGeom[] = [rng.pick(candidates)];
  const distToPicked = new Map<number, number>();
  const recompute = (): void => {
    for (const c of candidates) {
      let best = Infinity;
      for (const p of picked) {
        const d = (c.x - p.x) ** 2 + (c.y - p.y) ** 2;
        if (d < best) best = d;
      }
      distToPicked.set(c.id, best);
    }
  };
  recompute();
  while (picked.length < count) {
    let bestId = -1;
    let bestDist = -1;
    for (const c of candidates) {
      if (picked.some((p) => p.id === c.id)) continue;
      const d = distToPicked.get(c.id) ?? 0;
      if (d > bestDist) {
        bestDist = d;
        bestId = c.id;
      }
    }
    if (bestId < 0) break;
    const next = candidates.find((c) => c.id === bestId);
    if (!next) break;
    picked.push(next);
    recompute();
  }
  return picked.map((p) => p.id);
}

function landComponent(cells: RawCell[], isLand: boolean[]): Set<number> {
  // BFS over land cells; returns the largest connected component.
  const seen = new Set<number>();
  let largest = new Set<number>();
  for (let i = 0; i < cells.length; i++) {
    if (!isLand[i] || seen.has(i)) continue;
    const comp = new Set<number>();
    const queue = [i];
    seen.add(i);
    while (queue.length > 0) {
      const cur = queue.pop() as number;
      comp.add(cur);
      for (const nb of cells[cur]?.neighbors ?? []) {
        if (isLand[nb] && !seen.has(nb)) {
          seen.add(nb);
          queue.push(nb);
        }
      }
    }
    if (comp.size > largest.size) largest = comp;
  }
  return largest;
}

export interface GenerateMapOptions {
  /** Defaults to 200, clamped to the spec range 180–220. */
  sectorCount?: number;
  /** Defaults to 20, clamped to the spec range 16–32. */
  playerCount?: number;
}

export function generateMap(seed: number, options: GenerateMapOptions = {}): GameMap {
  const sectorCount = Math.min(MAX_SECTORS, Math.max(MIN_SECTORS, options.sectorCount ?? 200));
  const playerCount = Math.min(32, Math.max(16, options.playerCount ?? 20));

  // Retry with gentler lakes if the continent ends up too small; the loop is
  // fully deterministic because every attempt derives its RNG from the seed.
  for (let attempt = 0; attempt < 8; attempt++) {
    const map = tryGenerate(seed, attempt, sectorCount, playerCount);
    if (map) return map;
  }
  throw new Error(`generateMap: could not build a valid map for seed ${seed}`);
}

function tryGenerate(
  seed: number,
  attempt: number,
  sectorCount: number,
  playerCount: number,
): GameMap | null {
  const rng = createRng(seed * 1000003 + attempt * 7919 + 17);

  let points: Array<[number, number]> = [];
  for (let i = 0; i < sectorCount; i++) {
    points.push([rng.range(8, MAP_WIDTH - 8), rng.range(8, MAP_HEIGHT - 8)]);
  }
  points = relax(points, 3);
  const cells = buildCells(points);

  // --- Water: border sea + internal lakes (shrinking with each attempt). ---
  const lakeScale = Math.max(0.35, 1 - attempt * 0.15);
  const lakeCount = 2 + rng.int(3); // 2..4 lakes
  const lakes: Array<{ x: number; y: number; r: number }> = [];
  for (let i = 0; i < lakeCount; i++) {
    lakes.push({
      x: rng.range(220, MAP_WIDTH - 220),
      y: rng.range(220, MAP_HEIGHT - 220),
      r: rng.range(70, 130) * lakeScale,
    });
  }
  const isLand: boolean[] = cells.map((cell) => {
    // Safety margin (visual review, defect 7): a cell whose Voronoi
    // polygon touches the world border is ALWAYS water. The continent is
    // therefore generated with a full ring of sea around it and no land
    // sector is ever sliced off by the map rectangle.
    for (const [vx, vy] of cell.polygon) {
      if (vx <= 0.5 || vy <= 0.5 || vx >= MAP_WIDTH - 0.5 || vy >= MAP_HEIGHT - 0.5) {
        return false;
      }
    }
    const edgeDist = Math.min(cell.x, cell.y, MAP_WIDTH - cell.x, MAP_HEIGHT - cell.y);
    if (edgeDist < 55 && rng.next() < 0.9) return false; // coastal sea ring
    for (const lake of lakes) {
      const d = Math.hypot(cell.x - lake.x, cell.y - lake.y);
      if (d < lake.r) return false;
    }
    return true;
  });

  // Flood everything except the largest land component: single continent.
  const continent = landComponent(cells, isLand);
  if (continent.size < playerCount * 4) return null; // too cramped; retry
  for (let i = 0; i < isLand.length; i++) {
    if (isLand[i] && !continent.has(i)) isLand[i] = false;
  }

  // --- Terrain assignment. ---
  const terrain: Terrain[] = cells.map((_, i) => (isLand[i] ? "PLAINS" : "WATER"));
  const landCells = cells.filter((_, i) => isLand[i]);

  const geomDraft: SectorGeom[] = cells.map((cell, i) => ({
    id: i,
    x: cell.x,
    y: cell.y,
    polygon: cell.polygon,
    neighbors: cell.neighbors,
    seaNeighbors: [],
    terrain: terrain[i] as Terrain,
    garrison: 0,
  }));

  // POWER_HUBs: well-spread industrial nodes.
  const hubCandidates = geomDraft.filter((g) => isLand[g.id]);
  const hubIds = farthestPointSample(hubCandidates, 10, rng);
  for (const id of hubIds) terrain[id] = "POWER_HUB";

  // PORTs: coastal land sectors, greedily spaced.
  const coastal = landCells
    .map((c) => cells.indexOf(c))
    .filter((id) => (cells[id]?.neighbors ?? []).some((nb) => !isLand[nb]));
  const portIds: number[] = [];
  for (const id of coastal) {
    if (terrain[id] === "POWER_HUB") continue;
    if (portIds.length >= 16) break;
    const cell = cells[id];
    if (!cell) continue;
    const spaced = portIds.every((pid) => {
      const p = cells[pid];
      return !p || Math.hypot(p.x - cell.x, p.y - cell.y) > 130;
    });
    if (spaced && rng.next() < 0.85) {
      terrain[id] = "PORT";
      portIds.push(id);
    }
  }

  // MOUNTAINs: chokepoints with high defense.
  for (let i = 0; i < cells.length; i++) {
    if (isLand[i] && terrain[i] === "PLAINS" && rng.next() < 0.13) {
      terrain[i] = "MOUNTAIN";
    }
  }

  // HQ spawns: farthest-point over plain/mountain land (never ports — their
  // sea lanes must survive — and never hubs, which are economy prizes).
  const spawnCandidates = geomDraft.filter(
    (g) => isLand[g.id] && terrain[g.id] !== "PORT" && terrain[g.id] !== "POWER_HUB",
  );
  const spawns = farthestPointSample(spawnCandidates, playerCount, rng);
  for (const id of spawns) terrain[id] = "PLAINS";

  // Sea lanes: every port links to its 3 nearest ports (bidirectional).
  const seaSets = new Map<number, Set<number>>();
  for (const pid of portIds) seaSets.set(pid, new Set<number>());
  for (const pid of portIds) {
    const a = cells[pid];
    if (!a) continue;
    const sorted = portIds
      .filter((q) => q !== pid)
      .map((q) => ({ q, d: Math.hypot((cells[q]?.x ?? 0) - a.x, (cells[q]?.y ?? 0) - a.y) }))
      .sort((m, n) => m.d - n.d)
      .slice(0, 3);
    for (const { q } of sorted) {
      seaSets.get(pid)?.add(q);
      seaSets.get(q)?.add(pid);
    }
  }

  const sectors: SectorGeom[] = cells.map((cell, i) => {
    const t = terrain[i] as Terrain;
    return {
      id: i,
      x: cell.x,
      y: cell.y,
      polygon: cell.polygon,
      neighbors: cell.neighbors,
      seaNeighbors: [...(seaSets.get(i) ?? [])].sort((a, b) => a - b),
      terrain: t,
      garrison: t === "WATER" ? 0 : GARRISON[t] + rng.int(5),
    };
  });

  const signature = fnv1a(
    JSON.stringify(
      sectors.map((s) => [
        s.terrain,
        Math.round(s.x * 100),
        Math.round(s.y * 100),
        s.neighbors.join(","),
        s.seaNeighbors.join(","),
        s.garrison,
      ]),
    ) + "|" + spawns.join(","),
  );

  return { seed, width: MAP_WIDTH, height: MAP_HEIGHT, sectors, spawns, signature };
}

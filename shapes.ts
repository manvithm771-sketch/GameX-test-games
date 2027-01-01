import type { CellCoord, PolyominoShape, WoodColorId, WoodColorSpec } from './types';

export const WOOD_COLORS: Record<WoodColorId, WoodColorSpec> = {
  gold: {
    id: 'gold',
    hex: 0xffffff,
    emissiveHex: 0x2c2010,
    clearcoat: 0.06,
    roughness: 0.78,
    metalness: 0.0,
  },
};

export const WOOD_COLOR_IDS: WoodColorId[] = ['gold'];

function makeShape(
  id: string,
  tier: 0 | 1 | 2,
  awkwardness: number,
  coords: Array<[number, number]>,
): PolyominoShape {
  const minR = Math.min(...coords.map(([r]) => r));
  const minC = Math.min(...coords.map(([, c]) => c));
  const cells: CellCoord[] = coords.map(([r, c]) => ({ r: r - minR, c: c - minC }));
  const rows = Math.max(...cells.map((p) => p.r)) + 1;
  const cols = Math.max(...cells.map((p) => p.c)) + 1;
  return { id, tier, awkwardness, cells, rows, cols };
}

export const ALL_SHAPES: PolyominoShape[] = [
  // --- TIER 0: Easy (1-4 small compact shapes) ---
  makeShape('dot_1', 0, 0.0, [[0, 0]]),
  makeShape('domino_h', 0, 0.12, [[0, 0], [0, 1]]),
  makeShape('domino_v', 0, 0.12, [[0, 0], [1, 0]]),
  makeShape('bar3_h', 0, 0.24, [[0, 0], [0, 1], [0, 2]]),
  makeShape('bar3_v', 0, 0.24, [[0, 0], [1, 0], [2, 0]]),
  makeShape('corner_tl', 0, 0.30, [[0, 0], [0, 1], [1, 0]]),
  makeShape('corner_tr', 0, 0.30, [[0, 0], [0, 1], [1, 1]]),
  makeShape('corner_bl', 0, 0.30, [[0, 0], [1, 0], [1, 1]]),
  makeShape('corner_br', 0, 0.30, [[0, 1], [1, 0], [1, 1]]),
  makeShape('sq_2x2', 0, 0.28, [[0, 0], [0, 1], [1, 0], [1, 1]]),

  // --- TIER 1: Medium (Tetrominoes & 2x3 blocks) ---
  makeShape('bar4_h', 1, 0.44, [[0, 0], [0, 1], [0, 2], [0, 3]]),
  makeShape('bar4_v', 1, 0.44, [[0, 0], [1, 0], [2, 0], [3, 0]]),
  makeShape('L_0', 1, 0.50, [[0, 0], [1, 0], [2, 0], [2, 1]]),
  makeShape('L_90', 1, 0.50, [[0, 0], [0, 1], [0, 2], [1, 0]]),
  makeShape('L_180', 1, 0.50, [[0, 0], [0, 1], [1, 1], [2, 1]]),
  makeShape('L_270', 1, 0.50, [[0, 2], [1, 0], [1, 1], [1, 2]]),
  makeShape('J_0', 1, 0.50, [[0, 1], [1, 1], [2, 0], [2, 1]]),
  makeShape('J_90', 1, 0.50, [[0, 0], [1, 0], [1, 1], [1, 2]]),
  makeShape('J_180', 1, 0.50, [[0, 0], [0, 1], [1, 0], [2, 0]]),
  makeShape('J_270', 1, 0.50, [[0, 0], [0, 1], [0, 2], [1, 2]]),
  makeShape('T_0', 1, 0.56, [[0, 0], [0, 1], [0, 2], [1, 1]]),
  makeShape('T_90', 1, 0.56, [[0, 1], [1, 0], [1, 1], [2, 1]]),
  makeShape('T_180', 1, 0.56, [[0, 1], [1, 0], [1, 1], [1, 2]]),
  makeShape('T_270', 1, 0.56, [[0, 0], [1, 0], [1, 1], [2, 0]]),
  makeShape('S_h', 1, 0.68, [[0, 1], [0, 2], [1, 0], [1, 1]]),
  makeShape('S_v', 1, 0.68, [[0, 0], [1, 0], [1, 1], [2, 1]]),
  makeShape('Z_h', 1, 0.68, [[0, 0], [0, 1], [1, 1], [1, 2]]),
  makeShape('Z_v', 1, 0.68, [[0, 1], [1, 0], [1, 1], [2, 0]]),
  makeShape('rect_2x3', 1, 0.72, [[0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [1, 2]]),
  makeShape('rect_3x2', 1, 0.72, [[0, 0], [0, 1], [1, 0], [1, 1], [2, 0], [2, 1]]),

  // --- TIER 2: Hard (Pentominoes, Big L, 3x3 Square, 5-bars) ---
  makeShape('bar5_h', 2, 0.78, [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4]]),
  makeShape('bar5_v', 2, 0.78, [[0, 0], [1, 0], [2, 0], [3, 0], [4, 0]]),
  makeShape('bigL_tl', 2, 0.85, [[0, 0], [0, 1], [0, 2], [1, 0], [2, 0]]),
  makeShape('bigL_tr', 2, 0.85, [[0, 0], [0, 1], [0, 2], [1, 2], [2, 2]]),
  makeShape('bigL_bl', 2, 0.85, [[0, 0], [1, 0], [2, 0], [2, 1], [2, 2]]),
  makeShape('bigL_br', 2, 0.85, [[0, 2], [1, 2], [2, 0], [2, 1], [2, 2]]),
  makeShape('plus_5', 2, 0.92, [[0, 1], [1, 0], [1, 1], [1, 2], [2, 1]]),
  makeShape('U_0', 2, 0.92, [[0, 0], [0, 2], [1, 0], [1, 1], [1, 2]]),
  makeShape('U_180', 2, 0.92, [[0, 0], [0, 1], [0, 2], [1, 0], [1, 2]]),
  makeShape('T_big', 2, 0.88, [[0, 0], [0, 1], [0, 2], [1, 1], [2, 1]]),
  makeShape('W_stair', 2, 0.95, [[0, 0], [1, 0], [1, 1], [2, 1], [2, 2]]),
  makeShape('sq_3x3', 2, 1.0, [
    [0, 0], [0, 1], [0, 2],
    [1, 0], [1, 1], [1, 2],
    [2, 0], [2, 1], [2, 2],
  ]),
];

export const TIER_0 = ALL_SHAPES.filter((s) => s.tier === 0);
export const TIER_1 = ALL_SHAPES.filter((s) => s.tier === 1);
export const TIER_2 = ALL_SHAPES.filter((s) => s.tier === 2);

/**
 * Progressive difficulty weights based on total blasts/clears so far.
 * After every blast, easy 1x1/2x1 shapes become rarer and complex shapes grow more common.
 */
export function pickWeightedShape(totalClears: number, rng: () => number = Math.random): PolyominoShape {
  const level = Math.min(totalClears, 14);
  // Start: 62% Tier 0, 34% Tier 1, 4% Tier 2
  // By clear 10+: 12% Tier 0, 40% Tier 1, 48% Tier 2
  const w0 = Math.max(0.10, 0.62 - level * 0.048);
  const w2 = Math.min(0.52, 0.04 + level * 0.042);
  const w1 = Math.max(0.25, 1.0 - w0 - w2);
  const total = w0 + w1 + w2;
  const roll = rng() * total;

  let pool: PolyominoShape[];
  if (roll < w0) {
    pool = TIER_0;
    // After 4+ clears, further down-weight the 1x1 dot so it's rare
    if (totalClears >= 4 && rng() < 0.7) {
      pool = TIER_0.filter((s) => s.cells.length >= 2);
    }
  } else if (roll < w0 + w1) {
    pool = TIER_1;
  } else {
    pool = TIER_2;
  }

  return pool[Math.floor(rng() * pool.length)];
}

export function pickRandomColor(rng: () => number = Math.random): WoodColorId {
  return WOOD_COLOR_IDS[Math.floor(rng() * WOOD_COLOR_IDS.length)];
}

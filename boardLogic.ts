import { pickRandomColor, pickWeightedShape } from './shapes';
import type {
  CellCoord,
  PlacedCell,
  PlacementResult,
  PolyominoShape,
  TrayPiece,
  WoodColorId,
} from './types';

export const GRID_SIZE = 8;

export type BoardGrid = Array<Array<PlacedCell | null>>;

export function createEmptyGrid(): BoardGrid {
  return Array.from({ length: GRID_SIZE }, () =>
    Array.from({ length: GRID_SIZE }, () => null),
  );
}

export function cloneGrid(grid: BoardGrid): BoardGrid {
  return grid.map((row) => row.slice());
}

export function canPlaceShape(
  grid: BoardGrid,
  shape: PolyominoShape,
  originRow: number,
  originCol: number,
): boolean {
  for (const cell of shape.cells) {
    const r = originRow + cell.r;
    const c = originCol + cell.c;
    if (r < 0 || r >= GRID_SIZE || c < 0 || c >= GRID_SIZE) {
      return false;
    }
    if (grid[r][c] !== null) {
      return false;
    }
  }
  return true;
}

export function canShapeFitAnywhere(grid: BoardGrid, shape: PolyominoShape): boolean {
  const maxR = GRID_SIZE - shape.rows;
  const maxC = GRID_SIZE - shape.cols;
  for (let r = 0; r <= maxR; r++) {
    for (let c = 0; c <= maxC; c++) {
      if (canPlaceShape(grid, shape, r, c)) {
        return true;
      }
    }
  }
  return false;
}

export function countValidPlacements(grid: BoardGrid, shape: PolyominoShape): number {
  let count = 0;
  const maxR = GRID_SIZE - shape.rows;
  const maxC = GRID_SIZE - shape.cols;
  for (let r = 0; r <= maxR; r++) {
    for (let c = 0; c <= maxC; c++) {
      if (canPlaceShape(grid, shape, r, c)) {
        count++;
      }
    }
  }
  return count;
}

export function findFirstValidPlacement(
  grid: BoardGrid,
  shape: PolyominoShape,
): CellCoord | null {
  const maxR = GRID_SIZE - shape.rows;
  const maxC = GRID_SIZE - shape.cols;
  for (let r = 0; r <= maxR; r++) {
    for (let c = 0; c <= maxC; c++) {
      if (canPlaceShape(grid, shape, r, c)) {
        return { r, c };
      }
    }
  }
  return null;
}

export function hasAnyValidMove(grid: BoardGrid, tray: TrayPiece[]): boolean {
  for (const piece of tray) {
    if (!piece.placed && canShapeFitAnywhere(grid, piece.shape)) {
      return true;
    }
  }
  return false;
}

export interface TrayFreezeEval {
  newlyFrozen: number[];
  newlyUnfrozen: number[];
  anyPlayable: boolean;
}

/**
 * Evaluates every remaining (unplaced) tray block against the current 8x8 board.
 * Blocks with no valid placement are frozen; previously frozen blocks that now fit
 * (e.g. after a line clear opens up space) are automatically unfrozen.
 */
export function updateTrayFrozenStates(grid: BoardGrid, tray: TrayPiece[]): TrayFreezeEval {
  const newlyFrozen: number[] = [];
  const newlyUnfrozen: number[] = [];
  let anyPlayable = false;

  for (const piece of tray) {
    if (piece.placed) {
      piece.frozen = false;
      continue;
    }
    const canFit = canShapeFitAnywhere(grid, piece.shape);
    const nextFrozen = !canFit;
    if (nextFrozen && !piece.frozen) {
      newlyFrozen.push(piece.slotIndex);
    } else if (!nextFrozen && piece.frozen) {
      newlyUnfrozen.push(piece.slotIndex);
    }
    piece.frozen = nextFrozen;
    if (!nextFrozen) {
      anyPlayable = true;
    }
  }

  return { newlyFrozen, newlyUnfrozen, anyPlayable };
}

export function countOccupiedCells(grid: BoardGrid): number {
  let count = 0;
  for (let r = 0; r < GRID_SIZE; r++) {
    for (let c = 0; c < GRID_SIZE; c++) {
      if (grid[r][c] !== null) count++;
    }
  }
  return count;
}

// Reusable scratch arrays for zero-allocation line completion preview & clearing
const _previewRows: number[] = [];
const _previewCols: number[] = [];
const _placedMask = new Uint8Array(GRID_SIZE * GRID_SIZE);
const _clearMask = new Uint8Array(GRID_SIZE * GRID_SIZE);

/**
 * Zero-allocation version of findBestValidPlacement that writes into `out` and returns true if valid.
 */
export function findBestValidPlacementInto(
  grid: BoardGrid,
  shape: PolyominoShape,
  floatR: number,
  floatC: number,
  out: CellCoord,
  maxRadius = 0.68,
): boolean {
  const baseR = Math.round(floatR);
  const baseC = Math.round(floatC);
  if (canPlaceShape(grid, shape, baseR, baseC)) {
    out.r = baseR;
    out.c = baseC;
    return true;
  }

  let bestR = -1;
  let bestC = -1;
  let bestDistSq = maxRadius * maxRadius;

  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (dr === 0 && dc === 0) continue;
      const r = baseR + dr;
      const c = baseC + dc;
      const distSq = (r - floatR) * (r - floatR) + (c - floatC) * (c - floatC);
      if (distSq < bestDistSq && canPlaceShape(grid, shape, r, c)) {
        bestDistSq = distSq;
        bestR = r;
        bestC = c;
      }
    }
  }

  if (bestR >= 0) {
    out.r = bestR;
    out.c = bestC;
    return true;
  }
  return false;
}

/**
 * Finds the nearest valid grid origin to floating-point (floatR, floatC) within a small
 * magnetic snap radius so nudging a block near edges or neighbors never flickers off.
 */
export function findBestValidPlacement(
  grid: BoardGrid,
  shape: PolyominoShape,
  floatR: number,
  floatC: number,
  maxRadius = 0.68,
): CellCoord | null {
  const out: CellCoord = { r: 0, c: 0 };
  return findBestValidPlacementInto(grid, shape, floatR, floatC, out, maxRadius) ? out : null;
}

/**
 * Preview which rows and columns would complete if `shape` were placed at (originRow, originCol).
 * Zero per-call heap allocations.
 */
export function previewCompletedLines(
  grid: BoardGrid,
  shape: PolyominoShape,
  originRow: number,
  originCol: number,
): { rows: number[]; cols: number[] } {
  _placedMask.fill(0);
  for (let i = 0; i < shape.cells.length; i++) {
    const cell = shape.cells[i];
    const r = originRow + cell.r;
    const c = originCol + cell.c;
    if (r >= 0 && r < GRID_SIZE && c >= 0 && c < GRID_SIZE) {
      _placedMask[r * GRID_SIZE + c] = 1;
    }
  }

  _previewRows.length = 0;
  _previewCols.length = 0;

  for (let r = 0; r < GRID_SIZE; r++) {
    let full = true;
    const rowOff = r * GRID_SIZE;
    for (let c = 0; c < GRID_SIZE; c++) {
      if (grid[r][c] === null && _placedMask[rowOff + c] === 0) {
        full = false;
        break;
      }
    }
    if (full) _previewRows.push(r);
  }

  for (let c = 0; c < GRID_SIZE; c++) {
    let full = true;
    for (let r = 0; r < GRID_SIZE; r++) {
      if (grid[r][c] === null && _placedMask[r * GRID_SIZE + c] === 0) {
        full = false;
        break;
      }
    }
    if (full) _previewCols.push(c);
  }

  return { rows: _previewRows, cols: _previewCols };
}

/**
 * Commits a piece onto the grid, detects any full rows or columns, clears them,
 * and returns exact points (1 block blasted = 1 point).
 */
export function commitPlacement(
  grid: BoardGrid,
  shape: PolyominoShape,
  colorId: WoodColorId,
  originRow: number,
  originCol: number,
): PlacementResult {
  const placedCells: CellCoord[] = [];
  for (let i = 0; i < shape.cells.length; i++) {
    const cell = shape.cells[i];
    const r = originRow + cell.r;
    const c = originCol + cell.c;
    grid[r][c] = { colorId };
    placedCells.push({ r, c });
  }

  const clearedRows: number[] = [];
  const clearedCols: number[] = [];

  for (let r = 0; r < GRID_SIZE; r++) {
    let full = true;
    const row = grid[r];
    for (let c = 0; c < GRID_SIZE; c++) {
      if (row[c] === null) {
        full = false;
        break;
      }
    }
    if (full) clearedRows.push(r);
  }

  for (let c = 0; c < GRID_SIZE; c++) {
    let full = true;
    for (let r = 0; r < GRID_SIZE; r++) {
      if (grid[r][c] === null) {
        full = false;
        break;
      }
    }
    if (full) clearedCols.push(c);
  }

  const clearedCells: Array<CellCoord & { colorId: WoodColorId }> = [];
  if (clearedRows.length > 0 || clearedCols.length > 0) {
    _clearMask.fill(0);
    for (let i = 0; i < clearedRows.length; i++) {
      const r = clearedRows[i];
      const rowOff = r * GRID_SIZE;
      const row = grid[r];
      for (let c = 0; c < GRID_SIZE; c++) {
        const idx = rowOff + c;
        if (_clearMask[idx] === 0) {
          const cell = row[c];
          if (cell) {
            _clearMask[idx] = 1;
            clearedCells.push({ r, c, colorId: cell.colorId });
          }
        }
      }
    }
    for (let i = 0; i < clearedCols.length; i++) {
      const c = clearedCols[i];
      for (let r = 0; r < GRID_SIZE; r++) {
        const idx = r * GRID_SIZE + c;
        if (_clearMask[idx] === 0) {
          const cell = grid[r][c];
          if (cell) {
            _clearMask[idx] = 1;
            clearedCells.push({ r, c, colorId: cell.colorId });
          }
        }
      }
    }

    for (let i = 0; i < clearedCells.length; i++) {
      const cell = clearedCells[i];
      grid[cell.r][cell.c] = null;
    }
  }

  // 1 block blasted = 1 point
  const pointsEarned = clearedCells.length;

  return {
    placedCells,
    clearedRows,
    clearedCols,
    clearedCells,
    pointsEarned,
  };
}

/**
 * Spawns 3 new blocks for the bottom tray with progressive difficulty.
 * Uses distinct colors across the 3 slots for crisp visual variety.
 */
export function spawnTrayPieces(
  grid: BoardGrid,
  totalClears: number,
  rng: () => number = Math.random,
): TrayPiece[] {
  const pieces: TrayPiece[] = [];

  for (let slot = 0; slot < 3; slot++) {
    let shape = pickWeightedShape(totalClears, rng);
    // Avoid identical shapes across all 3 slots
    let guard = 0;
    while (guard < 8 && pieces.some((p) => p.shape.id === shape.id)) {
      shape = pickWeightedShape(totalClears, rng);
      guard++;
    }

    const colorId = pickRandomColor(rng);

    pieces.push({
      slotIndex: slot,
      shape,
      colorId,
      placed: false,
      frozen: false,
    });
  }

  // If the board is relatively open (< 44 cells occupied) and none of the 3 fit,
  // try a few re-rolls on slot 1 so fresh trays feel fair without breaking real game-over.
  if (countOccupiedCells(grid) < 44 && !hasAnyValidMove(grid, pieces)) {
    for (let attempt = 0; attempt < 12; attempt++) {
      const candidate = pickWeightedShape(Math.max(0, totalClears - 2), rng);
      if (canShapeFitAnywhere(grid, candidate)) {
        pieces[1].shape = candidate;
        break;
      }
    }
  }

  return pieces;
}

import {
  GRID_SIZE,
  canPlaceShape,
  cloneGrid,
  commitPlacement,
  countOccupiedCells,
  previewCompletedLines,
  type BoardGrid,
} from './boardLogic';
import { ALL_SHAPES, pickRandomColor } from './shapes';
import type {
  AdaptivePhase,
  AdaptiveProfile,
  AdaptiveSnapshot,
  CellCoord,
  PolyominoShape,
  TrayPiece,
} from './types';

interface ShapeBoardEval {
  shape: PolyominoShape;
  validCount: number;
  maxLinesCleared: number;
  bestClearPos: CellCoord | null;
  bestClearScore: number;
  bestSetupPos: CellCoord | null;
  bestSetupScore: number;
}

const PROBE_SHAPE_IDS = new Set([
  'sq_2x2',
  'bar3_h',
  'bar3_v',
  'bar4_h',
  'bar4_v',
  'L_0',
  'T_0',
  'sq_3x3',
]);

const OPENING_EXCLUDED_IDS = new Set([
  'sq_3x3',
  'W_stair',
  'plus_5',
  'U_0',
  'U_180',
  'T_big',
  'bigL_tl',
  'bigL_tr',
  'bigL_bl',
  'bigL_br',
]);

const DOPAMINE_WAVE = [-0.04, 0.05, 0.09, -0.10] as const;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

// Reusable scratch buffers for zero-allocation row/col fill counts during board evaluation
const _rowCounts = new Int8Array(GRID_SIZE);
const _colCounts = new Int8Array(GRID_SIZE);

/**
 * Evaluates every shape in ALL_SHAPES against the current 8x8 board.
 * Runs in < 0.25ms and finds exact line-clearing fits as well as clean setup fits.
 */
function evaluateShapesOnGrid(grid: BoardGrid): ShapeBoardEval[] {
  // Precompute current row and column fill counts for fast setup scoring
  _rowCounts.fill(0);
  _colCounts.fill(0);
  for (let r = 0; r < GRID_SIZE; r++) {
    const row = grid[r];
    for (let c = 0; c < GRID_SIZE; c++) {
      if (row[c] !== null) {
        _rowCounts[r]++;
        _colCounts[c]++;
      }
    }
  }
  const rowCounts = _rowCounts;
  const colCounts = _colCounts;

  const evals: ShapeBoardEval[] = [];

  for (let sIdx = 0; sIdx < ALL_SHAPES.length; sIdx++) {
    const shape = ALL_SHAPES[sIdx];
    const maxR = GRID_SIZE - shape.rows;
    const maxC = GRID_SIZE - shape.cols;

    let validCount = 0;
    let maxLinesCleared = 0;
    let bestClearPos: CellCoord | null = null;
    let bestClearScore = -1e9;
    let bestSetupPos: CellCoord | null = null;
    let bestSetupScore = -1e9;

    for (let r = 0; r <= maxR; r++) {
      for (let c = 0; c <= maxC; c++) {
        if (!canPlaceShape(grid, shape, r, c)) continue;
        validCount++;

        const preview = previewCompletedLines(grid, shape, r, c);
        const lines = preview.rows.length + preview.cols.length;

        // Compute how well this placement aligns with existing filled rows/cols and borders
        let lineAffinity = 0;
        let adjacentNeighbors = 0;
        for (let i = 0; i < shape.cells.length; i++) {
          const cr = r + shape.cells[i].r;
          const cc = c + shape.cells[i].c;
          const rFill = rowCounts[cr];
          const cFill = colCounts[cc];
          if (rFill >= 4) lineAffinity += (rFill - 3) * 2.2;
          if (cFill >= 4) lineAffinity += (cFill - 3) * 2.2;
          // Count orthogonal neighbors (occupied or board edge) to prefer snug, non-fragmenting fits
          if (cr === 0 || grid[cr - 1][cc] !== null) adjacentNeighbors++;
          if (cr === GRID_SIZE - 1 || grid[cr + 1][cc] !== null) adjacentNeighbors++;
          if (cc === 0 || grid[cr][cc - 1] !== null) adjacentNeighbors++;
          if (cc === GRID_SIZE - 1 || grid[cr][cc + 1] !== null) adjacentNeighbors++;
        }

        const snugness = adjacentNeighbors / (shape.cells.length * 4);
        const setupScore = lineAffinity + snugness * 6 + shape.cells.length * 0.4;

        if (lines > 0) {
          const clearScore = lines * 40 + setupScore;
          if (lines > maxLinesCleared || (lines === maxLinesCleared && clearScore > bestClearScore)) {
            maxLinesCleared = lines;
            bestClearScore = clearScore;
            bestClearPos = { r, c };
          }
        }

        if (setupScore > bestSetupScore) {
          bestSetupScore = setupScore;
          bestSetupPos = { r, c };
        }
      }
    }

    evals.push({
      shape,
      validCount,
      maxLinesCleared,
      bestClearPos,
      bestClearScore,
      bestSetupPos,
      bestSetupScore,
    });
  }

  return evals;
}

/**
 * Picks one item from a weighted list using `rng`.
 */
function pickWeighted<T>(
  items: Array<{ item: T; weight: number }>,
  rng: () => number,
): T | null {
  let total = 0;
  for (let i = 0; i < items.length; i++) {
    if (items[i].weight > 0) total += items[i].weight;
  }
  if (total <= 0) return items.length > 0 ? items[0].item : null;

  let roll = rng() * total;
  for (let i = 0; i < items.length; i++) {
    const w = items[i].weight;
    if (w <= 0) continue;
    roll -= w;
    if (roll <= 0) return items[i].item;
  }
  return items[items.length - 1].item;
}

/**
 * Adaptive, dopamine-balanced difficulty and block-spawning director for Block Burst.
 *
 * Core pillars:
 * 1. Smooth medium-paced easy-to-harder progression from game start.
 * 2. Win-streak escalation: consecutive clears & high burst density ramp up shape complexity
 *    and reduce easy freebies.
 * 3. Loss & struggle relief: drought, crowded/near-loss boards, and consecutive quick losses
 *    trigger board-aware exact-fit adjustments that fit cleanly and set up satisfying clears.
 * 4. Human dopamine flow pacing: sawtooth tension-peak-payoff waves, variable-ratio comeback
 *    moments, and playable-tray fairness without removing real Game Over stakes.
 */
export class DifficultyDirector {
  // Per-run telemetry
  private traysSpawned = 0;
  private placements = 0;
  private totalClears = 0;
  private totalLinesCleared = 0;
  private winStreak = 0;
  private bestWinStreak = 0;
  private movesWithoutClear = 0;
  private traysWithoutClear = 0;
  private recentClears: number[] = []; // rolling window of last 6 placements (1 = clear, 0 = none)
  private reliefCooldown = 0;
  private dotCooldown = 0;

  // Cross-run adaptive memory
  private consecutiveLosses = 0;
  private recentAvgClears = 6;

  public hydrateProfile(profile: Partial<AdaptiveProfile> | null | undefined): void {
    if (!profile) return;
    if (typeof profile.consecutiveLosses === 'number' && Number.isFinite(profile.consecutiveLosses)) {
      this.consecutiveLosses = clamp(Math.floor(profile.consecutiveLosses), 0, 4);
    }
    if (typeof profile.recentAvgClears === 'number' && Number.isFinite(profile.recentAvgClears)) {
      this.recentAvgClears = clamp(profile.recentAvgClears, 0, 40);
    }
  }

  public exportProfile(): AdaptiveProfile {
    return {
      consecutiveLosses: this.consecutiveLosses,
      recentAvgClears: Number(this.recentAvgClears.toFixed(2)),
    };
  }

  public onNewGame(): void {
    this.traysSpawned = 0;
    this.placements = 0;
    this.totalClears = 0;
    this.totalLinesCleared = 0;
    this.winStreak = 0;
    this.bestWinStreak = 0;
    this.movesWithoutClear = 0;
    this.traysWithoutClear = 0;
    this.recentClears = [];
    this.reliefCooldown = 0;
    this.dotCooldown = 0;
  }

  /**
   * Call after each piece placement. Returns true if cross-run profile changed and should be saved.
   */
  public onPlacement(linesCleared: number): boolean {
    this.placements++;
    this.recentClears.push(linesCleared > 0 ? 1 : 0);
    if (this.recentClears.length > 6) {
      this.recentClears.shift();
    }

    let profileChanged = false;

    if (linesCleared > 0) {
      this.totalClears++;
      this.totalLinesCleared += linesCleared;
      this.winStreak++;
      if (this.winStreak > this.bestWinStreak) {
        this.bestWinStreak = this.winStreak;
      }
      this.movesWithoutClear = 0;
      this.traysWithoutClear = 0;

      // Once the player hits a strong groove, clear the cross-run loss cushion
      if (this.consecutiveLosses > 0 && (this.totalClears >= 8 || this.winStreak >= 3)) {
        this.consecutiveLosses = 0;
        profileChanged = true;
      }
    } else {
      this.winStreak = 0;
      this.movesWithoutClear++;
    }

    return profileChanged;
  }

  /**
   * Call when a run ends in Game Over to update cross-run loss relief state.
   */
  public onGameOver(): AdaptiveProfile {
    this.recentAvgClears = this.recentAvgClears * 0.65 + this.totalClears * 0.35;

    if (this.totalClears < 7) {
      this.consecutiveLosses = clamp(this.consecutiveLosses + 1, 0, 4);
    } else if (this.totalClears >= 10) {
      this.consecutiveLosses = 0;
    } else {
      this.consecutiveLosses = Math.max(0, this.consecutiveLosses - 1);
    }

    return this.exportProfile();
  }

  /**
   * Computes the live adaptive difficulty snapshot from current run state and optional grid.
   */
  public getSnapshot(grid?: BoardGrid): AdaptiveSnapshot {
    const occupied = grid ? countOccupiedCells(grid) : 0;
    const occupancyRatio = occupied / (GRID_SIZE * GRID_SIZE);

    // 1. Smooth Easy-to-Harder Baseline Progression (medium pace)
    // Reaches ~0.35 around tray 6 / 5 clears, ~0.62 around tray 12 / 10 clears, asymptotes ~0.86
    const linearProgress = this.traysSpawned * 0.032 + this.totalClears * 0.028;
    const baseDifficulty = clamp(0.05 + 0.82 * (1 - Math.exp(-linearProgress * 1.35)), 0.05, 0.87);

    // 2. Win-Streak Escalation Pressure
    let streakPressure = 0;
    if (this.winStreak === 1) {
      streakPressure += 0.03;
    } else if (this.winStreak === 2) {
      streakPressure += 0.12;
    } else if (this.winStreak === 3) {
      streakPressure += 0.22;
    } else if (this.winStreak >= 4) {
      streakPressure += 0.31 + Math.min(0.12, (this.winStreak - 4) * 0.04);
    }

    const recentClearCount = this.recentClears.reduce((acc, v) => acc + v, 0);
    if (recentClearCount >= 3) {
      streakPressure += (recentClearCount - 2) * 0.045;
    }
    // Dominating with an open board after opening -> raise challenge
    if (this.traysSpawned >= 3 && occupancyRatio < 0.30 && recentClearCount >= 2) {
      streakPressure += 0.07;
    }
    streakPressure = clamp(streakPressure, 0, 0.45);

    // 3. Loss / Struggle Relief Strength
    let reliefRaw = 0;

    // 3a. Drought relief (consecutive placements without any line clear)
    if (this.movesWithoutClear >= 4) {
      reliefRaw += clamp((this.movesWithoutClear - 3) * 0.12, 0, 0.52);
    }
    if (this.traysWithoutClear >= 2) {
      reliefRaw += 0.14;
    }

    // 3b. Crowded / Near-loss board relief
    if (occupancyRatio >= 0.48) {
      reliefRaw += clamp((occupancyRatio - 0.48) * 1.65, 0, 0.45);
    }
    if (occupancyRatio >= 0.66) {
      reliefRaw += clamp((occupancyRatio - 0.66) * 2.2, 0, 0.35);
    }

    // 3c. Low board mobility probe (only when grid is provided)
    if (grid && occupied >= 26) {
      let fittingProbes = 0;
      let totalProbes = 0;
      for (let i = 0; i < ALL_SHAPES.length; i++) {
        const s = ALL_SHAPES[i];
        if (!PROBE_SHAPE_IDS.has(s.id)) continue;
        totalProbes++;
        let fits = false;
        const maxR = GRID_SIZE - s.rows;
        const maxC = GRID_SIZE - s.cols;
        outer: for (let r = 0; r <= maxR; r++) {
          for (let c = 0; c <= maxC; c++) {
            if (canPlaceShape(grid, s, r, c)) {
              fits = true;
              break outer;
            }
          }
        }
        if (fits) fittingProbes++;
      }
      const mobility = totalProbes > 0 ? fittingProbes / totalProbes : 1;
      if (mobility <= 0.35) {
        reliefRaw += (0.35 - mobility) * 0.85;
      }
    }

    // 3d. Cross-run consecutive losses cushion (strongest in early-to-mid trays)
    if (this.consecutiveLosses > 0) {
      const earlyFactor = clamp(1.0 - this.traysSpawned * 0.08, 0.35, 1.0);
      reliefRaw += this.consecutiveLosses * 0.13 * earlyFactor;
    }

    // Suppress relief during active win streaks unless board is critically packed
    if (this.winStreak >= 2 && occupancyRatio < 0.72) {
      reliefRaw *= 0.25;
    }

    // Mildly dampen consecutive relief trays unless board is in immediate near-loss danger
    if (this.reliefCooldown > 0 && occupancyRatio < 0.68) {
      reliefRaw *= 0.65;
    }

    const reliefStrength = clamp(reliefRaw, 0, 1.0);

    // 4. Dopamine Sawtooth Flow Wave (Tension -> Peak -> Release)
    let flowWave = 0;
    if (this.traysSpawned >= 2) {
      const waveVal = DOPAMINE_WAVE[(this.traysSpawned - 2) % DOPAMINE_WAVE.length];
      // Don't add artificial tension spikes when player is already struggling
      flowWave = reliefStrength >= 0.45 && waveVal > 0 ? 0 : waveVal;
    }

    // 5. Final Effective Difficulty
    const effectiveDifficulty = clamp(
      baseDifficulty + streakPressure - reliefStrength * 0.58 + flowWave,
      0.02,
      1.0,
    );

    // Classify current adaptive phase
    let phase: AdaptivePhase = 'flow';
    if (this.traysSpawned < 2 && this.consecutiveLosses < 2) {
      phase = 'opening';
    } else if (occupancyRatio >= 0.64 && reliefStrength >= 0.52) {
      phase = 'clutch';
    } else if (reliefStrength >= 0.36) {
      phase = 'relief';
    } else if (streakPressure >= 0.14) {
      phase = 'escalation';
    }

    return {
      effectiveDifficulty: Number(effectiveDifficulty.toFixed(3)),
      difficultyLevel: Number((effectiveDifficulty * 14).toFixed(1)),
      phase,
      baseDifficulty: Number(baseDifficulty.toFixed(3)),
      streakPressure: Number(streakPressure.toFixed(3)),
      reliefStrength: Number(reliefStrength.toFixed(3)),
      flowWave: Number(flowWave.toFixed(3)),
      winStreak: this.winStreak,
      movesWithoutClear: this.movesWithoutClear,
      consecutiveLosses: this.consecutiveLosses,
      traysSpawned: this.traysSpawned,
    };
  }

  /**
   * Spawns a 3-piece tray using board-aware exact-fit analysis, win-streak escalation,
   * struggle/loss relief, and dopamine flow pacing.
   */
  public spawnTray(grid: BoardGrid, rng: () => number = Math.random): TrayPiece[] {
    const snap = this.getSnapshot(grid);
    const occupied = countOccupiedCells(grid);
    const waveIndex = this.traysSpawned >= 2 ? (this.traysSpawned - 2) % DOPAMINE_WAVE.length : -1;
    const isPayoffWave = waveIndex === 3 && snap.phase !== 'escalation';

    const chosenShapes: PolyominoShape[] = [];
    const usedIds = new Set<string>();
    let simGrid = cloneGrid(grid);

    const pickNextSlot = (slotIdx: number): PolyominoShape => {
      const evals = evaluateShapesOnGrid(simGrid);
      const fitting = evals.filter((e) => e.validCount > 0);

      // If nothing at all fits on simGrid, fall back to a general weighted shape
      if (fitting.length === 0) {
        const fallback = this.pickGeneralShape(evals, snap, usedIds, rng);
        return fallback;
      }

      let selectedEval: ShapeBoardEval | null = null;

      if (snap.phase === 'clutch' || snap.phase === 'relief') {
        selectedEval = this.pickReliefSlot(fitting, snap, slotIdx, usedIds, rng);
      } else if (snap.phase === 'escalation') {
        selectedEval = this.pickEscalationSlot(evals, fitting, snap, slotIdx, occupied, usedIds, rng);
      } else if (snap.phase === 'opening') {
        selectedEval = this.pickOpeningSlot(fitting, this.traysSpawned, slotIdx, usedIds, rng);
      } else {
        selectedEval = this.pickFlowSlot(fitting, snap, slotIdx, isPayoffWave, usedIds, rng);
      }

      const finalEval = selectedEval ?? fitting[Math.floor(rng() * fitting.length)];

      // Advance simulated board using this piece's best placement so subsequent slots
      // form a genuine playable multi-piece sequence!
      const simPos = finalEval.bestClearPos ?? finalEval.bestSetupPos;
      if (simPos && canPlaceShape(simGrid, finalEval.shape, simPos.r, simPos.c)) {
        commitPlacement(simGrid, finalEval.shape, 'gold', simPos.r, simPos.c);
      }

      return finalEval.shape;
    };

    for (let i = 0; i < 3; i++) {
      const shape = pickNextSlot(i);
      chosenShapes.push(shape);
      usedIds.add(shape.id);
    }

    // Anti-frustration Playability Check on the REAL initial grid:
    // Ensure at least 1 piece in the tray can be placed right now if ANY shape fits on the real grid,
    // except during high-streak late-game pressure on a critically jammed board (>= 52 cells).
    const anyFitsInitial = chosenShapes.some((s) => {
      const maxR = GRID_SIZE - s.rows;
      const maxC = GRID_SIZE - s.cols;
      for (let r = 0; r <= maxR; r++) {
        for (let c = 0; c <= maxC; c++) {
          if (canPlaceShape(grid, s, r, c)) return true;
        }
      }
      return false;
    });

    const allowEarnedDeadlock = snap.phase === 'escalation' && occupied >= 52;
    if (!anyFitsInitial && !allowEarnedDeadlock) {
      const realEvals = evaluateShapesOnGrid(grid).filter((e) => e.validCount > 0);
      if (realEvals.length > 0) {
        // Prefer an exact-fit piece that clears a line or fits snugly
        realEvals.sort((a, b) => {
          if (b.maxLinesCleared !== a.maxLinesCleared) return b.maxLinesCleared - a.maxLinesCleared;
          return b.bestSetupScore - a.bestSetupScore;
        });
        const rescuePool = realEvals.slice(0, Math.min(4, realEvals.length));
        const rescue = rescuePool[Math.floor(rng() * rescuePool.length)];
        chosenShapes[1] = rescue.shape;
      }
    }

    // Shuffle the 3 chosen shapes so the exact-fit / hero piece isn't always in slot 0
    for (let i = chosenShapes.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = chosenShapes[i];
      chosenShapes[i] = chosenShapes[j];
      chosenShapes[j] = tmp;
    }

    // Update tray-level director counters
    this.traysSpawned++;
    if (this.movesWithoutClear >= 3) {
      this.traysWithoutClear++;
    }
    if (snap.phase === 'clutch' || snap.phase === 'relief') {
      this.reliefCooldown = 1;
    } else if (this.reliefCooldown > 0) {
      this.reliefCooldown--;
    }

    if (chosenShapes.some((s) => s.id === 'dot_1')) {
      this.dotCooldown = 2;
    } else if (this.dotCooldown > 0) {
      this.dotCooldown--;
    }

    return chosenShapes.map((shape, slotIndex) => ({
      slotIndex,
      shape,
      colorId: pickRandomColor(rng),
      placed: false,
      frozen: false,
    }));
  }

  /**
   * Relief / Clutch Mode:
   * Analyses the 8x8 board to offer exact-fit pieces that complete near-full rows/cols
   * or cleanly unlock tight pockets for a satisfying comeback clear.
   */
  private pickReliefSlot(
    fitting: ShapeBoardEval[],
    snap: AdaptiveSnapshot,
    slotIdx: number,
    usedIds: Set<string>,
    rng: () => number,
  ): ShapeBoardEval {
    const candidates = fitting.filter((e) => !usedIds.has(e.shape.id));
    const pool = candidates.length > 0 ? candidates : fitting;

    // Slot 0 (and Slot 1 in clutch / strong relief): hunt for exact line-clearing fits!
    const wantExactClear = slotIdx === 0 || (slotIdx === 1 && snap.reliefStrength >= 0.58);
    if (wantExactClear) {
      const clearers = pool.filter((e) => e.maxLinesCleared > 0);
      if (clearers.length > 0) {
        const weighted = clearers.map((e) => {
          // Strongly reward multi-line comeback clears (huge dopamine hit!)
          let w = 10 + e.maxLinesCleared * 22 + Math.max(0, e.bestClearScore * 0.08);
          // Prefer natural 2–4 cell exact fits over spamming 1x1 dot unless relief is extreme
          if (e.shape.id === 'dot_1') {
            w *= snap.reliefStrength >= 0.78 ? 1.0 : this.dotCooldown > 0 ? 0.18 : 0.45;
          } else if (e.shape.cells.length >= 2 && e.shape.cells.length <= 4) {
            w *= 1.35;
          }
          return { item: e, weight: w };
        });
        const picked = pickWeighted(weighted, rng);
        if (picked) return picked;
      }

      // No single-piece clear exists right now -> pick the best exact gap-filler that advances near-full lines
      const sortedSetup = [...pool].sort((a, b) => b.bestSetupScore - a.bestSetupScore);
      const topSetup = sortedSetup.slice(0, Math.min(6, sortedSetup.length));
      const weighted = topSetup.map((e, idx) => {
        let w = (topSetup.length - idx) * 4 + Math.max(1, e.bestSetupScore * 0.25);
        if (e.shape.tier === 0) w *= 1.5;
        if (e.shape.tier === 2) w *= 0.25;
        if (e.shape.id === 'dot_1' && this.dotCooldown > 0 && snap.reliefStrength < 0.75) {
          w *= 0.25;
        }
        return { item: e, weight: w };
      });
      const picked = pickWeighted(weighted, rng);
      if (picked) return picked;
    }

    // Companion slot: friendly, clean shape matched to reduced difficulty so the tray feels natural
    return this.pickDifficultyMatched(pool, Math.max(0.05, snap.effectiveDifficulty * 0.75), rng, true);
  }

  /**
   * Win-Streak Escalation Mode:
   * Ramps up awkward, larger Tier 1 & Tier 2 shapes and reduces easy freebies
   * so maintaining a hot burst streak feels genuinely challenging and earned.
   */
  private pickEscalationSlot(
    allEvals: ShapeBoardEval[],
    fitting: ShapeBoardEval[],
    snap: AdaptiveSnapshot,
    slotIdx: number,
    occupied: number,
    usedIds: Set<string>,
    rng: () => number,
  ): ShapeBoardEval {
    // On slot 2 when board is fairly open, occasionally allow a challenging shape even if tight
    const basePool = (slotIdx === 2 && occupied < 36 ? allEvals : fitting).filter(
      (e) => !usedIds.has(e.shape.id),
    );
    const pool = basePool.length > 0 ? basePool : fitting;

    const targetAwkward = clamp(0.45 + snap.effectiveDifficulty * 0.48 + snap.streakPressure * 0.25, 0.45, 0.96);

    const weighted = pool.map((e) => {
      const dist = Math.abs(e.shape.awkwardness - targetAwkward);
      let w = Math.exp(-dist * dist * 5.5);

      // Strongly boost Tier 2 and awkward Tier 1 during hot streaks
      if (e.shape.tier === 2) w *= 1.55 + snap.streakPressure * 1.4;
      else if (e.shape.tier === 1) w *= 1.15;
      else w *= 0.28;

      // Suppress easy freebie 1x1 / 2x1 pieces on hot streaks
      if (e.shape.id === 'dot_1') w *= 0.04;
      else if (e.shape.cells.length === 2) w *= 0.18;

      // Reduce obvious wide-open instant-clear handouts during high win streaks
      if (snap.winStreak >= 3 && e.maxLinesCleared > 0 && e.validCount > 10) {
        w *= 0.42;
      }

      // Slightly prefer shapes with tighter placement counts (2..14 spots) for genuine spatial challenge
      if (e.validCount >= 1 && e.validCount <= 14) {
        w *= 1.25;
      }

      return { item: e, weight: Math.max(0.001, w) };
    });

    return pickWeighted(weighted, rng) ?? pool[0];
  }

  /**
   * Opening Mode (Trays 0–1):
   * Smooth, inviting start that avoids brutal Tier 2 shapes and gives the player
   * a quick, clean early clear on Tray 1 to spark immediate momentum.
   */
  private pickOpeningSlot(
    fitting: ShapeBoardEval[],
    trayIdx: number,
    slotIdx: number,
    usedIds: Set<string>,
    rng: () => number,
  ): ShapeBoardEval {
    let pool = fitting.filter((e) => !usedIds.has(e.shape.id) && !OPENING_EXCLUDED_IDS.has(e.shape.id));
    if (pool.length === 0) pool = fitting;

    // On Tray 1, slot 0: gently boost shapes that can complete a line or cleanly advance Tray 0's work
    if (trayIdx === 1 && slotIdx === 0) {
      const clearers = pool.filter((e) => e.maxLinesCleared > 0 && e.shape.id !== 'dot_1');
      if (clearers.length > 0 && rng() < 0.72) {
        return clearers[Math.floor(rng() * clearers.length)];
      }
    }

    // Smooth opening target difficulty: ~0.22 on tray 0, ~0.34 on tray 1
    const targetDiff = trayIdx === 0 ? 0.22 : 0.34;
    return this.pickDifficultyMatched(pool, targetDiff, rng, false);
  }

  /**
   * Flow Mode (Balanced Medium Progression + Dopamine Sawtooth Wave):
   * Matches effectiveDifficulty while delivering subtle payoff opportunities on wave phase 3.
   */
  private pickFlowSlot(
    fitting: ShapeBoardEval[],
    snap: AdaptiveSnapshot,
    slotIdx: number,
    isPayoffWave: boolean,
    usedIds: Set<string>,
    rng: () => number,
  ): ShapeBoardEval {
    const candidates = fitting.filter((e) => !usedIds.has(e.shape.id));
    const pool = candidates.length > 0 ? candidates : fitting;

    // Dopamine payoff window: on every 4th tray's slot 0, gently favor a rewarding clear/setup piece
    if (isPayoffWave && slotIdx === 0 && rng() < 0.62) {
      const clearers = pool.filter((e) => e.maxLinesCleared > 0 && e.shape.id !== 'dot_1');
      if (clearers.length > 0) {
        const weighted = clearers.map((e) => ({
          item: e,
          weight: 5 + e.maxLinesCleared * 8 + (1 - Math.abs(e.shape.awkwardness - snap.effectiveDifficulty)) * 6,
        }));
        const picked = pickWeighted(weighted, rng);
        if (picked) return picked;
      }
    }

    return this.pickDifficultyMatched(pool, snap.effectiveDifficulty, rng, false);
  }

  /**
   * Picks a shape whose intrinsic awkwardness/tier matches `targetDifficulty ∈ [0, 1]`.
   */
  private pickDifficultyMatched(
    pool: ShapeBoardEval[],
    targetDifficulty: number,
    rng: () => number,
    preferHelpful: boolean,
  ): ShapeBoardEval {
    const weighted = pool.map((e) => {
      const dist = Math.abs(e.shape.awkwardness - targetDifficulty);
      // Gaussian bell centered on targetDifficulty so difficulty ramps smoothly
      let w = Math.exp(-dist * dist * 4.8);

      // Keep 1x1 dot rare unless explicitly needed
      if (e.shape.id === 'dot_1') {
        if (this.dotCooldown > 0) w *= 0.12;
        else if (targetDifficulty > 0.35) w *= 0.22;
        else w *= 0.45;
      }

      if (preferHelpful) {
        if (e.maxLinesCleared > 0) w *= 1.45;
        if (e.bestSetupScore > 8) w *= 1.2;
      }

      return { item: e, weight: Math.max(0.002, w) };
    });

    return pickWeighted(weighted, rng) ?? pool[0];
  }

  private pickGeneralShape(
    evals: ShapeBoardEval[],
    snap: AdaptiveSnapshot,
    usedIds: Set<string>,
    rng: () => number,
  ): PolyominoShape {
    const pool = evals.filter((e) => !usedIds.has(e.shape.id));
    return this.pickDifficultyMatched(pool.length > 0 ? pool : evals, snap.effectiveDifficulty, rng, false).shape;
  }
}

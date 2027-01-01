export type GameScreen = 'title' | 'playing' | 'gameover';

export interface CellCoord {
  r: number;
  c: number;
}

export type WoodColorId = 'gold';

export interface WoodColorSpec {
  id: WoodColorId;
  hex: number;
  emissiveHex: number;
  clearcoat: number;
  roughness: number;
  metalness: number;
}

export type AdaptivePhase = 'opening' | 'flow' | 'escalation' | 'relief' | 'clutch';

export interface AdaptiveProfile {
  consecutiveLosses: number;
  recentAvgClears: number;
}

export interface AdaptiveSnapshot {
  effectiveDifficulty: number; // 0..1
  difficultyLevel: number; // 0..14
  phase: AdaptivePhase;
  baseDifficulty: number;
  streakPressure: number;
  reliefStrength: number; // 0..1
  flowWave: number;
  winStreak: number;
  movesWithoutClear: number;
  consecutiveLosses: number;
  traysSpawned: number;
}

export interface PolyominoShape {
  id: string;
  tier: 0 | 1 | 2;
  awkwardness: number; // 0 (easiest) .. 1 (hardest/most awkward)
  cells: CellCoord[]; // normalized with min r = 0, min c = 0
  rows: number;
  cols: number;
}

export interface TrayPiece {
  slotIndex: number; // 0, 1, 2
  shape: PolyominoShape;
  colorId: WoodColorId;
  placed: boolean;
  frozen: boolean;
}

export interface PlacedCell {
  colorId: WoodColorId;
}

export interface PlacementResult {
  placedCells: CellCoord[];
  clearedRows: number[];
  clearedCols: number[];
  clearedCells: Array<CellCoord & { colorId: WoodColorId }>;
  pointsEarned: number;
}

export type QualityTier = 'high' | 'medium' | 'low';

export interface PerformanceMetrics {
  qualityTier: QualityTier;
  dpr: number;
  avgFrameMs: number;
  renderCount: number;
  skippedIdleFrames: number;
  drawCalls: number;
  geometries: number;
  textures: number;
  paused: boolean;
}

export interface GameHandleState {
  screen: GameScreen;
  score: number;
  bestScore: number;
  combo: number;
  totalClears: number;
  difficultyLevel: number;
  effectiveDifficulty: number;
  adaptivePhase: AdaptivePhase;
  winStreak: number;
  movesWithoutClear: number;
  consecutiveLosses: number;
  reliefStrength: number;
  lives: number;
  player: { x: number; y: number; z: number };
  trayRemaining: number;
  frozenSlots: boolean[];
  occupiedCells: number;
  lastCallout: string;
  ready: boolean;
  paused: boolean;
  qualityTier: QualityTier;
}

export interface GameHandle {
  state: GameHandleState;
  sim(seconds: number): void;
  pause(): void;
  resume(): void;
  destroy(): void;
  getMetrics(): PerformanceMetrics;
  startGame(): void;
  restart(): void;
  placeFirstValid(): boolean;
  triggerDemoBlast(): boolean;
  setupScenario(occupied: Array<[number, number]>, trayShapeIds: string[]): boolean;
}

declare global {
  interface Window {
    game?: GameHandle;
  }
}

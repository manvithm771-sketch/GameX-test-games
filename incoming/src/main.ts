import * as THREE from 'three';
import { loadState, saveState } from '@pillowfort/web-kit/platform';
import { SoundController } from './audioManager';
import {
  GRID_SIZE,
  canPlaceShape,
  commitPlacement,
  countOccupiedCells,
  countValidPlacements,
  createEmptyGrid,
  findBestValidPlacementInto,
  findFirstValidPlacement,
  previewCompletedLines,
  updateTrayFrozenStates,
  type BoardGrid,
} from './boardLogic';
import { DifficultyDirector } from './difficultyDirector';
import { ALL_SHAPES } from './shapes';
import { WoodSceneManager } from './sceneManager';
import type {
  AdaptiveProfile,
  CellCoord,
  GameScreen,
  PerformanceMetrics,
  TrayPiece,
} from './types';

const BEST_SCORE_KEY = 'block_burst_best_score';
const ADAPTIVE_PROFILE_KEY = 'block_burst_adaptive_profile';
const FONT_READY_TIMEOUT_MS = 1500;
const QUALITY_STEPDOWN_THRESHOLD_MS = 28;
const QUALITY_SAMPLE_WINDOW = 20;

class BlockBurstGame {
  private canvas: HTMLCanvasElement;
  private sceneMgr: WoodSceneManager;
  private sound = new SoundController();
  private director = new DifficultyDirector();
  private timer = new THREE.Timer();
  private eventAbort = new AbortController();

  private grid: BoardGrid = createEmptyGrid();
  private tray: TrayPiece[] = [];
  private screen: GameScreen = 'title';
  private score = 0;
  private bestScore = 0;
  private combo = 0;
  private totalClears = 0;
  private geniusCooldown = 0;
  private paused = false;
  private ready = false;
  private destroyed = false;
  private isNewBestThisRun = false;

  // Active drag state (coalesced to once per animation frame for zero-stutter high-Hz input)
  private activeDragSlot: number | null = null;
  private activePointerId: number | null = null;
  private dragTouchLiftPx = 0;
  private hasValidOrigin = false;
  private lastValidOrigin: CellCoord = { r: 0, c: 0 };
  private dragGridFloat = { floatR: 0, floatC: 0 };
  private lastPreviewR = -999;
  private lastPreviewC = -999;
  private lastPreviewLines: { rows: number[]; cols: number[] } | null = null;
  private pendingPointerMove = false;
  private pendingPointerX = 0;
  private pendingPointerY = 0;

  // DOM elements
  private hudTop = document.getElementById('hud-top')!;
  private hudScore = document.getElementById('hud-score')!;
  private hudBest = document.getElementById('hud-best')!;
  private comboBadge = document.getElementById('combo-badge')!;
  private blastCallout = document.getElementById('blast-callout')!;
  private blastCalloutWord = document.getElementById('blast-callout-word')!;
  private blastCalloutPts = document.getElementById('blast-callout-pts')!;
  private titleOverlay = document.getElementById('title-overlay')!;
  private titleBestPill = document.getElementById('title-best-pill')!;
  private titleBestVal = document.getElementById('title-best-val')!;
  private btnStart = document.getElementById('btn-start') as HTMLButtonElement;
  private gameoverOverlay = document.getElementById('gameover-overlay')!;
  private goSub = document.querySelector('#gameover-overlay .gameover-sub')!;
  private goScore = document.getElementById('go-score')!;
  private goBest = document.getElementById('go-best')!;
  private newBestTag = document.getElementById('new-best-tag')!;
  private btnRestart = document.getElementById('btn-restart') as HTMLButtonElement;

  // Dirty-checked DOM state to avoid redundant textContent/classList writes
  private lastHudScore = -1;
  private lastHudBest = -1;
  private lastTitleBest = -1;
  private lastComboActive = false;
  private lastComboText = '';

  // Simulation-driven timers & tracked handles (no untracked setTimeouts or orphan rAFs)
  private calloutTimer = 0;
  private scoreBumpTimer = 0;
  private gameOverModalTimer = -1;
  private lastCallout = '';
  private rafId = 0;
  private calloutRafId = 0;
  private resizeRafId = 0;

  // Frame-time & adaptive quality telemetry
  private renderCount = 0;
  private skippedIdleFrames = 0;
  private idleTimeSinceRender = 0;
  private frameTimeSumMs = 0;
  private frameTimeSamples = 0;
  private avgFrameMs = 16.6;
  private boundCellToWorldInto: (r: number, c: number, out: THREE.Vector3) => THREE.Vector3;

  constructor() {
    this.canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
    this.sceneMgr = new WoodSceneManager(this.canvas);
    this.boundCellToWorldInto = (r, c, out) => this.sceneMgr.cellToWorldInto(r, c, out);
    this.bindEvents();
    this.registerWindowHandle();
  }

  async boot(): Promise<void> {
    if (this.destroyed) return;
    try {
      const fontGate = Promise.race([
        document.fonts?.ready ?? Promise.resolve(),
        new Promise<void>((resolve) => window.setTimeout(resolve, FONT_READY_TIMEOUT_MS)),
      ]).catch(() => undefined);

      // Load persistent best score, adaptive profile, and preload audio + 3D assets in parallel
      const [savedBest, savedProfile] = await Promise.all([
        loadState<number>(BEST_SCORE_KEY, 0).catch(() => 0),
        loadState<AdaptiveProfile | null>(ADAPTIVE_PROFILE_KEY, null).catch(() => null),
        this.sound.preload().catch(() => undefined),
        this.sceneMgr.initAssets(),
        fontGate,
      ]);

      if (this.destroyed) return;

      this.bestScore = Number.isFinite(savedBest) && savedBest > 0 ? Math.floor(savedBest) : 0;
      this.director.hydrateProfile(savedProfile);
      this.updateScoreHud(false);

      this.ready = true;
      this.btnStart.textContent = 'Play';
      this.btnStart.setAttribute('data-gate', 'ready');
      this.sceneMgr.markDirty();
      this.syncHandleState();

      // Start render loop (only if currently foregrounded)
      if (!document.hidden && !this.paused) {
        this.startLoop();
      } else {
        this.sceneMgr.render(true);
      }
    } catch (err) {
      console.error('BlockBurst boot error:', err);
      if (!this.destroyed) {
        this.btnStart.textContent = 'Retry';
        this.btnStart.setAttribute('data-gate', 'ready');
      }
    }
  }

  private scheduleResize(): void {
    if (this.destroyed || this.resizeRafId !== 0) return;
    this.resizeRafId = requestAnimationFrame(() => {
      this.resizeRafId = 0;
      if (this.destroyed) return;
      this.sceneMgr.resize();
      if (this.paused) {
        this.sceneMgr.render(true);
      }
    });
  }

  private cancelActiveDrag(): void {
    if (this.activeDragSlot === null) return;
    const slot = this.activeDragSlot;
    const pointerId = this.activePointerId;
    if (pointerId !== null) {
      try {
        if (this.canvas.hasPointerCapture(pointerId)) {
          this.canvas.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore
      }
    }
    this.activeDragSlot = null;
    this.activePointerId = null;
    this.hasValidOrigin = false;
    this.lastPreviewR = -999;
    this.lastPreviewC = -999;
    this.lastPreviewLines = null;
    this.pendingPointerMove = false;
    this.canvas.classList.remove('dragging');
    this.sceneMgr.returnTrayPiece(slot);
  }

  private startLoop(): void {
    if (this.destroyed || this.rafId !== 0 || this.paused) return;
    this.timer.reset();
    this.rafId = requestAnimationFrame(this.loop);
  }

  private stopLoop(): void {
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  public handleSuspend(): void {
    if (this.destroyed) return;
    this.cancelActiveDrag();
    this.paused = true;
    this.stopLoop();
    this.sound.suspend();
    this.syncHandleState();
  }

  public handleResume(): void {
    if (this.destroyed || document.hidden) return;
    this.paused = false;
    this.timer.reset();
    this.sceneMgr.resize();
    this.sceneMgr.markDirty();
    this.sound.resume();
    if (this.ready) {
      this.startLoop();
    }
    this.syncHandleState();
  }

  private bindEvents(): void {
    const sig = { signal: this.eventAbort.signal };
    const passiveSig = { passive: true, signal: this.eventAbort.signal };

    window.addEventListener('resize', () => this.scheduleResize(), passiveSig);
    window.addEventListener('orientationchange', () => this.scheduleResize(), passiveSig);
    window.visualViewport?.addEventListener('resize', () => this.scheduleResize(), passiveSig);

    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault(), sig);

    this.canvas.addEventListener(
      'webglcontextlost',
      (e) => {
        e.preventDefault();
        this.handleSuspend();
      },
      sig,
    );
    this.canvas.addEventListener(
      'webglcontextrestored',
      () => {
        this.handleResume();
      },
      sig,
    );

    // Full mobile WebView & browser lifecycle: visibilitychange, pagehide/pageshow, blur/focus
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden) {
          this.handleSuspend();
        } else {
          this.handleResume();
        }
      },
      sig,
    );
    window.addEventListener('pagehide', () => this.handleSuspend(), sig);
    window.addEventListener('pageshow', () => this.handleResume(), sig);
    window.addEventListener('blur', () => this.cancelActiveDrag(), sig);
    window.addEventListener('focus', () => {
      if (!document.hidden && !this.paused) {
        this.sceneMgr.refreshCanvasRect();
        this.sound.resume();
      }
    }, sig);

    // Pointer drag-and-drop on canvas (no camera rotation or orbit controls)
    this.canvas.addEventListener('pointerdown', (e) => this.onPointerDown(e), sig);
    window.addEventListener('pointermove', (e) => this.onPointerMove(e), passiveSig);
    window.addEventListener('pointerup', (e) => this.onPointerUp(e), sig);
    window.addEventListener('pointercancel', (e) => this.onPointerUp(e), sig);

    // UI Buttons
    this.btnStart.addEventListener(
      'click',
      () => {
        if (!this.ready) return;
        this.sound.unlockAndStartBgm();
        this.sound.playClick();
        this.startNewGame();
      },
      sig,
    );

    this.btnRestart.addEventListener(
      'click',
      () => {
        this.sound.unlockAndStartBgm();
        this.sound.playClick();
        this.startNewGame();
      },
      sig,
    );

    // Keyboard shortcut: Enter/Space to start or restart, M to mute
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'm' || e.key === 'M') {
          this.sound.toggleMute();
        } else if ((e.key === 'Enter' || e.key === ' ') && this.ready) {
          if (this.screen === 'title' || this.screen === 'gameover') {
            e.preventDefault();
            this.sound.unlockAndStartBgm();
            this.sound.playClick();
            this.startNewGame();
          }
        }
      },
      sig,
    );
  }

  public startNewGame(): void {
    if (this.destroyed) return;
    if (this.calloutRafId !== 0) {
      cancelAnimationFrame(this.calloutRafId);
      this.calloutRafId = 0;
    }

    this.screen = 'playing';
    this.score = 0;
    this.combo = 0;
    this.totalClears = 0;
    this.geniusCooldown = 0;
    this.calloutTimer = 0;
    this.scoreBumpTimer = 0;
    this.gameOverModalTimer = -1;
    this.lastCallout = '';
    this.isNewBestThisRun = false;
    this.activeDragSlot = null;
    this.activePointerId = null;
    this.hasValidOrigin = false;
    this.lastPreviewR = -999;
    this.lastPreviewC = -999;
    this.lastPreviewLines = null;
    this.pendingPointerMove = false;
    this.canvas.classList.remove('dragging');
    this.hudScore.classList.remove('bump');

    this.grid = createEmptyGrid();
    this.sceneMgr.vfx?.reset();
    this.sceneMgr.clearBoardVisuals();
    this.sceneMgr.hideGhost();

    this.director.onNewGame();
    this.tray = this.director.spawnTray(this.grid);
    updateTrayFrozenStates(this.grid, this.tray);
    this.sceneMgr.setTrayPieces(this.tray);

    this.titleOverlay.classList.add('hidden');
    this.gameoverOverlay.classList.add('hidden');
    this.hudTop.classList.add('visible');
    if (this.lastComboActive) {
      this.lastComboActive = false;
      this.comboBadge.classList.remove('active');
    }
    this.blastCallout.classList.remove('show', 'tier-1', 'tier-2', 'tier-3', 'tier-4', 'tier-5');

    this.updateScoreHud(false);
    this.sceneMgr.markDirty();
    this.syncHandleState();
  }

  private onPointerDown(e: PointerEvent): void {
    if (this.paused || this.screen !== 'playing' || this.activeDragSlot !== null) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    this.sound.unlockAndStartBgm();

    const slot = this.sceneMgr.pickTraySlot(e.clientX, e.clientY);
    if (slot === null) return;

    const piece = this.tray[slot];
    if (!piece || piece.placed) return;

    // Prevent dragging frozen tray blocks and give tactile locked feedback
    if (piece.frozen) {
      this.sceneMgr.nudgeFrozenTrayPiece(slot);
      this.sound.playInvalid();
      navigator.vibrate?.(10);
      return;
    }

    this.activeDragSlot = slot;
    this.activePointerId = e.pointerId;
    this.hasValidOrigin = false;
    this.lastPreviewR = -999;
    this.lastPreviewC = -999;
    this.lastPreviewLines = null;
    this.pendingPointerMove = false;
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if synthetic pointer event
    }
    // Lift block comfortably above finger on touch screens so placement is never obscured
    this.dragTouchLiftPx = e.pointerType === 'touch' ? 74 : 18;
    this.canvas.classList.add('dragging');
    this.sound.playPickup();

    this.updateDragFromPointer(e.clientX, e.clientY);
  }

  private onPointerMove(e: PointerEvent): void {
    if (this.activeDragSlot === null || e.pointerId !== this.activePointerId) return;
    // Coalesce high-frequency pointermove events to once per animation frame
    this.pendingPointerX = e.clientX;
    this.pendingPointerY = e.clientY;
    this.pendingPointerMove = true;
  }

  private updateDragFromPointer(clientX: number, clientY: number): void {
    if (this.activeDragSlot === null) return;
    const piece = this.tray[this.activeDragSlot];
    if (!piece || piece.placed || piece.frozen) return;

    const worldPos = this.sceneMgr.screenToBoardPlane(clientX, clientY, this.dragTouchLiftPx);
    if (!worldPos) return;

    this.sceneMgr.worldToGridFloatInto(worldPos.x, worldPos.z, piece.shape, this.dragGridFloat);
    const found = findBestValidPlacementInto(
      this.grid,
      piece.shape,
      this.dragGridFloat.floatR,
      this.dragGridFloat.floatC,
      this.lastValidOrigin,
    );

    if (found) {
      this.hasValidOrigin = true;
      const r = this.lastValidOrigin.r;
      const c = this.lastValidOrigin.c;
      if (r !== this.lastPreviewR || c !== this.lastPreviewC) {
        this.lastPreviewR = r;
        this.lastPreviewC = c;
        this.lastPreviewLines = previewCompletedLines(this.grid, piece.shape, r, c);
      }
      this.sceneMgr.updateDragVisual(
        this.activeDragSlot,
        worldPos,
        this.lastValidOrigin,
        this.lastPreviewLines,
      );
    } else {
      this.hasValidOrigin = false;
      this.lastPreviewR = -999;
      this.lastPreviewC = -999;
      this.lastPreviewLines = null;
      this.sceneMgr.updateDragVisual(this.activeDragSlot, worldPos, null, null);
    }
  }

  private onPointerUp(e: PointerEvent): void {
    if (this.activeDragSlot === null || e.pointerId !== this.activePointerId) return;

    // Flush final pointer coordinates before releasing so quick drops land accurately
    if (this.pendingPointerMove || e.clientX !== this.pendingPointerX || e.clientY !== this.pendingPointerY) {
      this.pendingPointerMove = false;
      this.updateDragFromPointer(e.clientX, e.clientY);
    }

    const slot = this.activeDragSlot;
    const hadValid = this.hasValidOrigin;
    const originR = this.lastValidOrigin.r;
    const originC = this.lastValidOrigin.c;

    try {
      if (this.canvas.hasPointerCapture(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }

    this.activeDragSlot = null;
    this.activePointerId = null;
    this.hasValidOrigin = false;
    this.lastPreviewR = -999;
    this.lastPreviewC = -999;
    this.lastPreviewLines = null;
    this.canvas.classList.remove('dragging');

    const piece = this.tray[slot];
    if (!piece || piece.placed || piece.frozen) return;

    if (hadValid && canPlaceShape(this.grid, piece.shape, originR, originC)) {
      this.executePlacement(slot, originR, originC);
    } else {
      this.sceneMgr.returnTrayPiece(slot);
      this.sound.playInvalid();
    }
  }

  private executePlacement(slotIndex: number, originRow: number, originCol: number): void {
    const piece = this.tray[slotIndex];
    if (!piece || piece.placed || piece.frozen) return;

    // Measure board tightness before placement to detect smart/clutch Genius plays
    const occupiedBefore = countOccupiedCells(this.grid);
    const validSpotsBefore = countValidPlacements(this.grid, piece.shape);

    piece.placed = true;
    piece.frozen = false;
    this.sceneMgr.hideTrayPiece(slotIndex);

    const result = commitPlacement(this.grid, piece.shape, piece.colorId, originRow, originCol);

    // Add newly placed cubes to 3D board with bounce animation (zero Vector3 allocations)
    for (let i = 0; i < result.placedCells.length; i++) {
      const cell = result.placedCells[i];
      this.sceneMgr.addBoardCube(cell.r, cell.c, piece.colorId, true);
    }

    this.sound.playPlace();
    this.sceneMgr.vfx.spawnPlacementDust(result.placedCells, this.boundCellToWorldInto);
    this.sceneMgr.triggerCameraShake(0.05);
    navigator.vibrate?.(12);

    const linesCleared = result.clearedRows.length + result.clearedCols.length;
    if (linesCleared > 0) {
      this.combo += 1;
      this.totalClears += 1;
      this.score += result.pointsEarned; // 1 block cleared = 1 point

      if (this.score > this.bestScore) {
        this.bestScore = this.score;
        this.isNewBestThisRun = true;
        void saveState(BEST_SCORE_KEY, this.bestScore).catch(() => undefined);
      }

      // Smart/clutch Genius check: only in tricky situations (board >65% full or 1-2 valid spots left), not every clear
      const isCrowdedBoard = occupiedBefore >= 42;
      const isTightFit = validSpotsBefore <= 2 && occupiedBefore >= 24;
      const isUltraClutch = validSpotsBefore === 1 && occupiedBefore >= 42;
      const isGenius =
        (isCrowdedBoard || isTightFit) && (this.geniusCooldown <= 0 || isUltraClutch);
      if (isGenius) {
        this.geniusCooldown = 2;
      } else if (this.geniusCooldown > 0) {
        this.geniusCooldown -= 1;
      }

      // Remove cleared cells from 3D board and drop each 1x1 block individually straight down
      this.sceneMgr.removeBoardCells(result.clearedCells);
      this.sceneMgr.vfx.spawnLineDrop(
        result.clearedCells,
        result.clearedRows,
        result.clearedCols,
        this.boundCellToWorldInto,
      );
      this.sound.playLineDrop(linesCleared, this.combo, result.clearedCells.length);
      this.sceneMgr.triggerCameraShake(0.08 + Math.min(linesCleared, 3) * 0.03);
      navigator.vibrate?.([16, 22, 18]);

      this.updateScoreHud(true);
      this.showBlastCallout(linesCleared, result.pointsEarned, this.combo, isGenius);
    } else {
      // Streak resets if a placement did not clear any line
      this.combo = 0;
      if (this.lastComboActive) {
        this.lastComboActive = false;
        this.comboBadge.classList.remove('active');
      }
    }

    // Update adaptive difficulty director with this placement's outcome
    if (this.director.onPlacement(linesCleared)) {
      void saveState(ADAPTIVE_PROFILE_KEY, this.director.exportProfile()).catch(() => undefined);
    }

    // Refill tray if all 3 blocks have been placed, then evaluate freeze/unfreeze on remaining blocks
    let anyPlayable: boolean;
    if (this.tray.every((p) => p.placed)) {
      this.tray = this.director.spawnTray(this.grid);
      const freezeEval = updateTrayFrozenStates(this.grid, this.tray);
      this.sceneMgr.setTrayPieces(this.tray);
      anyPlayable = freezeEval.anyPlayable;
    } else {
      const freezeEval = updateTrayFrozenStates(this.grid, this.tray);
      this.sceneMgr.syncTrayFrozenVisuals(this.tray, freezeEval.newlyUnfrozen);
      if (freezeEval.newlyUnfrozen.length > 0) {
        this.sound.playUnfreeze();
      }
      anyPlayable = freezeEval.anyPlayable;
    }

    // Check Game Over: board completely full OR all remaining tray blocks are frozen (no valid placement)
    const boardFull = countOccupiedCells(this.grid) >= GRID_SIZE * GRID_SIZE;
    if (boardFull || !anyPlayable) {
      this.triggerGameOver(boardFull);
    }

    this.syncHandleState();
  }

  private showBlastCallout(
    linesCleared: number,
    points: number,
    combo: number,
    isGenius: boolean,
  ): void {
    if (combo >= 2) {
      const nextText = `COMBO ×${combo}`;
      if (nextText !== this.lastComboText) {
        this.lastComboText = nextText;
        this.comboBadge.textContent = nextText;
      }
      if (!this.lastComboActive) {
        this.lastComboActive = true;
        this.comboBadge.classList.add('active');
      }
    } else if (this.lastComboActive) {
      this.lastComboActive = false;
      this.comboBadge.classList.remove('active');
    }

    // Praise rules:
    // - "Genius!" only on smart/clutch placements in tricky situations
    // - "Crazy!" on 4+ lines at once OR 4th+ consecutive back-to-back clear
    // - "Great!" on 3 lines at once OR 3rd consecutive back-to-back clear
    // - "Good!" on 2 lines at once OR 2nd consecutive back-to-back clear
    // - "Well!" on 1 line cleared (no streak)
    let word: string;
    let praiseRank: number;
    if (isGenius) {
      word = 'Genius';
      praiseRank = 5;
    } else {
      praiseRank = Math.min(4, Math.max(1, Math.max(linesCleared, combo)));
      const praiseWords = ['Well', 'Good', 'Great', 'Crazy'];
      word = praiseWords[praiseRank - 1];
    }
    this.lastCallout = word;

    this.blastCalloutWord.textContent = `${word}!`;
    this.blastCalloutPts.textContent = `+${points}`;
    this.blastCallout.classList.remove('show', 'tier-1', 'tier-2', 'tier-3', 'tier-4', 'tier-5');
    if (this.calloutRafId !== 0) {
      cancelAnimationFrame(this.calloutRafId);
    }
    // Re-add on next animation frame to avoid a synchronous layout reflow on the clear frame
    this.calloutRafId = requestAnimationFrame(() => {
      this.calloutRafId = 0;
      if (!this.destroyed && this.calloutTimer > 0) {
        this.blastCallout.classList.add('show', `tier-${praiseRank}`);
      }
    });
    this.calloutTimer = 1.45;

    this.sound.playPraiseVoice(word);
  }

  private updateScoreHud(bump: boolean): void {
    if (this.score !== this.lastHudScore) {
      this.lastHudScore = this.score;
      this.hudScore.textContent = String(this.score);
    }
    if (this.bestScore !== this.lastHudBest) {
      this.lastHudBest = this.bestScore;
      this.hudBest.textContent = String(this.bestScore);
    }

    if (this.bestScore !== this.lastTitleBest) {
      this.lastTitleBest = this.bestScore;
      if (this.bestScore > 0) {
        this.titleBestVal.textContent = String(this.bestScore);
        this.titleBestPill.classList.remove('hidden');
      } else {
        this.titleBestPill.classList.add('hidden');
      }
    }

    if (bump) {
      this.hudScore.classList.add('bump');
      this.scoreBumpTimer = 0.2;
    }
  }

  private triggerGameOver(boardFull = false): void {
    this.screen = 'gameover';
    this.sound.playGameOver();

    const updatedProfile = this.director.onGameOver();
    void saveState(ADAPTIVE_PROFILE_KEY, updatedProfile).catch(() => undefined);

    if (this.score > this.bestScore) {
      this.bestScore = this.score;
      this.isNewBestThisRun = true;
      void saveState(BEST_SCORE_KEY, this.bestScore).catch(() => undefined);
    }

    this.goSub.textContent = boardFull
      ? 'The board is completely full.'
      : 'None of the remaining blocks can fit on the board.';
    this.goScore.textContent = String(this.score);
    this.goBest.textContent = String(this.bestScore);
    this.newBestTag.classList.toggle('hidden', !this.isNewBestThisRun || this.score === 0);

    // Slight simulation-driven delay so the final block settles cleanly before modal appears
    this.gameOverModalTimer = 0.42;
  }

  private stepSimulation(dt: number): void {
    if (this.pendingPointerMove) {
      this.pendingPointerMove = false;
      this.updateDragFromPointer(this.pendingPointerX, this.pendingPointerY);
    }

    if (this.scoreBumpTimer > 0) {
      this.scoreBumpTimer -= dt;
      if (this.scoreBumpTimer <= 0) {
        this.scoreBumpTimer = 0;
        this.hudScore.classList.remove('bump');
      }
    }

    if (this.calloutTimer > 0) {
      this.calloutTimer -= dt;
      if (this.calloutTimer <= 0) {
        this.calloutTimer = 0;
        this.blastCallout.classList.remove('show');
      }
    }

    if (this.gameOverModalTimer >= 0) {
      this.gameOverModalTimer -= dt;
      if (this.gameOverModalTimer <= 0) {
        this.gameOverModalTimer = -1;
        if (this.screen === 'gameover') {
          this.gameoverOverlay.classList.remove('hidden');
        }
      }
    }

    this.sceneMgr.update(dt);
  }

  private loop = (now: number): void => {
    this.rafId = 0;
    if (this.destroyed || this.paused) return;
    this.rafId = requestAnimationFrame(this.loop);

    this.timer.update(now);
    const rawDeltaMs = this.timer.getDelta() * 1000;
    const dt = Math.min(rawDeltaMs / 1000, 0.05);

    this.stepSimulation(dt);

    const t0 = performance.now();
    this.idleTimeSinceRender += dt;
    const forceHeartbeat = this.idleTimeSinceRender >= 0.25;
    const didRender = this.sceneMgr.render(forceHeartbeat);
    if (didRender) {
      this.idleTimeSinceRender = 0;
      this.renderCount++;
      const renderMs = performance.now() - t0;
      // Only sample active animation frames (not 4Hz idle heartbeats) for adaptive quality step-down
      if (!forceHeartbeat) {
        const activeFrameMs = Math.min(100, Math.max(renderMs, rawDeltaMs));
        this.frameTimeSumMs += activeFrameMs;
        this.frameTimeSamples++;
        if (this.frameTimeSamples >= QUALITY_SAMPLE_WINDOW) {
          this.avgFrameMs = this.frameTimeSumMs / this.frameTimeSamples;
          this.frameTimeSumMs = 0;
          this.frameTimeSamples = 0;
          if (this.avgFrameMs > QUALITY_STEPDOWN_THRESHOLD_MS) {
            if (this.sceneMgr.stepDownQuality()) {
              this.syncHandleState();
            }
          }
        }
      }
    } else {
      this.skippedIdleFrames++;
    }
  };

  public getMetrics(): PerformanceMetrics {
    const info = this.sceneMgr.renderer.info;
    return {
      qualityTier: this.sceneMgr.getQualityTier(),
      dpr: this.sceneMgr.getAppliedDpr(),
      avgFrameMs: Number(this.avgFrameMs.toFixed(2)),
      renderCount: this.renderCount,
      skippedIdleFrames: this.skippedIdleFrames,
      drawCalls: info.render.calls,
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      paused: this.paused,
    };
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.paused = true;

    this.stopLoop();
    if (this.calloutRafId !== 0) {
      cancelAnimationFrame(this.calloutRafId);
      this.calloutRafId = 0;
    }
    if (this.resizeRafId !== 0) {
      cancelAnimationFrame(this.resizeRafId);
      this.resizeRafId = 0;
    }

    this.eventAbort.abort();
    this.sound.dispose();
    this.sceneMgr.dispose();

    if (window.game) {
      delete window.game;
    }
  }

  private syncHandleState(): void {
    if (!window.game) return;
    const st = window.game.state;
    const snap = this.director.getSnapshot(this.grid);
    st.screen = this.screen;
    st.score = this.score;
    st.bestScore = this.bestScore;
    st.combo = this.combo;
    st.totalClears = this.totalClears;
    st.difficultyLevel = snap.difficultyLevel;
    st.effectiveDifficulty = snap.effectiveDifficulty;
    st.adaptivePhase = snap.phase;
    st.winStreak = snap.winStreak;
    st.movesWithoutClear = snap.movesWithoutClear;
    st.consecutiveLosses = snap.consecutiveLosses;
    st.reliefStrength = snap.reliefStrength;
    st.lives = this.screen === 'gameover' ? 0 : 1;
    let remaining = 0;
    const frozenSlots = st.frozenSlots;
    frozenSlots.length = this.tray.length;
    for (let i = 0; i < this.tray.length; i++) {
      if (!this.tray[i].placed) remaining++;
      frozenSlots[i] = !this.tray[i].placed && this.tray[i].frozen;
    }
    st.trayRemaining = remaining;
    st.occupiedCells = countOccupiedCells(this.grid);
    st.lastCallout = this.lastCallout;
    st.ready = this.ready;
    st.paused = this.paused;
    st.qualityTier = this.sceneMgr.getQualityTier();
  }

  private registerWindowHandle(): void {
    window.game = {
      state: {
        screen: this.screen,
        score: 0,
        bestScore: 0,
        combo: 0,
        totalClears: 0,
        difficultyLevel: 0,
        effectiveDifficulty: 0.05,
        adaptivePhase: 'opening',
        winStreak: 0,
        movesWithoutClear: 0,
        consecutiveLosses: 0,
        reliefStrength: 0,
        lives: 1,
        player: { x: 0, y: 0, z: 0 },
        trayRemaining: 0,
        frozenSlots: [false, false, false],
        occupiedCells: 0,
        lastCallout: '',
        ready: false,
        paused: false,
        qualityTier: this.sceneMgr.getQualityTier(),
      },
      sim: (seconds: number) => {
        if (this.destroyed) return;
        const steps = Math.max(1, Math.round(seconds * 60));
        const dt = seconds / steps;
        for (let i = 0; i < steps; i++) {
          this.stepSimulation(Math.min(dt, 0.05));
        }
        this.syncHandleState();
        this.sceneMgr.render(true);
      },
      pause: () => {
        this.handleSuspend();
      },
      resume: () => {
        this.handleResume();
      },
      destroy: () => {
        this.destroy();
      },
      getMetrics: () => this.getMetrics(),
      startGame: () => {
        if (this.ready && !this.destroyed) this.startNewGame();
      },
      restart: () => {
        if (this.ready && !this.destroyed) this.startNewGame();
      },
      placeFirstValid: () => {
        if (this.destroyed || this.screen !== 'playing') return false;
        for (const piece of this.tray) {
          if (piece.placed || piece.frozen) continue;
          const pos = findFirstValidPlacement(this.grid, piece.shape);
          if (pos) {
            this.executePlacement(piece.slotIndex, pos.r, pos.c);
            return true;
          }
        }
        return false;
      },
      triggerDemoBlast: () => {
        if (this.destroyed || this.screen !== 'playing') return false;
        // Fill row 3 columns 0..6 then drop a 1x1 gold block into (3, 7) to trigger an immediate live clear
        for (let c = 0; c < 7; c++) {
          if (!this.grid[3][c]) {
            this.grid[3][c] = { colorId: 'gold' };
            this.sceneMgr.addBoardCube(3, c, 'gold', false);
          }
        }
        const dotShape = ALL_SHAPES[0]; // 1x1 dot
        this.tray[0] = { slotIndex: 0, shape: dotShape, colorId: 'gold', placed: false, frozen: false };
        this.executePlacement(0, 3, 7);
        return true;
      },
      setupScenario: (occupied: Array<[number, number]>, trayShapeIds: string[]) => {
        if (this.destroyed || this.screen !== 'playing') return false;
        this.grid = createEmptyGrid();
        for (const [r, c] of occupied) {
          if (r >= 0 && r < GRID_SIZE && c >= 0 && c < GRID_SIZE) {
            this.grid[r][c] = { colorId: 'gold' };
          }
        }
        this.sceneMgr.syncBoardFromGrid(this.grid);

        const pieces: TrayPiece[] = [];
        for (let slot = 0; slot < 3; slot++) {
          const id = trayShapeIds[slot];
          const found = ALL_SHAPES.find((s) => s.id === id) ?? ALL_SHAPES[0];
          pieces.push({
            slotIndex: slot,
            shape: found,
            colorId: 'gold',
            placed: false,
            frozen: false,
          });
        }
        this.tray = pieces;
        const freezeEval = updateTrayFrozenStates(this.grid, this.tray);
        this.sceneMgr.setTrayPieces(this.tray);
        const boardFull = countOccupiedCells(this.grid) >= GRID_SIZE * GRID_SIZE;
        if (boardFull || !freezeEval.anyPlayable) {
          this.triggerGameOver(boardFull);
        }
        this.syncHandleState();
        this.sceneMgr.render(true);
        return true;
      },
    };
  }
}

// Guard against duplicate initialization if hosted WebView reloads or re-executes entry script
if (window.game && typeof window.game.destroy === 'function') {
  window.game.destroy();
}

const game = new BlockBurstGame();
void game.boot();

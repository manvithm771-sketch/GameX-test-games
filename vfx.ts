import * as THREE from 'three';
import type { CellCoord, WoodColorId } from './types';

interface FallingBlockParticle {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  rot: THREE.Euler;
  angVel: THREE.Vector3;
  gravityZ: number;
  scale: number;
  age: number;
  life: number;
  delay: number;
}

interface DustParticle {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  baseScale: number;
  age: number;
  life: number;
}

interface FlashStrip {
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  age: number;
  life: number;
  active: boolean;
}

const MAX_FALLING_BLOCKS = 64;
const MAX_DUST = 80;
const MAX_FLASH_STRIPS = 8;

export class BlastVfxSystem {
  public readonly group = new THREE.Group();

  private fallingBlockMesh: THREE.InstancedMesh;
  private fallingBlocks: FallingBlockParticle[] = [];
  private fallingBlockCursor = 0;

  private dustMesh: THREE.InstancedMesh;
  private dustTex: THREE.CanvasTexture;
  private dustGeo: THREE.PlaneGeometry;
  private dustMat: THREE.MeshBasicMaterial;
  private stripGeo: THREE.PlaneGeometry;
  private dust: DustParticle[] = [];
  private dustCursor = 0;

  private flashStrips: FlashStrip[] = [];

  private activeFallingCount = 0;
  private activeDustCount = 0;
  private activeStripCount = 0;

  private dummy = new THREE.Object3D();
  private zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  private tmpColor = new THREE.Color();
  private tmpVec3 = new THREE.Vector3();
  private dustPerCell = 2;

  constructor(
    cubeGeometry: THREE.BufferGeometry,
    goldBlockMaterial: THREE.Material,
  ) {
    this.group.name = 'LineDropVfxGroup';
    const zeroMatrix = this.zeroMatrix;

    // 1. Pooled solid wooden 1x1 blocks that separate and drop individually straight down on line clear
    this.fallingBlockMesh = new THREE.InstancedMesh(
      cubeGeometry,
      goldBlockMaterial,
      MAX_FALLING_BLOCKS,
    );
    this.fallingBlockMesh.castShadow = false;
    this.fallingBlockMesh.receiveShadow = false;
    this.fallingBlockMesh.frustumCulled = false;

    for (let i = 0; i < MAX_FALLING_BLOCKS; i++) {
      this.fallingBlockMesh.setMatrixAt(i, zeroMatrix);
      this.fallingBlocks.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        rot: new THREE.Euler(),
        angVel: new THREE.Vector3(),
        gravityZ: 38.0,
        scale: 0.92,
        age: 0,
        life: 1.4,
        delay: 0,
      });
    }
    this.fallingBlockMesh.instanceMatrix.needsUpdate = true;
    this.group.add(this.fallingBlockMesh);

    // 2. Pooled subtle landing dust puffs for block placement thuds
    const dustCanvas = document.createElement('canvas');
    dustCanvas.width = 64;
    dustCanvas.height = 64;
    const dctx = dustCanvas.getContext('2d');
    if (dctx) {
      const grad = dctx.createRadialGradient(32, 32, 2, 32, 32, 30);
      grad.addColorStop(0.0, 'rgba(255, 244, 200, 0.72)');
      grad.addColorStop(0.45, 'rgba(255, 212, 118, 0.30)');
      grad.addColorStop(1.0, 'rgba(235, 180, 80, 0.0)');
      dctx.fillStyle = grad;
      dctx.fillRect(0, 0, 64, 64);
    }
    this.dustTex = new THREE.CanvasTexture(dustCanvas);
    this.dustTex.colorSpace = THREE.SRGBColorSpace;

    this.dustGeo = new THREE.PlaneGeometry(0.4, 0.4);
    this.dustGeo.rotateX(-Math.PI / 2);
    this.dustMat = new THREE.MeshBasicMaterial({
      map: this.dustTex,
      transparent: true,
      opacity: 0.7,
      depthWrite: false,
    });
    this.dustMesh = new THREE.InstancedMesh(this.dustGeo, this.dustMat, MAX_DUST);
    this.dustMesh.frustumCulled = false;
    this.tmpColor.setHex(0xf2d18c);
    for (let i = 0; i < MAX_DUST; i++) {
      this.dustMesh.setMatrixAt(i, zeroMatrix);
      this.dustMesh.setColorAt(i, this.tmpColor);
      this.dust.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        baseScale: 1,
        age: 0,
        life: 0.45,
      });
    }
    this.dustMesh.instanceMatrix.needsUpdate = true;
    if (this.dustMesh.instanceColor) {
      this.dustMesh.instanceColor.needsUpdate = true;
    }
    this.group.add(this.dustMesh);

    // 3. Subtle warm highlight strips along cleared rows/columns
    this.stripGeo = new THREE.PlaneGeometry(1, 1);
    this.stripGeo.rotateX(-Math.PI / 2);
    for (let i = 0; i < MAX_FLASH_STRIPS; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0xffeb9c,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(this.stripGeo, mat);
      mesh.position.set(0, 0.42, 0);
      mesh.visible = false;
      this.group.add(mesh);
      this.flashStrips.push({ mesh, mat, age: 0, life: 0.24, active: false });
    }
  }

  setLowQuality(low: boolean): void {
    this.dustPerCell = low ? 1 : 2;
  }

  hasActiveEffects(): boolean {
    return (
      this.activeFallingCount > 0 ||
      this.activeDustCount > 0 ||
      this.activeStripCount > 0
    );
  }

  /**
   * Immediately clears all active falling cubes, dust puffs, and highlight strips
   * so restarting a run never carries over animations from the previous game.
   */
  reset(): void {
    if (this.activeFallingCount > 0) {
      for (let i = 0; i < MAX_FALLING_BLOCKS; i++) {
        if (this.fallingBlocks[i].active) {
          this.fallingBlocks[i].active = false;
          this.fallingBlockMesh.setMatrixAt(i, this.zeroMatrix);
        }
      }
      this.activeFallingCount = 0;
      this.fallingBlockMesh.instanceMatrix.needsUpdate = true;
    }

    if (this.activeDustCount > 0) {
      for (let i = 0; i < MAX_DUST; i++) {
        if (this.dust[i].active) {
          this.dust[i].active = false;
          this.dustMesh.setMatrixAt(i, this.zeroMatrix);
        }
      }
      this.activeDustCount = 0;
      this.dustMesh.instanceMatrix.needsUpdate = true;
    }

    if (this.activeStripCount > 0) {
      for (let i = 0; i < this.flashStrips.length; i++) {
        const strip = this.flashStrips[i];
        strip.active = false;
        strip.mat.opacity = 0;
        strip.mesh.visible = false;
      }
      this.activeStripCount = 0;
    }
  }

  dispose(): void {
    this.reset();
    this.dustTex.dispose();
    this.dustGeo.dispose();
    this.dustMat.dispose();
    this.stripGeo.dispose();
    for (let i = 0; i < this.flashStrips.length; i++) {
      this.flashStrips[i].mat.dispose();
    }
    this.fallingBlockMesh.dispose();
    this.dustMesh.dispose();
    this.group.clear();
  }

  /**
   * Subtle wooden dust puff when a block lands with a thud on the board (zero-allocation).
   */
  spawnPlacementDust(
    cells: CellCoord[],
    cellToWorldInto: (r: number, c: number, out: THREE.Vector3) => THREE.Vector3,
  ): void {
    for (let cIdx = 0; cIdx < cells.length; cIdx++) {
      const cell = cells[cIdx];
      const p = cellToWorldInto(cell.r, cell.c, this.tmpVec3);
      for (let i = 0; i < this.dustPerCell; i++) {
        this.emitDust(
          p.x + (Math.random() - 0.5) * 0.6,
          0.36,
          p.z + (Math.random() - 0.5) * 0.6,
          (Math.random() - 0.5) * 1.1,
          0.35 + Math.random() * 0.45,
          (Math.random() - 0.5) * 1.1,
          0.42 + Math.random() * 0.28,
          0.32 + Math.random() * 0.16,
          0xf2d18c,
        );
      }
    }
    if (this.dustMesh.instanceColor) {
      this.dustMesh.instanceColor.needsUpdate = true;
    }
  }

  /**
   * Individual block drop on line clear: each 1x1 wooden cube detaches from its neighbors
   * with a distinct per-block stagger, slight gap scale, and gentle physics tumble straight down (+Z).
   */
  spawnLineDrop(
    clearedCells: Array<CellCoord & { colorId: WoodColorId }>,
    clearedRows: number[],
    clearedCols: number[],
    cellToWorldInto: (r: number, c: number, out: THREE.Vector3) => THREE.Vector3,
  ): void {
    for (let cellIdx = 0; cellIdx < clearedCells.length; cellIdx++) {
      const cell = clearedCells[cellIdx];
      const wp = cellToWorldInto(cell.r, cell.c, this.tmpVec3);
      // Match board wood-grain orientation so the detaching block starts seamlessly
      const rotY = ((((cell.r * 7 + cell.c * 13) % 4) + 4) % 4) * (Math.PI / 2);
      // Break neighbor alignment so adjacent blocks in both rows and columns release separately
      const scatterSlot = (cell.c * 3 + (7 - cell.r) * 2) % 8;
      const stagger = scatterSlot * 0.02 + Math.random() * 0.024;
      this.emitFallingBlock(wp.x, wp.y + 0.16, wp.z, rotY, stagger);
    }

    // Brief subtle warm highlight along each cleared row and column
    let stripIdx = 0;
    for (let i = 0; i < clearedRows.length; i++) {
      if (stripIdx >= this.flashStrips.length) break;
      const wp = cellToWorldInto(clearedRows[i], 3.5, this.tmpVec3);
      const strip = this.flashStrips[stripIdx++];
      strip.mesh.position.set(0, 0.42, wp.z);
      strip.mesh.scale.set(8.05, 1, 0.98);
      strip.age = 0;
      strip.life = 0.24;
      if (!strip.active) {
        strip.active = true;
        this.activeStripCount++;
      }
      strip.mesh.visible = true;
      strip.mat.opacity = 0.52;
    }
    for (let i = 0; i < clearedCols.length; i++) {
      if (stripIdx >= this.flashStrips.length) break;
      const wp = cellToWorldInto(3.5, clearedCols[i], this.tmpVec3);
      const strip = this.flashStrips[stripIdx++];
      strip.mesh.position.set(wp.x, 0.43, wp.z);
      strip.mesh.scale.set(0.98, 1, 8.05);
      strip.age = 0;
      strip.life = 0.24;
      if (!strip.active) {
        strip.active = true;
        this.activeStripCount++;
      }
      strip.mesh.visible = true;
      strip.mat.opacity = 0.52;
    }
  }

  private emitFallingBlock(x: number, y: number, z: number, rotY: number, delay: number): void {
    const idx = this.fallingBlockCursor;
    this.fallingBlockCursor = (this.fallingBlockCursor + 1) % MAX_FALLING_BLOCKS;
    const b = this.fallingBlocks[idx];
    if (!b.active) {
      b.active = true;
      this.activeFallingCount++;
    }
    b.pos.set(x, y, z);
    // Individual straight-downward drop (+Z) with tiny separation drift and subtle lift off the board
    b.vel.set(
      (Math.random() - 0.5) * 0.95,
      1.35 + Math.random() * 1.25,
      2.6 + Math.random() * 2.8,
    );
    b.rot.set(0, rotY, 0);
    // Gentle per-cube 3D tumble as each block drops individually
    b.angVel.set(
      2.2 + Math.random() * 2.8,
      (Math.random() - 0.5) * 2.4,
      (Math.random() - 0.5) * 2.6,
    );
    b.gravityZ = 34.0 + Math.random() * 10.0;
    b.scale = 0.9;
    b.age = 0;
    b.delay = delay;
    b.life = 1.4;
  }

  private emitDust(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    baseScale: number,
    life: number,
    hexColor: number,
  ): void {
    const idx = this.dustCursor;
    this.dustCursor = (this.dustCursor + 1) % MAX_DUST;
    const p = this.dust[idx];
    if (!p.active) {
      p.active = true;
      this.activeDustCount++;
    }
    p.pos.set(x, y, z);
    p.vel.set(vx, vy, vz);
    p.baseScale = baseScale;
    p.age = 0;
    p.life = life;

    this.tmpColor.setHex(hexColor);
    this.dustMesh.setColorAt(idx, this.tmpColor);
  }

  update(dt: number): void {
    if (!this.hasActiveEffects()) return;

    const liftGravityY = -10.5;

    // 1. Update individual wooden blocks separating and dropping straight down off the board
    if (this.activeFallingCount > 0) {
      for (let i = 0; i < MAX_FALLING_BLOCKS; i++) {
        const b = this.fallingBlocks[i];
        if (!b.active) continue;

        if (b.delay > 0) {
          b.delay = Math.max(0, b.delay - dt);
          // Slight shrink while waiting to release so individual 1x1 block seams separate immediately
          this.dummy.position.copy(b.pos);
          this.dummy.rotation.copy(b.rot);
          this.dummy.scale.setScalar(0.93);
          this.dummy.updateMatrix();
          this.fallingBlockMesh.setMatrixAt(i, this.dummy.matrix);
          continue;
        }

        b.age += dt;
        if (b.age >= b.life || b.pos.z > 14.5) {
          b.active = false;
          this.activeFallingCount--;
          this.dummy.position.set(0, -10, 0);
          this.dummy.scale.set(0, 0, 0);
          this.dummy.updateMatrix();
          this.fallingBlockMesh.setMatrixAt(i, this.dummy.matrix);
          continue;
        }

        // Accelerate straight downward (+Z) with per-block gravity & gentle 3D tumble
        b.vel.z += b.gravityZ * dt;
        b.vel.y += liftGravityY * dt;
        b.pos.addScaledVector(b.vel, dt);
        if (b.pos.y < 0.2) {
          b.pos.y = 0.2;
          b.vel.y = 0;
        }

        b.rot.x += b.angVel.x * dt;
        b.rot.y += b.angVel.y * dt;
        b.rot.z += b.angVel.z * dt;

        this.dummy.position.copy(b.pos);
        this.dummy.rotation.copy(b.rot);
        this.dummy.scale.setScalar(b.scale);
        this.dummy.updateMatrix();
        this.fallingBlockMesh.setMatrixAt(i, this.dummy.matrix);
      }
      this.fallingBlockMesh.instanceMatrix.needsUpdate = true;
    }

    // 2. Update subtle placement dust puffs
    if (this.activeDustCount > 0) {
      for (let i = 0; i < MAX_DUST; i++) {
        const p = this.dust[i];
        if (!p.active) continue;
        p.age += dt;
        if (p.age >= p.life) {
          p.active = false;
          this.activeDustCount--;
          this.dummy.position.set(0, -10, 0);
          this.dummy.scale.set(0, 0, 0);
          this.dummy.updateMatrix();
          this.dustMesh.setMatrixAt(i, this.dummy.matrix);
          continue;
        }

        p.vel.multiplyScalar(Math.max(0, 1 - 2.8 * dt));
        p.pos.addScaledVector(p.vel, dt);

        const t = p.age / p.life;
        const s = p.baseScale * Math.sin(Math.min(1, t) * Math.PI);
        this.dummy.position.copy(p.pos);
        this.dummy.rotation.set(0, 0, 0);
        this.dummy.scale.setScalar(Math.max(0.001, s));
        this.dummy.updateMatrix();
        this.dustMesh.setMatrixAt(i, this.dummy.matrix);
      }
      this.dustMesh.instanceMatrix.needsUpdate = true;
    }

    // 3. Update brief highlight strips
    if (this.activeStripCount > 0) {
      for (const strip of this.flashStrips) {
        if (!strip.active) continue;
        strip.age += dt;
        if (strip.age >= strip.life) {
          strip.active = false;
          this.activeStripCount--;
          strip.mat.opacity = 0;
          strip.mesh.visible = false;
        } else {
          const t = strip.age / strip.life;
          strip.mat.opacity = (1 - t) * (1 - t) * 0.52;
        }
      }
    }
  }
}

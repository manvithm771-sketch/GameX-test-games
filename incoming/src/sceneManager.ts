import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { GRID_SIZE, type BoardGrid } from './boardLogic';
import { WOOD_COLORS, WOOD_COLOR_IDS } from './shapes';
import { warmupShaders } from './shaderWarmup';
import type { CellCoord, PolyominoShape, QualityTier, TrayPiece, WoodColorId } from './types';
import { BlastVfxSystem } from './vfx';

// Board layout constants in world units
export const BOARD_CENTER_Z = -1.45;
export const CELL_SIZE = 1.0;
export const BOARD_FLOOR_Y = 0.28;
export const TRAY_CENTER_Z = 5.45;
export const TRAY_SLOT_X = [-3.15, 0.0, 3.15];
export const TRAY_REST_SCALE = 0.56;
export const DRAG_LIFT_Y = 1.55;
export const DRAG_SCALE = 1.03;

const TOTAL_CELLS = GRID_SIZE * GRID_SIZE;
const MAX_CELLS_PER_PIECE = 9;

interface TrayVisual {
  slotIndex: number;
  group: THREE.Group;
  cubes: THREE.Mesh[];
  piece: TrayPiece;
  restPos: THREE.Vector3;
  targetPos: THREE.Vector3;
  currentPos: THREE.Vector3;
  baseRestScale: number;
  targetScale: number;
  currentScale: number;
  spawnAnimT: number; // 0..1 entrance pop
  nudgeT: number; // 1..0 locked-block horizontal wiggle
  frozenApplied: boolean;
  settled: boolean;
}

export class WoodSceneManager {
  public readonly renderer: THREE.WebGLRenderer;
  public readonly scene: THREE.Scene;
  public readonly camera: THREE.PerspectiveCamera;
  public vfx!: BlastVfxSystem;

  private canvas: HTMLCanvasElement;
  private canvasRect: DOMRect;
  private isMobile: boolean;
  private qualityTier: QualityTier;
  private lastViewportW = 0;
  private lastViewportH = 0;
  private lastAppliedDpr = 0;
  private keyLight!: THREE.DirectionalLight;

  private cubeGeometry!: THREE.BufferGeometry;
  private blockMaterials = new Map<WoodColorId, THREE.MeshStandardMaterial>();
  private frozenBlockMaterial!: THREE.MeshStandardMaterial;

  // Single InstancedMesh for all 64 board cells (1 draw call instead of up to 64!)
  private boardInstancedMesh!: THREE.InstancedMesh;
  private cellDecals: THREE.InstancedMesh | null = null;
  private cellOccupied = new Uint8Array(TOTAL_CELLS);
  private cellBounceT = new Float32Array(TOTAL_CELLS);
  private bouncingIndices: number[] = [];
  private boardDummy = new THREE.Object3D();
  private zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

  // Pooled tray slots (3 groups x 9 cubes) for zero mesh/group allocations during gameplay
  private trayGroup = new THREE.Group();
  private traySlotGroups: THREE.Group[] = [];
  private traySlotCubes: THREE.Mesh[][] = [];
  private trayVisualPool: Array<TrayVisual | null> = [null, null, null];
  private trayVisuals: Array<TrayVisual | null> = [null, null, null];
  private activeDragSlot: number | null = null;

  private ghostGroup = new THREE.Group();
  private ghostMeshes: THREE.Mesh[] = [];
  private ghostMaterial!: THREE.MeshStandardMaterial;
  private ghostBlastMaterial!: THREE.MeshStandardMaterial;
  private lastGhostR = -999;
  private lastGhostC = -999;
  private lastGhostBlast = false;
  private ghostVisible = false;

  private lineHighlightGroup = new THREE.Group();
  private lineHighlightMeshes: THREE.Mesh[] = [];

  private dragShadowMesh!: THREE.Mesh;
  private dragShadowMat!: THREE.ShaderMaterial;

  private cameraBasePos = new THREE.Vector3(0, 17.5, 4.9);
  private cameraTarget = new THREE.Vector3(0, 0.1, 1.35);
  private shakeIntensity = 0;
  private shakeTime = 0;

  private dragPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -BOARD_FLOOR_Y);
  private raycaster = new THREE.Raycaster();
  private pointerNdc = new THREE.Vector2();
  private dragHitVec = new THREE.Vector3();
  private tmpVec3 = new THREE.Vector3();
  private tmpSnapVec = new THREE.Vector3();

  // Tracked GPU resources for deterministic disposal on exit
  private loadedTextures: THREE.Texture[] = [];
  private disposableGeometries: THREE.BufferGeometry[] = [];
  private disposableMaterials: THREE.Material[] = [];
  private envRenderTarget: THREE.WebGLRenderTarget | null = null;
  private shadowsDirty = true;
  private needsRender = true;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.canvasRect = canvas.getBoundingClientRect();
    this.isMobile =
      window.innerWidth <= 500 ||
      (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches);
    this.qualityTier = this.detectInitialQualityTier();

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: this.qualityTier !== 'low',
      powerPreference: 'high-performance',
    });
    this.applyPixelRatio();
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    // Only re-render the shadow map when blocks or tray pieces actually move
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = true;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x28180e);

    this.camera = new THREE.PerspectiveCamera(28, 1, 0.5, 100);
    this.camera.up.set(0, 0, -1);
    this.setupLighting();

    this.scene.add(this.trayGroup);
    this.scene.add(this.ghostGroup);
    this.scene.add(this.lineHighlightGroup);

    this.resize();
  }

  private detectInitialQualityTier(): QualityTier {
    const cores = navigator.hardwareConcurrency || 4;
    const mem = (navigator as { deviceMemory?: number }).deviceMemory;
    if ((typeof mem === 'number' && mem <= 2) || cores <= 2) {
      return 'low';
    }
    if (this.isMobile && ((typeof mem === 'number' && mem <= 4) || cores <= 4)) {
      return 'medium';
    }
    return 'high';
  }

  private getDprCap(): number {
    if (this.qualityTier === 'low') return 1.0;
    if (this.qualityTier === 'medium') return 1.25;
    return this.isMobile ? 1.5 : 2.0;
  }

  private applyPixelRatio(): void {
    const dpr = Math.min(window.devicePixelRatio || 1, this.getDprCap());
    if (dpr !== this.lastAppliedDpr) {
      this.lastAppliedDpr = dpr;
      this.renderer.setPixelRatio(dpr);
      this.needsRender = true;
    }
  }

  public getQualityTier(): QualityTier {
    return this.qualityTier;
  }

  public getAppliedDpr(): number {
    return this.lastAppliedDpr || this.renderer.getPixelRatio();
  }

  /**
   * Dynamically steps down visual fidelity tier on weaker devices if sustained active frame times exceed budget.
   */
  public stepDownQuality(): boolean {
    if (this.qualityTier === 'low') return false;
    const next: QualityTier = this.qualityTier === 'high' ? 'medium' : 'low';
    this.qualityTier = next;
    this.applyPixelRatio();

    if (next === 'low' && this.keyLight && this.keyLight.shadow.mapSize.x > 512) {
      this.keyLight.shadow.mapSize.set(512, 512);
      if (this.keyLight.shadow.map) {
        this.keyLight.shadow.map.dispose();
        this.keyLight.shadow.map = null;
      }
      this.shadowsDirty = true;
    }
    if (this.vfx) {
      this.vfx.setLowQuality(next === 'low');
    }
    this.needsRender = true;
    return true;
  }

  public markDirty(): void {
    this.needsRender = true;
  }

  private setupLighting(): void {
    // Warm sunlit woodshop hemisphere bounce
    const hemi = new THREE.HemisphereLight(0xfff5e0, 0x52341a, 0.96);
    this.scene.add(hemi);

    // Primary top-left overhead natural daylight with tight shadow frustum sized to device tier
    const shadowSize = this.qualityTier === 'low' ? 512 : 1024;
    const keyLight = new THREE.DirectionalLight(0xfff5e2, 2.42);
    keyLight.position.set(-6.0, 10.6, -7.2);
    keyLight.target.position.set(0, 0, 0.8);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(shadowSize, shadowSize);
    keyLight.shadow.camera.near = 4;
    keyLight.shadow.camera.far = 36;
    keyLight.shadow.camera.left = -9.5;
    keyLight.shadow.camera.right = 9.5;
    keyLight.shadow.camera.top = 11.5;
    keyLight.shadow.camera.bottom = -10.5;
    keyLight.shadow.bias = -0.0005;
    keyLight.shadow.normalBias = 0.02;
    this.keyLight = keyLight;
    this.scene.add(keyLight);
    this.scene.add(keyLight.target);

    // Gentle opposite bounce fill so shaded bottom/right bevels stay warm honey-caramel wood
    const fillLight = new THREE.DirectionalLight(0xffdca4, 0.36);
    fillLight.position.set(5.6, 9.2, 5.6);
    fillLight.castShadow = false;
    this.scene.add(fillLight);
  }

  private static normalizeForMerge(geo: THREE.BufferGeometry): THREE.BufferGeometry {
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    // Keep only standard position, normal, uv so mergeGeometries never mismatches attributes
    for (const key of Object.keys(g.attributes)) {
      if (key !== 'position' && key !== 'normal' && key !== 'uv') {
        g.deleteAttribute(key);
      }
    }
    return g;
  }

  private static disposeObjectTree(root: THREE.Object3D): void {
    root.traverse((child) => {
      if (child instanceof THREE.Mesh) {
        child.geometry?.dispose();
        if (Array.isArray(child.material)) {
          for (let i = 0; i < child.material.length; i++) {
            child.material[i]?.dispose();
          }
        } else {
          child.material?.dispose();
        }
      }
    });
  }

  async initAssets(): Promise<void> {
    if (this.disposed) return;
    const texLoader = new THREE.TextureLoader();
    const gltfLoader = new GLTFLoader();
    const tierAnisoCap = this.qualityTier === 'low' ? 1 : this.qualityTier === 'medium' ? 2 : 4;
    const maxAniso = Math.min(tierAnisoCap, this.renderer.capabilities.getMaxAnisotropy());

    const loadTex = (
      url: string,
      isColor: boolean,
      repeat = 1,
      track = true,
    ): Promise<THREE.Texture | null> =>
      new Promise((resolve) => {
        texLoader.load(
          url,
          (tex) => {
            if (this.disposed) {
              tex.dispose();
              resolve(null);
              return;
            }
            tex.wrapS = THREE.RepeatWrapping;
            tex.wrapT = THREE.RepeatWrapping;
            tex.repeat.set(repeat, repeat);
            tex.anisotropy = maxAniso;
            if (isColor) {
              tex.colorSpace = THREE.SRGBColorSpace;
            }
            if (track) {
              this.loadedTextures.push(tex);
            }
            resolve(tex);
          },
          undefined,
          () => resolve(null),
        );
      });

    const [
      tableColor,
      tableNormal,
      tableRough,
      boardColor,
      boardNormal,
      boardRough,
      blockColor,
      blockNormal,
      blockRough,
      studioEnv,
      boardGltf,
      cubeGltf,
    ] = await Promise.all([
      loadTex('assets/textures/table_wood.png', true, 4),
      loadTex('assets/textures/table_wood_normal.data.png', false, 4),
      loadTex('assets/textures/table_wood_roughness.data.png', false, 4),
      loadTex('assets/textures/board_wood.png', true, 1),
      loadTex('assets/textures/board_wood_normal.data.png', false, 1),
      loadTex('assets/textures/board_wood_roughness.data.png', false, 1),
      loadTex('assets/textures/block_wood.png', true, 1),
      loadTex('assets/textures/block_wood_normal.data.png', false, 1),
      loadTex('assets/textures/block_wood_roughness.data.png', false, 1),
      loadTex('assets/textures/studio_env.png', true, 1, false),
      gltfLoader.loadAsync('assets/models/wood_board.glb').catch(() => null),
      gltfLoader.loadAsync('assets/models/wood_cube.glb').catch(() => null),
    ]);

    if (this.disposed) {
      studioEnv?.dispose();
      if (boardGltf) WoodSceneManager.disposeObjectTree(boardGltf.scene);
      if (cubeGltf) WoodSceneManager.disposeObjectTree(cubeGltf.scene);
      return;
    }

    // Bake equirectangular studio environment for soft natural woodshop ambient reflections,
    // then immediately dispose the source texture to free VRAM.
    if (studioEnv) {
      studioEnv.mapping = THREE.EquirectangularReflectionMapping;
      const pmrem = new THREE.PMREMGenerator(this.renderer);
      const envRT = pmrem.fromEquirectangular(studioEnv);
      this.envRenderTarget = envRT;
      this.scene.environment = envRT.texture;
      this.scene.environmentIntensity = 0.52;
      pmrem.dispose();
      studioEnv.dispose();
    }

    // 1. Warm dark walnut tabletop surface
    const tableGeo = new THREE.PlaneGeometry(42, 42);
    tableGeo.rotateX(-Math.PI / 2);
    const tableMat = new THREE.MeshStandardMaterial({
      map: tableColor,
      normalMap: tableNormal,
      normalScale: new THREE.Vector2(0.55, 0.55),
      roughnessMap: tableRough,
      roughness: 0.72,
      metalness: 0.02,
      color: new THREE.Color(0xb88b68),
    });
    this.disposableGeometries.push(tableGeo);
    this.disposableMaterials.push(tableMat);
    const tableMesh = new THREE.Mesh(tableGeo, tableMat);
    tableMesh.position.set(0, 0, 0);
    tableMesh.receiveShadow = true;
    this.scene.add(tableMesh);

    // 2. (No separate tray box — the 3 spawnable blocks sit directly on the wooden table surface)

    // 3. Carved 8x8 wooden board from Blender GLB — merge frame + 14 grid ribs into 1 draw call
    const boardFrameMat = new THREE.MeshStandardMaterial({
      map: boardColor,
      normalMap: boardNormal,
      normalScale: new THREE.Vector2(0.55, 0.55),
      roughnessMap: boardRough,
      roughness: 0.44,
      metalness: 0.02,
      color: new THREE.Color(0xd4a472),
    });
    const boardWellMat = new THREE.MeshStandardMaterial({
      map: tableColor,
      normalMap: tableNormal,
      normalScale: new THREE.Vector2(0.4, 0.4),
      roughnessMap: tableRough,
      roughness: 0.85,
      metalness: 0.0,
      color: new THREE.Color(0x6b472d),
    });
    this.disposableMaterials.push(boardFrameMat, boardWellMat);

    if (boardGltf) {
      const boardModel = boardGltf.scene;
      boardModel.position.set(0, 0, BOARD_CENTER_Z);
      boardModel.updateMatrixWorld(true);

      const frameGeos: THREE.BufferGeometry[] = [];
      const wellGeos: THREE.BufferGeometry[] = [];
      boardModel.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          const mat = child.material as THREE.Material;
          const g = WoodSceneManager.normalizeForMerge(child.geometry);
          g.applyMatrix4(child.matrixWorld);
          if (mat && mat.name === 'BoardWellMat') {
            wellGeos.push(g);
          } else {
            frameGeos.push(g);
          }
        }
      });

      if (wellGeos.length > 0) {
        const mergedWell = mergeGeometries(wellGeos, false);
        for (const g of wellGeos) g.dispose();
        if (mergedWell) {
          this.disposableGeometries.push(mergedWell);
          const wellMesh = new THREE.Mesh(mergedWell, boardWellMat);
          wellMesh.castShadow = true;
          wellMesh.receiveShadow = true;
          this.scene.add(wellMesh);
        }
      }
      if (frameGeos.length > 0) {
        const mergedFrame = mergeGeometries(frameGeos, false);
        for (const g of frameGeos) g.dispose();
        if (mergedFrame) {
          this.disposableGeometries.push(mergedFrame);
          const frameMesh = new THREE.Mesh(mergedFrame, boardFrameMat);
          frameMesh.castShadow = true;
          frameMesh.receiveShadow = true;
          this.scene.add(frameMesh);
        }
      }
      // Release source GLTF geometries & materials immediately after merge
      WoodSceneManager.disposeObjectTree(boardModel);
    } else {
      // Resilient procedural fallback if wood_board.glb failed to load
      const fallbackBoardGeo = new THREE.BoxGeometry(9.0, 0.28, 9.0);
      this.disposableGeometries.push(fallbackBoardGeo);
      const fallbackBoard = new THREE.Mesh(fallbackBoardGeo, boardFrameMat);
      fallbackBoard.position.set(0, 0.14, BOARD_CENTER_Z);
      fallbackBoard.receiveShadow = true;
      this.scene.add(fallbackBoard);
    }

    // Subtle soft inner cell-shadow decals inside each of the 64 recessed boxes
    const innerShadowMat = this.createInnerCellShadowMaterial();
    const innerShadowGeo = new THREE.PlaneGeometry(0.92, 0.92);
    innerShadowGeo.rotateX(-Math.PI / 2);
    this.disposableGeometries.push(innerShadowGeo);
    this.disposableMaterials.push(innerShadowMat);
    const cellDecals = new THREE.InstancedMesh(innerShadowGeo, innerShadowMat, TOTAL_CELLS);
    const dummy = new THREE.Object3D();
    let idx = 0;
    for (let r = 0; r < GRID_SIZE; r++) {
      for (let c = 0; c < GRID_SIZE; c++) {
        this.cellToWorldInto(r, c, this.tmpVec3);
        dummy.position.set(this.tmpVec3.x, BOARD_FLOOR_Y + 0.006, this.tmpVec3.z);
        dummy.updateMatrix();
        cellDecals.setMatrixAt(idx++, dummy.matrix);
      }
    }
    cellDecals.instanceMatrix.needsUpdate = true;
    this.cellDecals = cellDecals;
    this.scene.add(cellDecals);

    // 4. Extract beveled wood cube geometry and dispose source GLTF immediately
    if (cubeGltf) {
      cubeGltf.scene.traverse((child) => {
        if (child instanceof THREE.Mesh && !this.cubeGeometry) {
          this.cubeGeometry = child.geometry.clone();
        }
      });
      WoodSceneManager.disposeObjectTree(cubeGltf.scene);
    }
    if (!this.cubeGeometry) {
      this.cubeGeometry = new THREE.BoxGeometry(0.92, 0.56, 0.92);
      this.cubeGeometry.translate(0, 0.28, 0);
    }
    this.disposableGeometries.push(this.cubeGeometry);

    // 5. Build ultra-realistic hand-sanded satin-lacquered carved blonde maple wood material
    // Keeps MeshStandardMaterial for 60 FPS mobile performance while maximizing normal relief & bevel sheen
    for (const colorId of WOOD_COLOR_IDS) {
      const spec = WOOD_COLORS[colorId];
      const mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(spec.hex),
        map: blockColor,
        normalMap: blockNormal,
        normalScale: new THREE.Vector2(0.88, 0.88),
        roughnessMap: blockRough,
        roughness: 0.48,
        metalness: spec.metalness,
        envMapIntensity: 0.72,
        emissive: new THREE.Color(spec.emissiveHex),
        emissiveIntensity: 0.04,
      });
      this.blockMaterials.set(colorId, mat);
      this.disposableMaterials.push(mat);
    }

    // 5a. Dimmed frosted wood material for frozen (currently unplaceable) tray blocks
    this.frozenBlockMaterial = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0x6d7a87),
      map: blockColor,
      normalMap: blockNormal,
      normalScale: new THREE.Vector2(0.55, 0.55),
      roughnessMap: blockRough,
      roughness: 0.84,
      metalness: 0.08,
      envMapIntensity: 0.28,
      emissive: new THREE.Color(0x1b3042),
      emissiveIntensity: 0.24,
      transparent: true,
      opacity: 0.5,
    });
    this.disposableMaterials.push(this.frozenBlockMaterial);

    // 5b. Single InstancedMesh for all 64 placed board cubes (1 draw call instead of 64!)
    // Pre-populate subtle natural maple plank tint variation (±3%) before shader warmup
    const goldMat = this.blockMaterials.get('gold')!;
    this.boardInstancedMesh = new THREE.InstancedMesh(this.cubeGeometry, goldMat, TOTAL_CELLS);
    this.boardInstancedMesh.castShadow = true;
    this.boardInstancedMesh.receiveShadow = true;
    this.boardInstancedMesh.frustumCulled = false;
    const mapleTints = [0xffffff, 0xfdf7ea, 0xfaf2e0, 0xfef9ee, 0xf7eedb];
    const tmpTint = new THREE.Color();
    for (let i = 0; i < TOTAL_CELLS; i++) {
      this.boardInstancedMesh.setMatrixAt(i, this.zeroMatrix);
      tmpTint.setHex(mapleTints[(i * 7 + (i >> 3) * 3) % mapleTints.length]);
      this.boardInstancedMesh.setColorAt(i, tmpTint);
    }
    this.boardInstancedMesh.instanceMatrix.needsUpdate = true;
    if (this.boardInstancedMesh.instanceColor) {
      this.boardInstancedMesh.instanceColor.needsUpdate = true;
    }
    this.scene.add(this.boardInstancedMesh);

    // 5c. Pre-allocate 3 pooled tray groups x 9 reusable cube meshes (zero runtime mesh/group allocations)
    for (let slot = 0; slot < 3; slot++) {
      const group = new THREE.Group();
      group.visible = false;
      const cubes: THREE.Mesh[] = [];
      for (let i = 0; i < MAX_CELLS_PER_PIECE; i++) {
        const cube = new THREE.Mesh(this.cubeGeometry, goldMat);
        cube.visible = false;
        cube.castShadow = true;
        cube.receiveShadow = true;
        group.add(cube);
        cubes.push(cube);
      }
      this.trayGroup.add(group);
      this.traySlotGroups.push(group);
      this.traySlotCubes.push(cubes);
    }

    // 6. Placement ghost preview pool (up to 9 cells for 3x3 square)
    this.ghostMaterial = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0xffdfa0),
      emissive: new THREE.Color(0xe6a53a),
      emissiveIntensity: 0.48,
      roughness: 0.42,
      transparent: true,
      opacity: 0.46,
      depthWrite: false,
    });
    this.ghostBlastMaterial = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0xfff1c4),
      emissive: new THREE.Color(0xffbe42),
      emissiveIntensity: 0.92,
      roughness: 0.3,
      transparent: true,
      opacity: 0.65,
      depthWrite: false,
    });
    this.disposableMaterials.push(this.ghostMaterial, this.ghostBlastMaterial);
    for (let i = 0; i < 9; i++) {
      const m = new THREE.Mesh(this.cubeGeometry, this.ghostMaterial);
      m.visible = false;
      m.scale.set(0.96, 0.42, 0.96);
      this.ghostGroup.add(m);
      this.ghostMeshes.push(m);
    }

    // Line-completion preview highlight planes (up to 6 lines at once)
    const hlGeo = new THREE.PlaneGeometry(1, 1);
    hlGeo.rotateX(-Math.PI / 2);
    const hlMat = new THREE.MeshBasicMaterial({
      color: 0xffd36e,
      transparent: true,
      opacity: 0.28,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.disposableGeometries.push(hlGeo);
    this.disposableMaterials.push(hlMat);
    for (let i = 0; i < 6; i++) {
      const m = new THREE.Mesh(hlGeo, hlMat);
      m.visible = false;
      this.lineHighlightGroup.add(m);
      this.lineHighlightMeshes.push(m);
    }

    // 7. Grounded soft contact shadow under lifted dragged block (hidden when idle)
    this.dragShadowMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      uniforms: { uOpacity: { value: 0.42 } },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uOpacity;
        varying vec2 vUv;
        void main() {
          float d = length(vUv - 0.5) * 2.0;
          float alpha = (1.0 - smoothstep(0.08, 1.0, d)) * uOpacity;
          gl_FragColor = vec4(0.05, 0.02, 0.01, alpha);
        }
      `,
    });
    const dragShadowGeo = new THREE.PlaneGeometry(3.8, 3.8);
    dragShadowGeo.rotateX(-Math.PI / 2);
    this.disposableGeometries.push(dragShadowGeo);
    this.disposableMaterials.push(this.dragShadowMat);
    this.dragShadowMesh = new THREE.Mesh(dragShadowGeo, this.dragShadowMat);
    this.dragShadowMesh.position.set(0, BOARD_FLOOR_Y + 0.02, 0);
    this.dragShadowMesh.visible = false;
    this.scene.add(this.dragShadowMesh);

    // 8. VFX system (individual 1x1 straight-down block drop, subtle placement dust, line highlight strips)
    this.vfx = new BlastVfxSystem(this.cubeGeometry, goldMat);
    this.vfx.setLowQuality(this.qualityTier === 'low');
    this.scene.add(this.vfx.group);

    // 9. Populate a decorative welcoming board arrangement for the live Title screen
    this.seedTitleDemoBlocks();

    // 10. WebGL2 async shader warm-up (priming gold + frozen materials + ghost + instanced VFX)
    const warmupStaging: THREE.Object3D[] = [];
    for (const colorId of WOOD_COLOR_IDS) {
      const m = new THREE.Mesh(this.cubeGeometry, this.blockMaterials.get(colorId)!);
      m.castShadow = true;
      m.receiveShadow = true;
      m.position.set(0, -10, 0);
      warmupStaging.push(m);
    }
    const frozenPrimer = new THREE.Mesh(this.cubeGeometry, this.frozenBlockMaterial);
    frozenPrimer.castShadow = false;
    frozenPrimer.receiveShadow = true;
    frozenPrimer.position.set(0, -10, 0);
    warmupStaging.push(frozenPrimer);
    const ghostBlastPrimer = new THREE.Mesh(this.cubeGeometry, this.ghostBlastMaterial);
    ghostBlastPrimer.position.set(0, -10, 0);
    warmupStaging.push(ghostBlastPrimer);

    this.renderer.shadowMap.needsUpdate = true;
    await warmupShaders({
      renderer: this.renderer,
      scene: this.scene,
      camera: this.camera,
      deferredObjects: warmupStaging,
      textures: this.loadedTextures,
    });
    this.shadowsDirty = true;
    this.needsRender = true;
  }

  private createInnerCellShadowMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        varying vec2 vUv;
        void main() {
          vec2 edge = min(vUv, 1.0 - vUv);
          float d = min(edge.x, edge.y);
          float innerAO = 1.0 - smoothstep(0.0, 0.22, d);
          float dirShade = smoothstep(0.5, 1.0, vUv.y) * 0.14 + smoothstep(0.5, 1.0, vUv.x) * 0.10;
          float alpha = clamp(innerAO * 0.42 + dirShade, 0.0, 0.52);
          gl_FragColor = vec4(0.06, 0.03, 0.01, alpha);
        }
      `,
    });
  }

  private seedTitleDemoBlocks(): void {
    const demoCoords: Array<[number, number]> = [
      [2, 2], [2, 3], [3, 2],
      [2, 4], [2, 5], [3, 5], [4, 5],
      [4, 2], [4, 3], [5, 2], [5, 3],
      [5, 4], [5, 5], [5, 6],
      [3, 3], [3, 4],
      [1, 3], [1, 4],
    ];
    for (const [r, c] of demoCoords) {
      this.addBoardCube(r, c, 'gold', false);
    }
  }

  cellToWorldInto(r: number, c: number, out: THREE.Vector3): THREE.Vector3 {
    const x = (c - 3.5) * CELL_SIZE;
    const z = BOARD_CENTER_Z + (r - 3.5) * CELL_SIZE;
    return out.set(x, BOARD_FLOOR_Y, z);
  }

  cellToWorld(r: number, c: number): THREE.Vector3 {
    return this.cellToWorldInto(r, c, new THREE.Vector3());
  }

  /**
   * Zero-allocation continuous floating-point grid origin (floatR, floatC) for a piece centered at (wx, wz).
   */
  worldToGridFloatInto(
    wx: number,
    wz: number,
    shape: PolyominoShape,
    out: { floatR: number; floatC: number },
  ): void {
    const halfW = ((shape.cols - 1) * CELL_SIZE) / 2;
    const halfH = ((shape.rows - 1) * CELL_SIZE) / 2;
    const topLeftX = wx - halfW;
    const topLeftZ = wz - halfH;
    out.floatC = topLeftX / CELL_SIZE + 3.5;
    out.floatR = (topLeftZ - BOARD_CENTER_Z) / CELL_SIZE + 3.5;
  }

  /**
   * Computes continuous floating-point grid origin (floatR, floatC) for a piece centered at (wx, wz).
   */
  worldToGridFloat(wx: number, wz: number, shape: PolyominoShape): { floatR: number; floatC: number } {
    const out = { floatR: 0, floatC: 0 };
    this.worldToGridFloatInto(wx, wz, shape, out);
    return out;
  }

  /**
   * Computes exact board grid origin (row, col) for a piece centered at world (wx, wz).
   */
  worldToGridOrigin(wx: number, wz: number, shape: PolyominoShape): CellCoord {
    const { floatR, floatC } = this.worldToGridFloat(wx, wz, shape);
    return { r: Math.round(floatR), c: Math.round(floatC) };
  }

  /**
   * Computes the world-space center of `shape` when placed at grid origin (originR, originC).
   */
  private gridOriginCenterInto(
    originR: number,
    originC: number,
    shape: PolyominoShape,
    out: THREE.Vector3,
  ): THREE.Vector3 {
    const centerC = originC + (shape.cols - 1) * 0.5;
    const centerR = originR + (shape.rows - 1) * 0.5;
    return out.set(
      (centerC - 3.5) * CELL_SIZE,
      DRAG_LIFT_Y,
      BOARD_CENTER_Z + (centerR - 3.5) * CELL_SIZE,
    );
  }

  refreshCanvasRect(): void {
    this.canvasRect = this.canvas.getBoundingClientRect();
  }

  /**
   * Zero-allocation screen-to-board-plane ray intersection using cached canvasRect.
   * Note: returns a shared Vector3 instance; copy if retaining across calls.
   */
  screenToBoardPlane(clientX: number, clientY: number, touchLiftPx = 0): THREE.Vector3 | null {
    const rect = this.canvasRect;
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = clientX - rect.left;
    const y = clientY - rect.top - touchLiftPx;
    this.pointerNdc.set((x / rect.width) * 2 - 1, -(y / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    return this.raycaster.ray.intersectPlane(this.dragPlane, this.dragHitVec);
  }

  /**
   * Finds which tray slot (0, 1, 2) was touched/clicked, with generous finger-friendly hit bounds.
   */
  pickTraySlot(clientX: number, clientY: number): number | null {
    this.refreshCanvasRect();
    const hit = this.screenToBoardPlane(clientX, clientY, 0);
    if (!hit) return null;

    // Must be in the lower tray zone
    if (hit.z < 3.1 || hit.z > 8.2) return null;

    let bestSlot: number | null = null;
    let bestDist = 2.05; // generous thumb tap radius
    for (let i = 0; i < 3; i++) {
      const tv = this.trayVisuals[i];
      if (!tv || tv.piece.placed) continue;
      const dx = hit.x - tv.restPos.x;
      const dz = hit.z - tv.restPos.z;
      const dist = Math.hypot(dx, dz);
      if (dist < bestDist) {
        bestDist = dist;
        bestSlot = i;
      }
    }
    return bestSlot;
  }

  private writeBoardCellMatrix(idx: number, yPos: number, xzScale: number, yScale: number): void {
    const r = (idx / GRID_SIZE) | 0;
    const c = idx - r * GRID_SIZE;
    this.cellToWorldInto(r, c, this.tmpVec3);
    this.boardDummy.position.set(this.tmpVec3.x, yPos, this.tmpVec3.z);
    // Vary wood grain orientation subtly across adjacent tiles while keeping 3D bevel lighting locked to key light
    this.boardDummy.rotation.set(0, ((((r * 7 + c * 13) % 4) + 4) % 4) * (Math.PI / 2), 0);
    this.boardDummy.scale.set(xzScale, yScale, xzScale);
    this.boardDummy.updateMatrix();
    this.boardInstancedMesh.setMatrixAt(idx, this.boardDummy.matrix);
  }

  clearBoardVisuals(): void {
    this.cellOccupied.fill(0);
    this.cellBounceT.fill(1);
    this.bouncingIndices.length = 0;
    for (let i = 0; i < TOTAL_CELLS; i++) {
      this.boardInstancedMesh.setMatrixAt(i, this.zeroMatrix);
    }
    this.boardInstancedMesh.instanceMatrix.needsUpdate = true;
    this.shadowsDirty = true;
    this.needsRender = true;
  }

  syncBoardFromGrid(grid: BoardGrid): void {
    this.clearBoardVisuals();
    for (let r = 0; r < GRID_SIZE; r++) {
      for (let c = 0; c < GRID_SIZE; c++) {
        const cell = grid[r][c];
        if (cell) {
          this.addBoardCube(r, c, cell.colorId, false);
        }
      }
    }
  }

  addBoardCube(r: number, c: number, _colorId: WoodColorId, animateBounce = true): void {
    const idx = r * GRID_SIZE + c;
    this.cellOccupied[idx] = 1;
    if (animateBounce) {
      this.cellBounceT[idx] = 0;
      if (!this.bouncingIndices.includes(idx)) {
        this.bouncingIndices.push(idx);
      }
      this.writeBoardCellMatrix(idx, BOARD_FLOOR_Y + 0.24, 1.0, 1.06);
    } else {
      this.cellBounceT[idx] = 1;
      this.writeBoardCellMatrix(idx, BOARD_FLOOR_Y, 1, 1);
    }
    this.boardInstancedMesh.instanceMatrix.needsUpdate = true;
    this.shadowsDirty = true;
    this.needsRender = true;
  }

  removeBoardCells(cells: CellCoord[]): void {
    if (cells.length === 0) return;
    for (let i = 0; i < cells.length; i++) {
      const idx = cells[i].r * GRID_SIZE + cells[i].c;
      this.cellOccupied[idx] = 0;
      this.cellBounceT[idx] = 1;
      this.boardInstancedMesh.setMatrixAt(idx, this.zeroMatrix);
    }
    this.boardInstancedMesh.instanceMatrix.needsUpdate = true;
    this.shadowsDirty = true;
    this.needsRender = true;
  }

  setTrayPieces(pieces: TrayPiece[]): void {
    // Hide all pooled slot groups first (zero object allocations or GC churn)
    for (let i = 0; i < 3; i++) {
      const grp = this.traySlotGroups[i];
      if (grp) grp.visible = false;
      this.trayVisuals[i] = null;
    }
    this.activeDragSlot = null;

    for (let pIdx = 0; pIdx < pieces.length; pIdx++) {
      const piece = pieces[pIdx];
      if (piece.placed) continue;

      const slot = piece.slotIndex;
      const group = this.traySlotGroups[slot];
      const cubes = this.traySlotCubes[slot];
      if (!group || !cubes) continue;

      const mat = piece.frozen
        ? this.frozenBlockMaterial
        : this.blockMaterials.get(piece.colorId)!;

      const offsetX = ((piece.shape.cols - 1) * CELL_SIZE) / 2;
      const offsetZ = ((piece.shape.rows - 1) * CELL_SIZE) / 2;
      const cells = piece.shape.cells;

      for (let i = 0; i < MAX_CELLS_PER_PIECE; i++) {
        const cube = cubes[i];
        if (i < cells.length) {
          const cell = cells[i];
          cube.material = mat;
          cube.position.set(cell.c * CELL_SIZE - offsetX, 0, cell.r * CELL_SIZE - offsetZ);
          cube.rotation.y =
            ((((slot * 3 + cell.r * 5 + cell.c * 11) % 4) + 4) % 4) * (Math.PI / 2);
          cube.castShadow = !piece.frozen;
          cube.receiveShadow = true;
          cube.visible = true;
        } else {
          cube.visible = false;
        }
      }

      // Scale down large 4-5 wide pieces slightly in the tray so they never collide with neighbors
      const maxSpan = Math.max(piece.shape.rows, piece.shape.cols);
      const baseRestScale = maxSpan >= 5 ? 0.46 : maxSpan === 4 ? 0.51 : TRAY_REST_SCALE;
      const restScale = piece.frozen ? baseRestScale * 0.9 : baseRestScale;
      const restY = piece.frozen ? -0.02 : 0.02;

      group.position.set(TRAY_SLOT_X[slot], restY, TRAY_CENTER_Z);
      group.scale.setScalar(0.01);
      group.visible = true;

      let tv = this.trayVisualPool[slot];
      if (!tv) {
        tv = {
          slotIndex: slot,
          group,
          cubes,
          piece,
          restPos: new THREE.Vector3(TRAY_SLOT_X[slot], restY, TRAY_CENTER_Z),
          targetPos: new THREE.Vector3(TRAY_SLOT_X[slot], restY, TRAY_CENTER_Z),
          currentPos: new THREE.Vector3(TRAY_SLOT_X[slot], restY, TRAY_CENTER_Z),
          baseRestScale,
          targetScale: restScale,
          currentScale: 0.01,
          spawnAnimT: 0,
          nudgeT: 0,
          frozenApplied: piece.frozen,
          settled: false,
        };
        this.trayVisualPool[slot] = tv;
      } else {
        tv.piece = piece;
        tv.restPos.set(TRAY_SLOT_X[slot], restY, TRAY_CENTER_Z);
        tv.targetPos.set(TRAY_SLOT_X[slot], restY, TRAY_CENTER_Z);
        tv.currentPos.set(TRAY_SLOT_X[slot], restY, TRAY_CENTER_Z);
        tv.baseRestScale = baseRestScale;
        tv.targetScale = restScale;
        tv.currentScale = 0.01;
        tv.spawnAnimT = 0;
        tv.nudgeT = 0;
        tv.frozenApplied = piece.frozen;
        tv.settled = false;
      }

      this.trayVisuals[slot] = tv;
    }
    this.shadowsDirty = true;
    this.needsRender = true;
  }

  /**
   * Synchronizes the visual frozen/unfrozen state of all remaining tray blocks
   * (dimmed frosted material when locked, warm golden wood + unlock pop when unfrozen).
   */
  syncTrayFrozenVisuals(pieces: TrayPiece[], newlyUnfrozen: number[] = []): void {
    for (let i = 0; i < 3; i++) {
      const tv = this.trayVisuals[i];
      const piece = pieces[i];
      if (!tv || !piece || piece.placed) continue;

      tv.piece = piece;
      if (tv.frozenApplied !== piece.frozen) {
        tv.frozenApplied = piece.frozen;
        const mat = piece.frozen
          ? this.frozenBlockMaterial
          : this.blockMaterials.get(piece.colorId)!;
        const cubes = tv.cubes;
        for (let c = 0; c < cubes.length; c++) {
          const cube = cubes[c];
          if (cube.visible) {
            cube.material = mat;
            cube.castShadow = !piece.frozen;
          }
        }
        tv.restPos.y = piece.frozen ? -0.02 : 0.02;
        if (this.activeDragSlot !== i) {
          tv.targetPos.copy(tv.restPos);
          tv.targetScale = piece.frozen ? tv.baseRestScale * 0.9 : tv.baseRestScale;
          if (newlyUnfrozen.length > 0 && newlyUnfrozen.includes(i)) {
            // Crisp unlock bounce so the player immediately notices the block unfroze
            tv.currentScale = tv.baseRestScale * 1.16;
          }
          tv.settled = false;
        }
        this.shadowsDirty = true;
        this.needsRender = true;
      }
    }
  }

  /**
   * Brief horizontal locked wiggle when the player attempts to drag a frozen tray block.
   */
  nudgeFrozenTrayPiece(slotIndex: number): void {
    const tv = this.trayVisuals[slotIndex];
    if (!tv || tv.piece.placed) return;
    tv.nudgeT = 1.0;
    tv.settled = false;
    this.needsRender = true;
  }

  hideTrayPiece(slotIndex: number): void {
    const tv = this.trayVisuals[slotIndex];
    if (tv) {
      tv.group.visible = false;
      this.trayVisuals[slotIndex] = null;
    }
    if (this.activeDragSlot === slotIndex) {
      this.activeDragSlot = null;
    }
    this.hideGhost();
    this.dragShadowMesh.visible = false;
    this.shadowsDirty = true;
    this.needsRender = true;
  }

  updateDragVisual(
    slotIndex: number,
    worldPos: THREE.Vector3,
    validOrigin: CellCoord | null,
    previewLines: { rows: number[]; cols: number[] } | null,
  ): void {
    const tv = this.trayVisuals[slotIndex];
    if (!tv) return;

    this.activeDragSlot = slotIndex;
    tv.settled = false;
    this.needsRender = true;

    // Smoothly track pointer with a subtle 15% magnetic settle toward the snapped cell center when valid
    if (validOrigin) {
      this.gridOriginCenterInto(validOrigin.r, validOrigin.c, tv.piece.shape, this.tmpSnapVec);
      tv.targetPos.set(
        worldPos.x + (this.tmpSnapVec.x - worldPos.x) * 0.15,
        DRAG_LIFT_Y,
        worldPos.z + (this.tmpSnapVec.z - worldPos.z) * 0.15,
      );
    } else {
      tv.targetPos.set(worldPos.x, DRAG_LIFT_Y, worldPos.z);
    }
    tv.targetScale = DRAG_SCALE;

    // Size & show soft contact shadow (position tracks tv.currentPos in update() so it never detaches)
    const span = Math.max(tv.piece.shape.rows, tv.piece.shape.cols);
    const shadowScale = 0.55 + span * 0.28;
    this.dragShadowMesh.scale.set(shadowScale, 1, shadowScale);
    this.dragShadowMesh.visible = true;

    if (validOrigin) {
      const willBlast =
        previewLines !== null && (previewLines.rows.length > 0 || previewLines.cols.length > 0);

      // Dirty-check: only update ghost & line highlight meshes when snapped cell or blast state changed
      if (
        !this.ghostVisible ||
        validOrigin.r !== this.lastGhostR ||
        validOrigin.c !== this.lastGhostC ||
        willBlast !== this.lastGhostBlast
      ) {
        this.ghostVisible = true;
        this.lastGhostR = validOrigin.r;
        this.lastGhostC = validOrigin.c;
        this.lastGhostBlast = willBlast;

        const ghostMat = willBlast ? this.ghostBlastMaterial : this.ghostMaterial;
        const cells = tv.piece.shape.cells;

        for (let i = 0; i < this.ghostMeshes.length; i++) {
          const gm = this.ghostMeshes[i];
          if (i < cells.length) {
            this.cellToWorldInto(validOrigin.r + cells[i].r, validOrigin.c + cells[i].c, this.tmpVec3);
            gm.position.set(this.tmpVec3.x, BOARD_FLOOR_Y + 0.02, this.tmpVec3.z);
            gm.material = ghostMat;
            gm.visible = true;
          } else {
            gm.visible = false;
          }
        }

        // Highlight full rows/columns that would blast on drop
        let hlIdx = 0;
        if (previewLines) {
          for (let i = 0; i < previewLines.rows.length; i++) {
            if (hlIdx >= this.lineHighlightMeshes.length) break;
            const m = this.lineHighlightMeshes[hlIdx++];
            this.cellToWorldInto(previewLines.rows[i], 3.5, this.tmpVec3);
            m.position.set(0, BOARD_FLOOR_Y + 0.54, this.tmpVec3.z);
            m.scale.set(8.05, 1, 0.96);
            m.visible = true;
          }
          for (let i = 0; i < previewLines.cols.length; i++) {
            if (hlIdx >= this.lineHighlightMeshes.length) break;
            const m = this.lineHighlightMeshes[hlIdx++];
            this.cellToWorldInto(3.5, previewLines.cols[i], this.tmpVec3);
            m.position.set(this.tmpVec3.x, BOARD_FLOOR_Y + 0.54, this.tmpVec3.z);
            m.scale.set(0.96, 1, 8.05);
            m.visible = true;
          }
        }
        for (let i = hlIdx; i < this.lineHighlightMeshes.length; i++) {
          this.lineHighlightMeshes[i].visible = false;
        }
      }
    } else if (this.ghostVisible) {
      this.hideGhost();
    }
  }

  returnTrayPiece(slotIndex: number): void {
    const tv = this.trayVisuals[slotIndex];
    if (tv) {
      tv.targetPos.copy(tv.restPos);
      tv.targetScale = tv.piece.frozen ? tv.baseRestScale * 0.9 : tv.baseRestScale;
      tv.settled = false;
    }
    if (this.activeDragSlot === slotIndex) {
      this.activeDragSlot = null;
    }
    this.hideGhost();
    this.dragShadowMesh.visible = false;
    this.needsRender = true;
  }

  hideGhost(): void {
    this.ghostVisible = false;
    this.lastGhostR = -999;
    this.lastGhostC = -999;
    this.lastGhostBlast = false;
    for (let i = 0; i < this.ghostMeshes.length; i++) {
      this.ghostMeshes[i].visible = false;
    }
    for (let i = 0; i < this.lineHighlightMeshes.length; i++) {
      this.lineHighlightMeshes[i].visible = false;
    }
    this.needsRender = true;
  }

  triggerCameraShake(intensity: number): void {
    this.shakeIntensity = Math.max(this.shakeIntensity, intensity);
    this.needsRender = true;
  }

  /**
   * Fixed, straight-on top-down camera framing so the top HUD, 8x8 carved board,
   * and bottom 3-slot tray always appear completely square and unrotated.
   */
  resize(): void {
    if (this.disposed) return;
    const vv = window.visualViewport;
    const width = Math.max(1, Math.round(vv ? vv.width : window.innerWidth));
    const height = Math.max(1, Math.round(vv ? vv.height : window.innerHeight));
    const targetDpr = Math.min(window.devicePixelRatio || 1, this.getDprCap());

    if (
      width === this.lastViewportW &&
      height === this.lastViewportH &&
      targetDpr === this.lastAppliedDpr
    ) {
      this.refreshCanvasRect();
      return;
    }

    this.lastViewportW = width;
    this.lastViewportH = height;
    this.lastAppliedDpr = targetDpr;
    this.renderer.setPixelRatio(targetDpr);

    const aspect = Math.max(0.35, width / height);

    this.renderer.setSize(width, height, false);
    this.camera.aspect = aspect;

    // Required world bounding box to frame:
    // Width: board is 9.2 wide (+0.9 margin each side -> ~10.8)
    // Depth: board top (-6.2) to tray bottom (+7.4) -> ~13.6 + top HUD space (~2.4) -> ~16.2
    const desiredWidth = 10.6;
    const desiredHeight = 16.2;

    const fovRad = THREE.MathUtils.degToRad(this.camera.fov);
    const distForHeight = desiredHeight / (2 * Math.tan(fovRad / 2));
    const distForWidth = desiredWidth / (2 * Math.tan(fovRad / 2) * aspect);
    const dist = Math.max(distForHeight, distForWidth);

    // Strictly straight-on top-down view (0° tilt, no camera rotation/orbit)
    this.cameraTarget.set(0, 0.1, 0.25);
    this.cameraBasePos.set(0, dist, this.cameraTarget.z);

    this.camera.up.set(0, 0, -1);
    this.camera.position.copy(this.cameraBasePos);
    this.camera.lookAt(this.cameraTarget);
    this.camera.updateProjectionMatrix();
    this.refreshCanvasRect();
    this.needsRender = true;
  }

  hasActiveAnimation(): boolean {
    if (this.bouncingIndices.length > 0) return true;
    if (this.activeDragSlot !== null) return true;
    if (this.shakeIntensity > 0.001) return true;
    if (this.vfx && this.vfx.hasActiveEffects()) return true;
    for (let i = 0; i < 3; i++) {
      const tv = this.trayVisuals[i];
      if (tv && !tv.settled) return true;
    }
    return false;
  }

  update(dt: number): void {
    if (this.disposed) return;

    // 1. Animate only currently-bouncing placed cubes (zero iteration when idle)
    if (this.bouncingIndices.length > 0) {
      let writeIdx = 0;
      for (let i = 0; i < this.bouncingIndices.length; i++) {
        const idx = this.bouncingIndices[i];
        if (!this.cellOccupied[idx]) continue;

        const nextT = Math.min(1, this.cellBounceT[idx] + dt * 5.2);
        this.cellBounceT[idx] = nextT;

        if (nextT >= 1) {
          this.writeBoardCellMatrix(idx, BOARD_FLOOR_Y, 1, 1);
        } else {
          const dropY = nextT < 0.28 ? (1 - nextT / 0.28) * 0.24 : 0;
          const squash =
            nextT >= 0.28
              ? 1 -
                Math.sin(((nextT - 0.28) / 0.72) * Math.PI * 1.5) *
                  Math.exp(-(nextT - 0.28) * 4.5) *
                  0.16
              : 1 + (1 - nextT / 0.28) * 0.06;
          const xzStretch = 1 + (1 - squash) * 0.35;
          this.writeBoardCellMatrix(idx, BOARD_FLOOR_Y + dropY, xzStretch, squash);
          this.bouncingIndices[writeIdx++] = idx;
        }
      }
      this.bouncingIndices.length = writeIdx;
      this.boardInstancedMesh.instanceMatrix.needsUpdate = true;
      this.shadowsDirty = true;
      this.needsRender = true;
    }

    // 2. Silky-smooth interpolation for tray & dragged pieces (crisp & responsive)
    const dragPosLerp = 1 - Math.exp(-38 * dt);
    const restPosLerp = 1 - Math.exp(-22 * dt);
    const scaleLerp = 1 - Math.exp(-26 * dt);

    for (let i = 0; i < 3; i++) {
      const tv = this.trayVisuals[i];
      if (!tv || tv.settled) continue;

      if (tv.spawnAnimT < 1) {
        tv.spawnAnimT = Math.min(1, tv.spawnAnimT + dt * 4.8);
      }

      let nudgeOffsetX = 0;
      if (tv.nudgeT > 0) {
        tv.nudgeT = Math.max(0, tv.nudgeT - dt * 4.2);
        nudgeOffsetX = Math.sin(tv.nudgeT * Math.PI * 5) * tv.nudgeT * 0.14;
      }

      const isDragged = this.activeDragSlot === i;
      const posLerp = isDragged ? dragPosLerp : restPosLerp;

      tv.currentPos.lerp(tv.targetPos, posLerp);
      tv.currentScale += (tv.targetScale - tv.currentScale) * scaleLerp;

      const posDistSq = tv.currentPos.distanceToSquared(tv.targetPos);
      const scaleDiff = Math.abs(tv.targetScale - tv.currentScale);
      if (!isDragged && tv.spawnAnimT >= 1 && tv.nudgeT <= 0 && posDistSq < 1e-5 && scaleDiff < 1e-4) {
        tv.currentPos.copy(tv.targetPos);
        tv.currentScale = tv.targetScale;
        tv.settled = true;
      }

      tv.group.position.set(tv.currentPos.x + nudgeOffsetX, tv.currentPos.y, tv.currentPos.z);
      tv.group.scale.setScalar(tv.currentScale);
      this.shadowsDirty = true;
      this.needsRender = true;

      if (isDragged && this.dragShadowMesh.visible) {
        this.dragShadowMesh.position.set(
          tv.currentPos.x + 0.22,
          BOARD_FLOOR_Y + 0.02,
          tv.currentPos.z + 0.24,
        );
      }
    }

    // 3. Damped camera micro-shake on wood shatter & thud
    if (this.shakeIntensity > 0.001) {
      this.shakeTime += dt * 42;
      const sx = Math.sin(this.shakeTime * 1.1) * this.shakeIntensity;
      const sz = Math.cos(this.shakeTime * 1.5) * this.shakeIntensity;
      this.camera.position.set(
        this.cameraBasePos.x + sx,
        this.cameraBasePos.y,
        this.cameraBasePos.z + sz,
      );
      this.shakeIntensity *= Math.exp(-12 * dt);
      if (this.shakeIntensity < 0.002) {
        this.shakeIntensity = 0;
        this.camera.position.copy(this.cameraBasePos);
      }
      this.needsRender = true;
    }

    // 4. Update blast particles (early-exits immediately when idle)
    if (this.vfx && this.vfx.hasActiveEffects()) {
      this.vfx.update(dt);
      this.needsRender = true;
    }
  }

  /**
   * Demand-driven render: skips redundant WebGL frames when the board, tray, camera, and VFX are completely idle,
   * dramatically reducing mobile GPU power consumption and thermal throttling while thinking between moves.
   * Returns true if a frame was rendered, false if skipped.
   */
  render(force = false): boolean {
    if (this.disposed) return false;
    if (!force && !this.needsRender && !this.shadowsDirty && !this.hasActiveAnimation()) {
      return false;
    }
    if (this.shadowsDirty) {
      this.renderer.shadowMap.needsUpdate = true;
      this.shadowsDirty = false;
    }
    this.needsRender = false;
    this.renderer.render(this.scene, this.camera);
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    if (this.vfx) {
      this.vfx.dispose();
    }
    if (this.envRenderTarget) {
      this.envRenderTarget.dispose();
      this.envRenderTarget = null;
    }
    this.scene.environment = null;

    for (let i = 0; i < this.loadedTextures.length; i++) {
      this.loadedTextures[i].dispose();
    }
    this.loadedTextures.length = 0;

    for (let i = 0; i < this.disposableGeometries.length; i++) {
      this.disposableGeometries[i].dispose();
    }
    this.disposableGeometries.length = 0;

    for (let i = 0; i < this.disposableMaterials.length; i++) {
      this.disposableMaterials[i].dispose();
    }
    this.disposableMaterials.length = 0;

    if (this.boardInstancedMesh) {
      this.boardInstancedMesh.dispose();
    }
    if (this.cellDecals) {
      this.cellDecals.dispose();
      this.cellDecals = null;
    }
    if (this.keyLight?.shadow?.map) {
      this.keyLight.shadow.map.dispose();
      this.keyLight.shadow.map = null;
    }

    this.blockMaterials.clear();
    this.traySlotGroups.length = 0;
    this.traySlotCubes.length = 0;
    this.trayVisualPool.fill(null);
    this.trayVisuals.fill(null);
    this.ghostMeshes.length = 0;
    this.lineHighlightMeshes.length = 0;
    this.bouncingIndices.length = 0;

    this.scene.clear();
    this.renderer.dispose();
  }
}

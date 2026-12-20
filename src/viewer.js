/**
 * viewer.js — the 3D scene. Owns three.js and nothing else owns it.
 *
 * The rest of the app talks to the viewer through a small surface:
 * load(), select(), setLayerVisible(), onSelect(). Keeping three.js behind
 * this boundary is what lets every other module be tested in plain Node.
 */

import * as THREE from '../vendor/three.module.js?v=3f024fb6fb3e';
import { GLTFLoader } from '../vendor/GLTFLoader.js?v=3f024fb6fb3e';
import { OrbitControls } from './controls.js?v=3f024fb6fb3e';
import { BONE_SURFACE_COLORS, COLORS, LAYERS, LIMITS, MODEL_FIT_UNITS, MUSCLE_SECTION_COLORS, PATHS, PEEL, RENDER } from './config.js?v=3f024fb6fb3e';
import { assertLooksLikeGLB, fetchLocal, verifyIntegrity } from './security.js?v=3f024fb6fb3e';
import { attachmentWeight, axialParameter, axialTaper, boneSurfaceKey, classifyLayer, findMuscleRecord, hiddenByIsolation, isPeeled, recordAliases, resolvesToContent, scaleChannels, selectionGroup, varyLightness, viewOffsetFor, fitDistance } from './anatomy.js?v=3f024fb6fb3e';

const TAP_MOVE_TOLERANCE_PX = 8; // beyond this, the gesture was a drag, not a tap

export class Viewer {
  constructor(container, muscleIndex) {
    this.muscleIndex = muscleIndex;
    this.selectable = [];
    this.selectedId = null;
    // Every structure id currently lit by the selection: one, or a left/right
    // pair in bilateral mode (2026-10-09). selectedId stays the one asked for.
    this.selectedIds = new Set();
    this.bilateral = false;
    this.layerVisibility = { skeleton: true, muscle: false, ligaments: false, nerves: false, vessels: false };
    this.populatedLayers = new Set();
    this._selectHandler = () => {};
    this._mainTransform = null;
    this._loader = new GLTFLoader();
    this._xray = false;
    // Depth view (2026-10-14): measured layer per muscle, and the chosen depth
    // (0 = off). See isPeeled() in anatomy.js.
    this.layerMap = null;
    this.peelDepth = 0;

    /**
     * Live-tunable appearance. Every default here mirrors config.js exactly,
     * so an app with no dev panel — or a panel nobody touches — renders
     * byte-identically to before this existed.
     *
     * These four settings are the three appearance changes made on 2026-08-01
     * that were reasoned about and rendered in Blender but never actually seen
     * in the app (see Next Up in CLAUDE.md), plus a tone control for the suture
     * colour, which is the specific value most in doubt. They live on the
     * viewer rather than in the panel because the viewer owns material state;
     * the panel only drives them.
     */
    this.tuning = {
      boneSurfaces: true,
      sutureTone: 1,
      shadeVariance: RENDER.muscleShadeVariance,
      roughnessSplit: true,
      attachmentTint: RENDER.attachmentTint,
      attachmentSpan: RENDER.attachmentSpan,
      attachmentTaperMax: RENDER.attachmentTaperMax,
    };

    // Reused scratch colours so retune() does not allocate per mesh per frame
    // while a slider is being dragged.
    this._tintBelly = new THREE.Color();
    this._tintEnd = new THREE.Color();

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(COLORS.background);

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
    // Anterior-facing default. In the model's RAW data, anterior is -Z
    // (PectoralisMajor sits at Z -79..-16, Trapezius at Z -4..+77 — confirmed
    // 2026-07-27), which is what an earlier pass this session used to put the
    // camera on the -Z side. That was wrong to leave standing alone: the
    // model needed a 180-degree corrective rotation for an unrelated bug (it
    // was rendering upside down — see the rotation.x note in _integrate()),
    // and rotating 180 degrees about X flips Z as a side effect, so anterior
    // is +Z after that fix, not -Z. Camera restored to the +Z side to match
    // (2026-07-31) — net result across both changes: right-side up, facing
    // anterior, on the +Z side, same convention the app started with.
    this.camera.position.set(0, 0.5, 9.5);

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    // Without tone mapping, any pixel whose lit colour exceeds 1.0 per
    // channel hard-clips to solid white with zero gradient left — that is
    // what "washed out, no detail" looks like, and the pale bone colour
    // pushed over that edge easily. ACES gives highlights a soft rolloff
    // instead, so a slightly-too-hot light dims gracefully rather than
    // blowing a surface out to a flat white. Added 2026-07-31 alongside the
    // lighting fix below, and kept as a standing safeguard against the same
    // mistake happening again from a future re-tune.
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    container.appendChild(this.renderer.domElement);

    // Lighting, corrected 2026-07-31, then sharpened further same day for
    // fine surface detail (skull sutures, bony landmarks). An earlier pass
    // this session tried to make lighting "softer and more even" by lifting
    // the ambient hemisphere and adding a third near-equal-strength light —
    // that made a whiteout worse, not better: several similar-strength
    // lights hitting a surface from different directions all at once floods
    // MORE of it into clipping territory (see the tone-mapping note above)
    // AND erases the light/shadow gradient that reveals curved surface
    // detail — "even" lighting taken too far reads as flat, not soft. Fixed
    // by going back to one dominant key light with low ambient.
    //
    // Second pass, same session: fine detail like suture lines needs more
    // than a single key light can rake — one light only catches grooves
    // that happen to face it, leaving grooves at other angles flat. Added a
    // second, lower cross light from a different azimuth so more grooves
    // catch a shadow from at least one direction, and pushed ambient down
    // further (hemisphere/fill/rim all reduced) so those shadows read as
    // genuinely dark rather than filled back in. Safe to push key brighter
    // than before for the same reason bone could go brighter: ACES tone
    // mapping rolls off highlights instead of clipping them.
    // Third pass, 2026-08-01: ambient pulled down again and the key pushed up,
    // to deepen the grooves between adjacent muscle bellies. Ambient light is
    // what fills a crevice back in, so lowering it is the most direct control
    // available for contact definition short of real ambient occlusion.
    // Fourth pass, 2026-10-14, after Jake's phone test: zoomed in under the
    // foot, the sole was nearly black. Every light above was fixed in world
    // space and aimed from above or the side, so any surface facing down (the
    // sole, the palm turned over, the underside of the jaw) got only the dark
    // hemisphere ground colour. Jake: "everything should be highlighted and
    // easy to see". Fix: the main light now rides on the camera (a headlight,
    // offset up and to the right so curved surfaces still shade), so whatever
    // you are looking at is lit from your side; the ground colour is lifted so
    // no face goes black; one fixed light from above keeps a consistent sense
    // of top. ACES (above) still rolls off highlights.
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8478, 0.55));
    const head = new THREE.DirectionalLight(0xffffff, 1.0);
    head.position.set(2.5, 3, 6);         // relative to the camera
    head.target.position.set(0, 0, -10);  // straight ahead of the camera
    this.camera.add(head);
    this.camera.add(head.target);
    this.scene.add(this.camera);
    const top = new THREE.DirectionalLight(0xffffff, 0.35);
    top.position.set(4, 8, 6);
    this.scene.add(top);
    const fill = new THREE.DirectionalLight(0xfff4e8, 0.2);
    fill.position.set(-3, -4, -6);
    this.scene.add(fill);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement, new THREE.Vector3(0, 0, 0));
    this.raycaster = new THREE.Raycaster();
    this._pointer = new THREE.Vector2();
    this._downAt = null;

    this.renderer.domElement.addEventListener('pointerdown', (e) => {
      // Only a plain primary press can begin a selection. Right/middle press
      // and shift-press are pan gestures (see controls.js), and a right-click
      // that happens not to move should not select whatever is under it.
      this._downAt = (e.button === 0 && !e.shiftKey)
        ? { x: e.clientX, y: e.clientY }
        : null;
    });
    this.renderer.domElement.addEventListener('pointerup', this._onPointerUp);
    window.addEventListener('resize', this.resize);
    // Rotation on iPhone (2026-11-14, Jake's phone test 8): Safari can fire
    // 'resize' while still reporting the old window size, which left the 3D
    // view portrait-sized in a landscape window. Size from the host element
    // (position: fixed; inset: 0), watch it directly, and re-measure a few
    // times after an orientation change once the browser has settled.
    const host = this.renderer.domElement.parentElement;
    if (host && typeof ResizeObserver === 'function') new ResizeObserver(() => this.resize()).observe(host);
    const settle = () => { for (const ms of [60, 250, 600]) setTimeout(this.resize, ms); };
    window.addEventListener('orientationchange', settle);
    window.visualViewport?.addEventListener('resize', this.resize);
    this._watchPixelRatio();

    this.resize();
    this._animate();
  }

  /** Register the callback fired when the user taps a structure. */
  onSelect(handler) {
    this._selectHandler = handler;
  }

  /**
   * Register a callback for taps on a landmark dot (a marker with a `key`),
   * or null to stop. Checked before the bone, by distance on screen, so a dot
   * on the edge of a bone or seen faintly through it can still be tapped
   * (2026-11-11).
   */
  onMarkerTap(handler) {
    this._markerHandler = handler;
  }

  /**
   * Key of the dot within `maxPx` of a screen point, or null. A dot in view
   * wins over one behind the bone, however close the hidden one is on screen;
   * a hidden dot answers only when no dot in view is near the tap (team
   * review 2026-11-12, A3: 28 front/back pairs sat inside the 18 px zone, so
   * a correct tap could be taken by the faint dot behind it).
   */
  _markerAt(clientX, clientY, maxPx = 18) {
    const group = this._markerGroup;
    if (!group || !group.parent) return null;
    const v = new THREE.Vector3();
    const near = [];
    for (const dot of group.children) {
      if (!dot.userData.key) continue;
      dot.getWorldPosition(v);
      v.project(this.camera);
      if (v.z > 1) continue;
      const x = (v.x + 1) / 2 * this._viewW();
      const y = (1 - v.y) / 2 * this._viewH();
      const d = Math.hypot(x - clientX, y - clientY);
      if (d <= maxPx) near.push({ d, dot });
    }
    if (!near.length) return null;
    near.sort((a, b) => a.d - b.d);
    const seen = near.find((c) => this._dotInView(c.dot));
    return (seen || near[0]).dot.userData.key;
  }

  /**
   * Is this dot on the side of the bone facing the camera, with no bone in
   * front of it? Two tests: its surface normal must not face away, and a ray
   * from the camera must not meet bone well before reaching it.
   */
  _dotInView(dot) {
    const p = dot.getWorldPosition(new THREE.Vector3());
    const cam = this.camera.position;
    const toCam = cam.clone().sub(p);
    const dist = toCam.length();
    if (!dist) return true;
    const n = dot.userData.normal;
    if (n && this._modelRoot) {
      const wn = new THREE.Vector3(n[0], n[1], n[2]).transformDirection(this._modelRoot.matrixWorld);
      if (wn.dot(toCam) / dist < -0.2) return false;
    }
    const scale = this._modelRoot ? this._modelRoot.scale.x : 1;
    const ray = new THREE.Raycaster(cam.clone(), toCam.clone().negate().normalize(), 0, dist);
    const hit = ray.intersectObjects(this.selectable, false).find((h) => h.object.visible);
    return !hit || hit.distance >= dist - 2 * scale; // within 2 mm of the dot = its own surface
  }

  /** Re-check the pixel ratio whenever it changes (matchMedia fires once per change, so re-arm). */
  _watchPixelRatio() {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    mq.addEventListener?.('change', () => { this.resize(); this._watchPixelRatio(); }, { once: true });
  }

  /** The size the canvas was last given (falls back to the window before the first resize). */
  _viewW() { return this._sizedAt ? this._sizedAt[0] : window.innerWidth; }
  _viewH() { return this._sizedAt ? this._sizedAt[1] : window.innerHeight; }

  resize = () => {
    const host = this.renderer.domElement.parentElement;
    const w = Math.round(host?.clientWidth || window.innerWidth);
    const h = Math.round(host?.clientHeight || window.innerHeight);
    if (!(w > 0 && h > 0)) return;
    // Moving the window between a 100% and a 150% screen, or browser zoom, changes the pixel
    // ratio without (always) changing the size (Microsoft Store beta, 2026-11-14, team review gfx).
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    if (ratio !== this.renderer.getPixelRatio()) { this.renderer.setPixelRatio(ratio); this._sizedAt = null; }
    if (this._sizedAt && this._sizedAt[0] === w && this._sizedAt[1] === h) return;
    this._sizedAt = [w, h];
    this.camera.aspect = w / h;
    this.renderer.setSize(w, h);
    this._applyViewOffset();
  };

  /**
   * Keep the selection in the part of the screen the detail card leaves
   * uncovered (2026-10-16, review N1). `inset` is the covered px on the
   * right (desktop card) and bottom (phone card); {} or zeros = none. The
   * offset eases toward the target in the render loop, roughly in step with
   * the card's .2s slide. Taps stay accurate: Raycaster.setFromCamera uses
   * the projection matrix, which includes the view offset.
   */
  setViewInset(inset = {}) {
    this._insetTarget = { right: Number(inset.right) || 0, bottom: Number(inset.bottom) || 0 };
  }

  _stepViewInset() {
    const target = this._insetTarget || { right: 0, bottom: 0 };
    const cur = this._inset || (this._inset = { right: 0, bottom: 0 });
    // Time-based easing (time constant 60 ms, ~0.2 s to settle) so the slide
    // takes the same time at 60 fps, on a slow phone, or under software GL -
    // a per-frame step was still sliding seconds later at low frame rates.
    const now = performance.now();
    const dt = this._insetAt ? Math.min(now - this._insetAt, 1000) : 16;
    this._insetAt = now;
    const k = 1 - Math.exp(-dt / 60);
    let moved = false;
    for (const key of ['right', 'bottom']) {
      const d = target[key] - cur[key];
      if (Math.abs(d) < 0.5) {
        if (cur[key] !== target[key]) { cur[key] = target[key]; moved = true; }
      } else {
        cur[key] += d * k;
        moved = true;
      }
    }
    if (moved) this._applyViewOffset();
  }

  _applyViewOffset() {
    const w = this._viewW();
    const h = this._viewH();
    const off = viewOffsetFor(w, h, this._inset || {});
    if (off) this.camera.setViewOffset(w, h, off.x, off.y, w, h);
    else this.camera.clearViewOffset();
    this.camera.updateProjectionMatrix();
  }

  _animate = () => {
    requestAnimationFrame(this._animate);
    this._stepViewInset();
    this._sizeMarkers();
    this.renderer.render(this.scene, this.camera);
  };

  /**
   * Keep landmark markers the same size on screen at any zoom (2026-11-04):
   * a fixed size in millimetres was a speck on a phone with the whole femur
   * in view, and would cover the bone when zoomed in.
   */
  _sizeMarkers() {
    const group = this._markerGroup;
    if (!group || !group.children.length || !group.parent) return;
    const rootScale = this._modelRoot ? this._modelRoot.scale.x : 1;
    const perPx = 2 * Math.tan((this.camera.fov * Math.PI) / 360) / this._viewH();
    const world = this._markerWorld || (this._markerWorld = new THREE.Vector3());
    for (const dot of group.children) {
      dot.getWorldPosition(world);
      const d = world.distanceTo(this.camera.position);
      dot.scale.setScalar((d * perPx * dot.userData.px) / rootScale);
    }
  }

  _onPointerUp = (event) => {
    const down = this._downAt;
    this._downAt = null;
    if (!down || this.controls.pinching) return;
    if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > TAP_MOVE_TOLERANCE_PX) return;
    if (this._markerHandler) {
      const key = this._markerAt(event.clientX, event.clientY);
      if (key) { this._markerHandler(key); return; }
    }

    this._pointer.x = (event.clientX / this._viewW()) * 2 - 1;
    this._pointer.y = -(event.clientY / this._viewH()) * 2 + 1;
    this.raycaster.setFromCamera(this._pointer, this.camera);

    // In a muscle Find-it round only muscles answer a tap, so a bone in front
    // no longer eats it (team review 2026-11-03: supinator could not be hit).
    const hit = this.raycaster
      .intersectObjects(this.selectable, false)
      .find((h) => h.object.visible && (!this.tapLayer || h.object.userData.layer === this.tapLayer));
    if (!hit) return;
    // Where on the mesh, in model space (the .glb's own coordinates), for
    // landmark answers. Every node has an identity transform, so the model
    // root's local space is the file's space.
    const local = this._modelRoot ? this._modelRoot.worldToLocal(hit.point.clone()) : hit.point;
    // Which way the tapped surface faces. Turned toward the camera rather than
    // trusting triangle winding: the left-side bones are mirrored copies whose
    // triangles wind the other way (see the 2026-10-14 X-ray fix). The model
    // root has no rotation, so a world direction is a model-space direction.
    let normal = null;
    if (hit.face) {
      const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
      if (n.dot(this.raycaster.ray.direction) > 0) n.negate();
      normal = [n.x, n.y, n.z];
    }
    // A detailed bone (2026-11-19) also reports which triangle was hit, so the
    // landmark AREA under the finger can be looked up (landmark_regions.json
    // indexes that file's vertices).
    const face = hit.object.userData.detail && hit.face ? [hit.face.a, hit.face.b, hit.face.c] : null;
    this._selectHandler(hit.object.userData.structureId, { point: [local.x, local.y, local.z], normal, face });
  };

  /**
   * Fetch and add a .glb.
   * @param {string} path
   * @param {object} options
   *   replace   - clear the scene first (the main skeleton does; add-ons do not)
   *   reuseMain - reuse the main model's transform instead of computing a new
   *               one. Used by skull_detail.glb, which was calibrated in
   *               Blender against the same frame as the main skeleton, so
   *               re-centring it on its own bounding box would misplace it.
   *   forceLayer - override layer classification for every mesh in the file
   */
  async load(path, options = {}) {
    const buffer = await fetchLocal(path, { as: 'buffer', timeoutMs: LIMITS.fetchTimeoutMs, onProgress: options.onProgress });
    assertLooksLikeGLB(buffer, LIMITS.modelBytes);
    const gltf = await this._loader.parseAsync(buffer, '');
    return this._integrate(gltf.scene, options);
  }

  /** Same as load(), for a file the user drops in or picks. */
  async loadFromBuffer(buffer, options = {}) {
    assertLooksLikeGLB(buffer, LIMITS.modelBytes);
    const gltf = await this._loader.parseAsync(buffer, '');
    return this._integrate(gltf.scene, options);
  }

  _integrate(root, { replace = false, reuseMain = false, forceLayer = null, detail = false } = {}) {
    if (replace) {
      for (const mesh of this.selectable) mesh.parent?.remove(mesh);
      this.selectable = [];
      this.populatedLayers.clear();
      this.selectedId = null;
      this.selectedIds = new Set();
      if (this._modelRoot) this.scene.remove(this._modelRoot);
      this._modelRoot = null;
    }

    // NOTE (2026-08-01): there used to be a `root.rotation.x = Math.PI` here,
    // compensating for skeleton_v2.glb's raw geometry being vertically
    // inverted. That is gone because the source is fixed rather than patched.
    //
    // The root cause was never in this file: the whole Blender scene had been
    // assembled in BodyParts3D's Y-up convention INSIDE Blender, which is
    // Z-up, with the head toward -Y — and was then exported without the Y-up
    // conversion, so the .glb inherited Blender's raw axes verbatim and its
    // "up" axis ran head-DOWN. The scene has been rotated -90 degrees about X
    // into proper Blender Z-up and re-exported with export_yup=True; the model
    // now arrives right way up, anterior toward +Z, which is the side the
    // camera above sits on. See (C) export_skeleton_v2_to_glb.py, which
    // asserts both of those before it will write a file.

    if (reuseMain && this._mainTransform) {
      const { scale, center } = this._mainTransform;
      root.scale.setScalar(scale);
      root.position.set(-center.x * scale, -center.y * scale, -center.z * scale);
    } else {
      const box = new THREE.Box3().setFromObject(root);
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const scale = MODEL_FIT_UNITS / (Math.max(size.x, size.y, size.z) || 1);
      root.scale.setScalar(scale);
      root.position.set(-center.x * scale, -center.y * scale, -center.z * scale);
      if (replace) this._mainTransform = { scale, center: center.clone() };
    }

    this.scene.add(root);
    if (replace) this._modelRoot = root;

    const added = [];
    root.traverse((object) => {
      if (!object.isMesh) return;
      // Read the exporter's material name BEFORE cloning — it identifies what
      // kind of surface this slot is (bone vs suture vs cartilage vs enamel),
      // which is the only place that distinction survives from Z-Anatomy.
      const materialName = (Array.isArray(object.material) ? object.material[0] : object.material)?.name || '';
      // Clone materials so highlighting one mesh cannot recolour every mesh
      // that happens to share a material instance from the exporter.
      object.material = Array.isArray(object.material)
        ? object.material.map((m) => m.clone())
        : object.material.clone();
      const material = Array.isArray(object.material) ? object.material[0] : object.material;

      const id = this._structureIdFor(object);
      object.userData.structureId = id;
      // A detailed copy of a bone already in the scene (2026-11-19): hidden
      // until a landmark round turns it on in place of the main model's mesh.
      if (detail) object.userData.detail = true;
      const layer = forceLayer || classifyLayer(id, this.muscleIndex);
      object.userData.layer = layer;
      // Kept because retune() has to recompute this mesh's colour later, and
      // by then the material has been cloned and its name is no longer a
      // reliable record of which Z-Anatomy surface slot it came from.
      object.userData.materialName = materialName;
      object.userData.baseColor = this._baseColorFor(layer, id, materialName);
      if (material?.color) material.color.setHex(object.userData.baseColor);
      // All 22 Z-Anatomy materials used to export with emissiveFactor [1,1,1]
      // — full-white, unlit, ADDITIVE on top of everything else, i.e. glow
      // that no amount of scene-light or material.color tuning can override.
      // Found 2026-07-31 chasing why a bone-colour change wasn't landing; it
      // came from Z-Anatomy's own shader node groups, which the glTF exporter
      // can't interpret, and not from anything we wrote (the 130 BodyParts3D
      // muscle materials were always clean).
      //
      // The export now strips it at source (2026-08-01), so this line is no
      // longer doing any work on the shipping model. Kept anyway: the app
      // drives appearance entirely from material.color and scene lights, so
      // nothing should ever emit its own light regardless of what a future
      // export or a hand-supplied .glb happens to carry.
      if (material?.emissive) material.emissive.setRGB(0, 0, 0);
      // Finish is now per tissue rather than one value for everything
      // (2026-08-01). Fully matte leaves zero specular response, which
      // flattens exactly the relief that tells one muscle belly from the next;
      // muscle therefore gets a distinctly glossier finish than bone, which
      // stays matte because dry bone is. See RENDER in config.js.
      this._applyFinish(object);
      this.populatedLayers.add(layer);
      this.selectable.push(object);
      added.push(id);
    });

    this._applyVisibility();
    // retune() rather than _applyMaterialState(): it recomputes colour, finish
    // and attachment tint from current settings, so a model loaded after the
    // tuning has been changed arrives looking like everything already in the
    // scene instead of at config defaults.
    this.retune();
    return added;
  }

  /**
   * Which structure a mesh belongs to.
   *
   * A mesh's own name is not dependable. three.js only keeps the glTF NODE
   * name when a mesh has exactly one material slot; with more than one it
   * builds a Group holding the node name and gives every child the Blender
   * mesh-datablock name instead. Those datablocks were never renamed when the
   * objects were, so they are still `Parietal_bone.r` (sanitised by the loader
   * to `Parietal_boner`) and the raw BodyParts3D ids like `FJ1478`.
   *
   * 241 of skeleton_v2.glb's 365 structures are multi-slot, because Z-Anatomy
   * models sutures, cartilage and dentine as separate materials. So before
   * this walk existed, 550 of the app's 674 meshes carried a name that matched
   * nothing: 231 of 238 bones were completely untappable, and 10 multi-part
   * muscles fell through classifyLayer()'s default into the skeleton layer,
   * rendering bone-coloured and ignoring the muscle toggle. Found 2026-08-01.
   *
   * Walking to the nearest ancestor that names real content is also just the
   * correct reading of glTF: the NODE is the structure, and primitives are an
   * implementation detail of how its surface is split across materials. That
   * makes this the right behaviour even after the .blend's mesh datablocks are
   * renamed to match their objects — it stops being load-bearing, not wrong.
   */
  _structureIdFor(object) {
    for (let node = object; node && !node.isScene; node = node.parent) {
      if (node.name && resolvesToContent(node.name, this.muscleIndex)) return node.name;
    }
    return object.name || 'structure';
  }

  /**
   * The colour a mesh should render at before any selection/x-ray state is
   * applied. Muscles are coloured per anatomical section (see
   * MUSCLE_SECTION_COLORS in config.js) so neighbouring muscles don't blend
   * into one flat red mass; everything else uses its layer's colour. This
   * overrides whatever flat colour the exporter baked into the .glb — config.js
   * is the single place colours are controlled, per its own header comment.
   *
   * Bone is the one exception to "one colour per layer": the .glb's material
   * name says whether a given slot is bone, suture, articular cartilage or
   * enamel, so that gets honoured (BONE_SURFACE_COLORS in config.js). This is
   * what makes sutures legible without screen-space ambient occlusion — see
   * the note on BONE_SURFACE_COLORS.
   */
  _baseColorFor(layer, id, materialName = '') {
    if (layer === 'muscle') {
      const record = this.muscleIndex && findMuscleRecord(this.muscleIndex, id);
      const section = record?.record?.section;
      const base = (section && MUSCLE_SECTION_COLORS[section]) ?? COLORS.muscle;
      // Keyed on the RECORD's name, not the mesh id, so a left and right
      // Soleus get the same shade rather than drifting apart.
      const key = record?.record?.name ?? id;
      return varyLightness(base, key, this.tuning.shadeVariance);
    }
    if (layer === 'skeleton') {
      // tuning.boneSurfaces off === the pre-2026-08-01 behaviour, where every
      // slot was flattened to one bone colour. That is what the suture change
      // is being compared against, so it has to be reachable exactly.
      if (!this.tuning.boneSurfaces) return COLORS.bone;
      const surface = boneSurfaceKey(materialName);
      const hex = BONE_SURFACE_COLORS[surface];
      if (hex == null) return COLORS.bone;
      return surface === 'suture' ? scaleChannels(hex, this.tuning.sutureTone) : hex;
    }
    const layerDef = LAYERS.find((l) => l.id === layer);
    return layerDef ? parseInt(layerDef.color.slice(1), 16) : COLORS.bone;
  }

  /**
   * Surface finish for one mesh, from current tuning.
   *
   * Every material slot is set, not just the first. In practice GLTFLoader
   * gives each glTF primitive its own single-material mesh, so the array case
   * does not arise on this model — but _baseColorFor above reads material[0]'s
   * name to decide what kind of surface this is, and silently finishing only
   * slot 0 while colouring from slot 0 would be a quiet inconsistency waiting
   * for a future export that does group primitives.
   */
  _applyFinish(mesh) {
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const isMuscle = mesh.userData.layer === 'muscle';
    const split = this.tuning.roughnessSplit;
    for (const material of materials) {
      if (!material) continue;
      if ('roughness' in material) {
        material.roughness = split
          ? (isMuscle ? RENDER.muscleRoughness : RENDER.boneRoughness)
          : RENDER.flatRoughness;
      }
      if ('metalness' in material) {
        material.metalness = split
          ? (isMuscle ? RENDER.muscleMetalness : RENDER.boneMetalness)
          : RENDER.flatMetalness;
      }
    }
  }

  /**
   * Change appearance settings and repaint everything already in the scene,
   * without reloading the model. Merges the given keys into this.tuning and
   * returns the result.
   *
   * This exists because three appearance decisions were shipped on 2026-08-01
   * having only been reasoned about — and the previous attempt to judge that
   * class of change cost most of a session to "I changed a number, does it look
   * different now?" (see the 2026-07-31 debugging note in CLAUDE.md). Being
   * able to flip a setting and see the answer immediately is the difference
   * between a judgement call and a guess.
   */
  retune(changes = {}) {
    Object.assign(this.tuning, changes);
    for (const mesh of this.selectable) {
      const tinted = this._applyAttachmentTint(mesh);
      mesh.userData.tinted = tinted;
      // A tinted muscle takes the ATTACHMENT colour as its material colour and
      // is darkened back to its own section colour by vertex colours — vertex
      // colours multiply, so they can only darken, which is why the pale end
      // has to be the base rather than the target.
      mesh.userData.baseColor = tinted && !mesh.userData.detail
        ? COLORS.attachment
        : this._baseColorFor(
            mesh.userData.layer,
            mesh.userData.structureId,
            mesh.userData.materialName || ''
          );
      this._applyFinish(mesh);
    }
    this._applyMaterialState();
    return { ...this.tuning };
  }

  /**
   * Write (or clear) the per-vertex attachment gradient for one mesh.
   * Returns true if the mesh ended up tinted.
   *
   * The axial parameter is computed once per mesh and cached, because it only
   * depends on geometry — dragging the strength or span slider rebuilds the
   * colour buffer from the cache rather than re-deriving the axis, which is
   * what keeps the slider usable across 253 muscle meshes.
   */
  _applyAttachmentTint(mesh) {
    const strength = this.tuning.attachmentTint;
    const wanted = mesh.userData.layer === 'muscle' && strength > 0;
    const geometry = mesh.geometry;
    // Detailed bones carry landmark-area colours instead (paintRegions); keep
    // them through a retune.
    if (mesh.userData.detail) return Boolean(geometry?.getAttribute?.('color'));
    const position = geometry?.getAttribute?.('position');

    if (!wanted || !position || position.itemSize !== 3) {
      if (geometry?.getAttribute?.('color')) geometry.deleteAttribute('color');
      return false;
    }

    let axial = mesh.userData.axialT;
    if (!axial || axial.length !== position.count) {
      axial = axialParameter(position.array);
      mesh.userData.axialT = axial;
      mesh.userData.axialTaper = undefined;
    }

    // The taper gate. A muscle that does not narrow into the end being paled
    // has nothing for that pale to be the tendon of, and reads as a bleached
    // patch instead — 47 of 126 muscles, measured 2026-08-31. Cached alongside
    // the axial parameter and invalidated with it, since both depend only on
    // geometry; the span it is measured over is the shipped one, so that
    // dragging the span slider cannot change which muscles are eligible
    // mid-comparison.
    if (mesh.userData.axialTaper === undefined) {
      mesh.userData.axialTaper = axialTaper(position.array, axial, RENDER.attachmentSpan);
    }
    if (mesh.userData.axialTaper > this.tuning.attachmentTaperMax) {
      if (geometry.getAttribute('color')) geometry.deleteAttribute('color');
      return false;
    }

    // The belly multiplier is the ratio of the two colours in LINEAR space, not
    // sRGB: three.js converts material.color from sRGB but takes vertex colours
    // as linear already, so an sRGB ratio here would land the belly visibly off
    // its section colour. THREE.Color does the conversion for us.
    this._tintEnd.setHex(COLORS.attachment);
    this._tintBelly.setHex(
      this._baseColorFor(mesh.userData.layer, mesh.userData.structureId, '')
    );
    const ratio = [
      Math.min(1, this._tintEnd.r > 0 ? this._tintBelly.r / this._tintEnd.r : 1),
      Math.min(1, this._tintEnd.g > 0 ? this._tintBelly.g / this._tintEnd.g : 1),
      Math.min(1, this._tintEnd.b > 0 ? this._tintBelly.b / this._tintEnd.b : 1),
    ];

    let attribute = geometry.getAttribute('color');
    if (!attribute || attribute.count !== position.count) {
      attribute = new THREE.BufferAttribute(new Float32Array(position.count * 3), 3);
      geometry.setAttribute('color', attribute);
    }

    const array = attribute.array;
    const span = this.tuning.attachmentSpan;
    for (let i = 0; i < axial.length; i++) {
      const w = attachmentWeight(axial[i], span) * strength;
      array[i * 3] = ratio[0] + (1 - ratio[0]) * w;
      array[i * 3 + 1] = ratio[1] + (1 - ratio[1]) * w;
      array[i * 3 + 2] = ratio[2] + (1 - ratio[2]) * w;
    }
    attribute.needsUpdate = true;
    return true;
  }

  _applyVisibility() {
    // Muscle isolation (2026-10-16): a muscle selection hides every other
    // muscle. Decided per mesh by hiddenByIsolation() in anatomy.js.
    const selectionHasMuscle = this.selectable.some(
      (m) => m.userData.layer === 'muscle' && this.selectedIds.has(m.userData.structureId));
    for (const mesh of this.selectable) {
      const layerOn = this.layerVisibility[mesh.userData.layer] !== false;
      const peeled = mesh.userData.layer === 'muscle'
        && isPeeled(mesh.userData.structureId, this.layerMap, this.peelDepth, PEEL.side);
      const isolated = hiddenByIsolation(
        mesh.userData.layer, this.selectedIds.has(mesh.userData.structureId), selectionHasMuscle);
      // Study scope (2026-11-02): during a muscle Find-it round only the
      // region's muscles are shown, so the user taps among the right set.
      // Landmark rounds (2026-11-04) scope the skeleton instead: only the
      // bone card's bones are shown.
      // Hand and foot rounds (2026-11-13) scope every layer ('all'): only that
      // hand's or foot's muscles and bones are drawn.
      const scopeLayer = this.studyScopeLayer || 'muscle';
      const outOfScope = this.studyScope && (scopeLayer === 'all' || mesh.userData.layer === scopeLayer)
        && !this.studyScope.has(mesh.userData.structureId);
      // Detailed bones (2026-11-19): shown only while a landmark round uses
      // them, and then the main model's copy of that bone is hidden.
      const detailOn = this._detailIds ? this._detailIds.has(mesh.userData.structureId) : false;
      const swapped = mesh.userData.detail ? !detailOn : detailOn;
      mesh.visible = layerOn && !peeled && !isolated && !outOfScope && !swapped;
    }
  }

  /**
   * Fetch a .glb of detailed bones (2026-11-19) - copies of bones already in
   * the scene, in the main model's frame - and keep them hidden until
   * setDetail() asks for them. Returns { id: vertexCount } per mesh.
   */
  async loadDetail(path, sha256 = null) {
    const before = new Set(this.selectable);
    const buffer = await fetchLocal(path, { as: 'buffer', timeoutMs: LIMITS.fetchTimeoutMs });
    assertLooksLikeGLB(buffer, LIMITS.modelBytes);
    // The areas file records the hash of the build it was made for (team
    // review 2026-11-28): refuse any other build before anything is added.
    if (sha256) await verifyIntegrity(buffer, sha256, path);
    const gltf = await this._loader.parseAsync(buffer, '');
    this._integrate(gltf.scene, { reuseMain: true, forceLayer: 'skeleton', detail: true });
    // Box3.expandByObject() reads each mesh's matrixWorld without updating its
    // parents, so a file added since the last frame would be framed in raw
    // model units (found 2026-11-19: the first atlas/axis round opened zoomed
    // far out). Bring the new root's matrices up to date now.
    this.scene.updateMatrixWorld(true);
    const counts = {};
    const added = [];
    for (const mesh of this.selectable) {
      if (before.has(mesh) || !mesh.userData.detail) continue;
      added.push(mesh);
      counts[mesh.userData.structureId] = mesh.geometry.getAttribute('position').count;
    }
    if (!this._detailByPath) this._detailByPath = new Map();
    this._detailByPath.set(path, added);
    return counts;
  }

  /**
   * Remove a detailed file's meshes again (its areas failed validation), so a
   * rejected file never stays tappable or doubles up on a later load (team
   * review 2026-11-28).
   */
  dropDetail(path) {
    const meshes = this._detailByPath?.get(path) || [];
    this._detailByPath?.delete(path);
    if (!meshes.length) return;
    const gone = new Set(meshes);
    this.selectable = this.selectable.filter((m) => !gone.has(m));
    for (const mesh of meshes) {
      mesh.parent?.remove(mesh);
      mesh.geometry?.dispose();
      for (const m of [].concat(mesh.material || [])) m.dispose?.();
    }
  }

  /** Is there a detailed copy of every one of these ids? */
  hasDetail(ids) {
    const have = new Set(this.selectable.filter((m) => m.userData.detail).map((m) => m.userData.structureId));
    return ids.length > 0 && ids.every((id) => have.has(id));
  }

  /** Show the detailed copies of these ids in place of the main model's (null = none). */
  setDetail(ids) {
    this._detailIds = ids && ids.length ? new Set(ids) : null;
    if (!this._detailIds) this.paintRegions([]);
    this._applyVisibility();
  }

  /**
   * Colour landmark areas on the detailed bones (2026-11-19, Jake: highlights
   * on the bone instead of dots). `areas` is [{ id, vertices, hex }]; an empty
   * list clears every area. Vertex colours multiply the material colour, so
   * each painted vertex gets (wanted / bone colour) per channel, in linear
   * space - values above 1 are fine in a float attribute - and every other
   * vertex gets 1, which leaves the bone exactly its usual colour.
   */
  paintRegions(areas) {
    const byId = new Map();
    for (const a of areas || []) {
      if (!byId.has(a.id)) byId.set(a.id, []);
      byId.get(a.id).push(a);
    }
    const want = new THREE.Color();
    const base = new THREE.Color();
    for (const mesh of this.selectable) {
      if (!mesh.userData.detail) continue;
      const list = byId.get(mesh.userData.structureId) || [];
      const geometry = mesh.geometry;
      const n = geometry.getAttribute('position').count;
      if (!list.length) {
        if (geometry.getAttribute('color')) geometry.deleteAttribute('color');
        mesh.userData.tinted = false;
        continue;
      }
      let attribute = geometry.getAttribute('color');
      if (!attribute || attribute.count !== n) {
        attribute = new THREE.BufferAttribute(new Float32Array(n * 3), 3);
        geometry.setAttribute('color', attribute);
      }
      const array = attribute.array;
      array.fill(1);
      base.setHex(mesh.userData.baseColor);
      for (const a of list) {
        want.setHex(a.hex);
        const r = base.r > 0 ? want.r / base.r : 1;
        const g = base.g > 0 ? want.g / base.g : 1;
        const b = base.b > 0 ? want.b / base.b : 1;
        for (const v of a.vertices) {
          if (v < 0 || v >= n) continue;
          array[v * 3] = r; array[v * 3 + 1] = g; array[v * 3 + 2] = b;
        }
      }
      attribute.needsUpdate = true;
      // _applyMaterialState() turns vertex colours on for "tinted" meshes.
      mesh.userData.tinted = true;
    }
    this._applyMaterialState();
  }

  /** Study rounds: only meshes of this layer answer a tap ('muscle'), or null for any. */
  setTapLayer(layer) {
    this.tapLayer = layer || null;
  }

  /** Study rounds: show only these ids of `layer` (muscle by default), or null for all. */
  setStudyScope(ids, layer = 'muscle') {
    this.studyScope = ids ? new Set(ids) : null;
    this.studyScopeLayer = layer;
    this._applyVisibility();
  }

  /**
   * Landmark markers (2026-11-04). `markers` is [{ point: [x, y, z], kind }]
   * in model space (the .glb's own coordinates, about 1 mm per unit); kind is
   * 'target' (asked / correct spot), 'tap' (where the user tapped) or 'miss'.
   * Drawn on top of the bone so they show from any angle. [] clears them.
   */
  setMarkers(markers = []) {
    if (!this._markerGroup) {
      this._markerGroup = new THREE.Group();
      this._markerGeometry = new THREE.SphereGeometry(1, 20, 14);
      this._markerMaterials = {
        target: new THREE.MeshBasicMaterial({ color: 0x22d3ee, depthTest: false, transparent: true, opacity: 0.95 }),
        tap: new THREE.MeshBasicMaterial({ color: 0xf97316, depthTest: false, transparent: true, opacity: 0.95 }),
        miss: new THREE.MeshBasicMaterial({ color: 0xfacc15, depthTest: false, transparent: true, opacity: 0.95 }),
        // The card's other landmarks, shown softly on an isolated bone (2026-11-11).
        soft: new THREE.MeshBasicMaterial({ color: 0x64748b, depthTest: false, transparent: true, opacity: 0.95 }),
      };
      // Each dot is drawn twice: solid where it is in view, faint where bone
      // is in front of it, so a landmark on the back of a bone does not look
      // as if it were on the front.
      for (const key of Object.keys(this._markerMaterials)) {
        const solid = this._markerMaterials[key];
        solid.depthTest = true;
        solid.transparent = false;
        const faint = solid.clone();
        faint.depthTest = false;
        faint.depthWrite = false;
        faint.transparent = true;
        faint.opacity = key === 'soft' ? 0.12 : 0.28;
        this._markerMaterials[key] = { solid, faint };
      }
    }
    const group = this._markerGroup;
    if (this._modelRoot && group.parent !== this._modelRoot) this._modelRoot.add(group);
    group.clear();
    for (const m of markers) {
      if (!Array.isArray(m.point) || m.point.length !== 3 || !m.point.every(Number.isFinite)) continue;
      const mats = this._markerMaterials[m.kind] || this._markerMaterials.target;
      const dot = new THREE.Group();
      const faint = new THREE.Mesh(this._markerGeometry, mats.faint);
      faint.renderOrder = 10;
      const solid = new THREE.Mesh(this._markerGeometry, mats.solid);
      solid.renderOrder = 11;
      dot.add(faint, solid);
      dot.position.set(m.point[0], m.point[1], m.point[2]);
      if (m.key) dot.userData.key = m.key;
      if (Array.isArray(m.normal) && m.normal.length === 3) dot.userData.normal = m.normal;
      dot.userData.px = m.kind === 'tap' ? 7 : m.kind === 'soft' ? 6 : 9; // radius in screen pixels, kept by _sizeMarkers()
      group.add(dot);
    }
  }

  /** Frame model-space points (a landmark) with `pad` model units around them. */
  framePoints(points, pad = 60) {
    if (!this._modelRoot || !points.length) return false;
    const box = new THREE.Box3();
    for (const p of points) box.expandByPoint(this._modelRoot.localToWorld(new THREE.Vector3(p[0], p[1], p[2])));
    box.expandByScalar(pad * this._modelRoot.scale.x);
    const size = box.getSize(new THREE.Vector3());
    this.controls.target.copy(box.getCenter(new THREE.Vector3()));
    const fit = fitDistance(size, this.camera.fov, this._viewW(), this._viewH(), this._insetTarget || {});
    this.controls.radius = Math.min(Math.max(fit, 0.5), 12);
    this.controls.update();
    return true;
  }

  /**
   * Light exactly these structure ids (e.g. both sides of a study answer),
   * dimming the rest as select() does. Pass an empty list to clear.
   */
  selectIds(ids) {
    this.selectedId = null;
    this.selectedIds = new Set(ids || []);
    this._applyVisibility();
    this._applyMaterialState();
    return this.selectedIds;
  }

  /**
   * Largest dimension of these structures, in model units (about mm), or null.
   * Used to frame a landmark closer on a small bone (patella, a vertebra)
   * than on a long one (2026-11-11).
   */
  idsExtent(ids) {
    if (!this._modelRoot) return null;
    const wanted = new Set(ids);
    const box = new THREE.Box3();
    let any = false;
    for (const m of this.selectable) if (wanted.has(m.userData.structureId)) { box.expandByObject(m); any = true; }
    if (!any) return null;
    const size = box.getSize(new THREE.Vector3());
    return Math.max(size.x, size.y, size.z) / this._modelRoot.scale.x;
  }

  /**
   * Isolate one bone for a landmark round (2026-11-11, Jake): orbit, zoom and
   * pan are limited to it, and the camera fits it. The caller hides every
   * other mesh (setStudyScope). Pass null to go back to whole-body limits.
   */
  isolate(ids, { minFraction = 0.25 } = {}) {
    if (!ids) { this.controls.clearBounds(); this._setClip(0.1, 100); return false; }
    this.scene.updateMatrixWorld(true);
    const wanted = new Set(ids);
    const box = new THREE.Box3();
    for (const m of this.selectable) if (wanted.has(m.userData.structureId)) box.expandByObject(m);
    if (box.isEmpty()) return false;
    const size = box.getSize(new THREE.Vector3());
    const ext = Math.max(size.x, size.y, size.z);
    const centre = box.getCenter(new THREE.Vector3());
    const fit = fitDistance(size, this.camera.fov, this._viewW(), this._viewH(), this._insetTarget || {});
    const home = Math.max(fit, ext * 1.2);
    // Closest zoom as a share of the object's size: a quarter for one bone; a
    // whole hand or foot passes less, so a phalanx can fill the screen.
    const minRadius = Math.max(0.03, ext * minFraction);
    const maxRadius = Math.min(24, Math.max(home * 4, 1));
    this.controls.setBounds({ home: centre, homeRadius: home, minRadius, maxRadius, maxPan: ext * 0.9 });
    // A small bone zoomed right in (patella, a vertebra) came closer than the
    // fixed 0.1 near plane and was cut open (team review 2026-11-12, B4).
    this._setClip(Math.max(0.005, minRadius * 0.2), Math.max(maxRadius * 4, 10));
    this.controls.target.copy(centre);
    this.controls.radius = home;
    this.controls.update();
    return true;
  }

  /** Set the camera's near and far planes (model fitted to 7 units; defaults 0.1 / 100). */
  _setClip(near, far) {
    if (this.camera.near === near && this.camera.far === far) return;
    this.camera.near = near;
    this.camera.far = far;
    this.camera.updateProjectionMatrix();
  }

  /**
   * Zoom to a landmark area on a detailed bone (2026-11-25, femur: on a long
   * bone the whole-bone view left small areas as specks on a phone). Distance
   * from the area's own size - about 3.5 times it, never closer than about
   * 70 mm or a quarter of the bone in view (so a long bone keeps enough
   * around the area to tell where it is), never further out than the
   * whole-bone view. Long bones only.
   */
  zoomToArea(id, vertices) {
    const mesh = this.selectable.find((m) => m.userData.detail && m.userData.structureId === id);
    if (!mesh || !this._modelRoot || !vertices?.length) return false;
    mesh.updateMatrixWorld(true);
    const pos = mesh.geometry.getAttribute('position');
    const box = new THREE.Box3();
    const p = new THREE.Vector3();
    for (const i of vertices) box.expandByPoint(p.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld));
    const size = box.getSize(new THREE.Vector3());
    const ext = Math.max(size.x, size.y, size.z);
    const mm = this._modelRoot.scale.x;
    const bone = new THREE.Box3().setFromObject(mesh).getSize(new THREE.Vector3());
    const boneExt = Math.max(bone.x, bone.y, bone.z);
    // Only long bones (over 200 mm): the short ones (atlas/axis, clavicle, scapula) already read well
    // in the whole-bone view, which Jake approved on his phone, and zooming the atlas in hid facets.
    if (boneExt < 200 * mm) return false;
    const want = Math.max(ext * 3.5, 70 * mm, boneExt * 0.28, this.controls.minRadius);
    this.controls.radius = Math.min(want, this.controls.homeRadius);
    this.controls.update();
    return true;
  }

  /** Orbit around a model-space point (a landmark) without changing the zoom. */
  orbitAround(point) {
    if (!this._modelRoot) return;
    this.controls.target.copy(this._modelRoot.localToWorld(new THREE.Vector3(point[0], point[1], point[2])));
    this.controls.update();
  }

  /** Turn the camera to look at the target from a model-space direction (a landmark's surface normal). */
  lookFromModel(normal) {
    if (!this._modelRoot || !Array.isArray(normal)) return;
    this._modelRoot.updateMatrixWorld();
    const dir = new THREE.Vector3(normal[0], normal[1], normal[2]).transformDirection(this._modelRoot.matrixWorld);
    this.controls.lookFrom(dir);
  }

  /** Frame every visible mesh of these ids (a study region). Returns false if none. */
  frameIds(ids) {
    const wanted = new Set(ids);
    const meshes = this.selectable.filter((m) => wanted.has(m.userData.structureId) && m.visible);
    if (!meshes.length) return false;
    const box = new THREE.Box3();
    for (const mesh of meshes) box.expandByObject(mesh);
    if (box.isEmpty()) return false;
    const size = box.getSize(new THREE.Vector3());
    this.controls.target.copy(box.getCenter(new THREE.Vector3()));
    const fit = fitDistance(size, this.camera.fov, this._viewW(), this._viewH(), this._insetTarget || {});
    const floor = this.controls.bounded ? this.controls.minRadius : 1.6;
    this.controls.radius = Math.min(Math.max(Math.max(size.x, size.y, size.z) * 1.6, fit, floor), this.controls.maxRadius);
    this.controls.update();
    return true;
  }

  /** Install the measured layers (Map from parseLayerMap). */
  setLayerMap(map) {
    this.layerMap = map || null;
    this._applyVisibility();
  }

  /** 0 = off; n >= 2 = on the peeled side, hide muscles shallower than n. */
  setPeelDepth(depth) {
    this.peelDepth = Number.isInteger(depth) && depth >= 2 ? depth : 0;
    this._applyVisibility();
  }

  setLayerVisible(layerId, visible) {
    this.layerVisibility[layerId] = visible;
    this._applyVisibility();
  }

  hasLayer(layerId) {
    return this.populatedLayers.has(layerId);
  }

  /**
   * Highlight a structure by id, or pass null/undefined to clear the current
   * selection. Structures can span several meshes (a left and right pair
   * share an id in some exports), so every matching mesh is recoloured, not
   * just the one that was tapped.
   *
   * Also dims every other visible structure (see RENDER.dimOpacity in
   * config.js) so a deep muscle selected under bone is actually visible —
   * added 2026-07-31, see Next Up in CLAUDE.md.
   */
  select(id) {
    this.selectedId = id || null;
    this.selectedIds = selectionGroup(this.selectedId, this.structureIds(), this.bilateral, this._aliases());
    this._applyVisibility();
    this._applyMaterialState();
    return this.selectedIds;
  }

  /**
   * Bilateral (both sides) or unilateral (the side tapped) selection, added
   * 2026-10-09 at Jake's request: both are useful, so it is a user toggle
   * rather than a decision. Re-applies the current selection so flipping the
   * switch updates what is lit without a second tap.
   */
  setBilateral(enabled) {
    this.bilateral = Boolean(enabled);
    // A study answer is lit with selectIds() (both sides already, no
    // selectedId). Re-selecting would clear it while the bar still says "now
    // lit" (team review 2026-11-03), so leave an id-set selection alone.
    if (!this.selectedId) return this.selectedIds;
    return this.select(this.selectedId);
  }

  /**
   * Toggle x-ray mode: the skeleton layer fades so the muscle layer shows
   * through bone at all times, not only on selection. Wires up the `xray`
   * flag the old wireframe carried but never used.
   */
  setXray(enabled) {
    this._xray = Boolean(enabled);
    this._applyMaterialState();
  }

  /** Recompute colour + opacity for every mesh from current selection/x-ray state. */
  _applyMaterialState() {
    for (const mesh of this.selectable) {
      const material = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
      if (!material) continue;
      const isSelected = this.selectedIds.has(mesh.userData.structureId);
      material.color.setHex(isSelected ? COLORS.selected : mesh.userData.baseColor);

      // Vertex colours multiply the material colour, so a selected muscle would
      // get its cyan highlight modulated by the belly ratio — a highlight that
      // changes colour along its own length reads as a glitch, not as anatomy.
      // Switching them off for the selection avoids that. Writing this flag
      // recompiles the shader, so it is only written when it actually changes:
      // at most two meshes per selection rather than all 807.
      const wantVertexColors = Boolean(mesh.userData.tinted) && !isSelected;
      if (material.vertexColors !== wantVertexColors) {
        material.vertexColors = wantVertexColors;
        material.needsUpdate = true;
      }

      const opacity = this._opacityFor(mesh, isSelected);
      const wantTransparent = opacity < 1;
      // Flipping `transparent` MUST force a shader rebuild (fixed 2026-10-14,
      // "X-ray off leaves half the skeleton see-through"). three.js does not
      // treat `transparent` as a reason to recompile, and while a
      // double-sided material is transparent it draws it in two passes,
      // leaving the shader compiled for FrontSide only. Back to opaque, that
      // stale shader kept rendering the body's left-side bones - whose
      // triangles face the other way - dark and see-through.
      if (material.transparent !== wantTransparent) {
        material.transparent = wantTransparent;
        material.needsUpdate = true;
      }
      material.opacity = opacity;
      // One pass, not two, for a see-through double-sided material (review
      // N4, 2026-10-16). Every material in the model is double-sided, and
      // three.js otherwise draws each transparent one twice (back faces, then
      // front faces) - a bone selection went from 944 to 1,870 draw calls a
      // frame. With depth-write off the second pass bought little; the
      // before/after renders are in 03 Testing & Review. No effect on opaque
      // materials.
      material.forceSinglePass = true;
      // Disabling depth-write on transparent meshes lets structures behind
      // them draw normally instead of being occluded by a mostly-invisible
      // surface — the standard "see-through shell" technique, needed most for
      // x-ray mode where the whole skeleton is the shell.
      material.depthWrite = opacity >= 1;
    }
  }

  _opacityFor(mesh, isSelected) {
    if (isSelected) return 1;
    const dimmed = this.selectedIds.size > 0;
    const xrayed = this._xray && mesh.userData.layer === 'skeleton';
    if (dimmed && xrayed) return Math.min(RENDER.dimOpacity, RENDER.xrayOpacity);
    if (dimmed) return RENDER.dimOpacity;
    if (xrayed) return RENDER.xrayOpacity;
    return 1;
  }

  /**
   * What stands between a structure and the screen (2026-10-15, team review
   * P0). Search used to call focus() on a muscle while the Muscle layer was
   * off, find no VISIBLE mesh, and claim "no mesh". This reports, for the
   * structure's meshes: whether any exist at all, which layers they are on,
   * and the shallowest measured layer among those Deep view is hiding - so
   * the caller can turn the right layer on and step Deep view back only as
   * far as needed.
   */
  revealInfo(id) {
    const group = selectionGroup(id, this.structureIds(), this.bilateral, this._aliases());
    const meshes = this.selectable.filter((m) => group.has(m.userData.structureId));
    const layers = new Set(meshes.map((m) => m.userData.layer));
    let peeledLayer = null;
    for (const m of meshes) {
      if (m.userData.layer !== 'muscle') continue;
      if (!isPeeled(m.userData.structureId, this.layerMap, this.peelDepth, PEEL.side)) continue;
      const layer = this.layerMap?.get(m.userData.structureId) ?? 1;
      peeledLayer = peeledLayer === null ? layer : Math.min(peeledLayer, layer);
    }
    return { exists: meshes.length > 0, layers, peeledLayer };
  }

  /** Frame a structure: move the orbit target to it and pull the camera in. */
  focus(id) {
    const group = selectionGroup(id, this.structureIds(), this.bilateral, this._aliases());
    const meshes = this.selectable.filter((m) => group.has(m.userData.structureId) && m.visible);
    if (!meshes.length) return false;
    const box = new THREE.Box3();
    for (const mesh of meshes) box.expandByObject(mesh);
    if (box.isEmpty()) return false;
    const size = box.getSize(new THREE.Vector3());
    this.controls.target.copy(box.getCenter(new THREE.Vector3()));
    // Usual framing, or further out if the open card leaves too little room
    // (2026-10-16): fit to the area the card's TARGET inset leaves visible.
    const fit = fitDistance(size, this.camera.fov, this._viewW(), this._viewH(), this._insetTarget || {});
    this.controls.radius = Math.min(
      Math.max(Math.max(size.x, size.y, size.z) * 3.2, fit, 1.6),
      12
    );
    this.controls.update();
    return true;
  }

  /** Put the camera back to its starting framing after panning/orbiting away. */
  resetView() {
    this.controls.reset();
  }

  /** Database-name -> scene ids, rebuilt only when the scene's mesh count changes. */
  _aliases() {
    if (!this._aliasCache || this._aliasCache.count !== this.selectable.length) {
      this._aliasCache = { count: this.selectable.length, map: recordAliases(this.structureIds(), this.muscleIndex) };
    }
    return this._aliasCache.map;
  }

  /** Every structure id currently in the scene, de-duplicated. */
  structureIds() {
    return [...new Set(this.selectable.map((m) => m.userData.structureId))];
  }
}

export { PATHS };

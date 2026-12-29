/**
 * main.js — boot and wiring. The only module that knows about all the others.
 *
 * Boot order matters and is deliberate:
 *   1. content loads and is integrity-checked FIRST
 *   2. only then is the 3D scene created
 * A user should never see a skeleton they can tap before we know the data
 * behind it is intact — that is "fail closed" applied to the UI, not just to
 * the loader.
 */

import { COLORS, DETAIL_CARDS, LAYERS, PATHS } from './config.js?v=d6ad4c024faf';
import { loadDataset, buildSearchIndex } from './dataset.js?v=d6ad4c024faf';
import { classifyBone, deepestLayer, findMuscleRecord, nextPeelDepth, parseLayerMap, prettyName } from './anatomy.js?v=d6ad4c024faf';
import { STUDY_KINDS, STUDY_MODES, answerLandmarkTap, answerName, answerTap, studyMuscleLabel, boneBaseName, buildStudyCatalog, currentItem, formatPoints, giveUp, itemForId, answerLandmarkPick, answerLandmarkRegion, itemsForMode, newRound, nextQuestion, parseLandmarkRegions, parseLandmarks, prepareNaming, regionsAtFace, regionsCover, studyGroups } from './study.js?v=d6ad4c024faf';
import { fetchLocal, sanitizeQuery } from './security.js?v=d6ad4c024faf';
import { getRecents, pushRecent, hasAcknowledgedDisclaimer, acknowledgeDisclaimer, clearAll, getBilateral, setBilateral, getStudyBest, recordStudyScore, studyKey } from './storage.js?v=d6ad4c024faf';
import { Viewer } from './viewer.js?v=d6ad4c024faf';
import { mountDevPanel } from './devpanel.js?v=d6ad4c024faf';
import { byId } from './dom.js?v=d6ad4c024faf';
import * as ui from './ui.js?v=d6ad4c024faf';

const state = {
  data: null,
  viewer: null,
  searchIndex: [],
  // Skeleton and Muscle on at start (Jake, 2026-10-15 team review decision D2).
  layerVisibility: Object.fromEntries(LAYERS.map((l) => [l.id, l.id === 'skeleton' || l.id === 'muscle'])),
  xray: false,
  bilateral: getBilateral(),
  peelDepth: 0,
  // Study (2026-11-02): the catalog is built once the model is in; `study` is
  // the round in progress, or null.
  catalog: null,
  landmarkCatalog: null,
  study: null,
  studyKind: 'muscles',
  studyMode: 'find',
};

/* ------------------------------------------------------------- selection -- */

function show(structureId) {
  if (!structureId) return;
  pushRecent(structureId);
  // More than one id lit means a left/right pair (bilateral mode, or a search
  // pick, which has no side) — the card says so rather than naming one side.
  const lit = state.viewer?.select(structureId);
  const both = Boolean(lit && lit.size > 1);

  const bone = classifyBone(structureId);
  if (bone) {
    const shown = both ? { ...bone, display: bone.display.replace(/ \((Left|Right)\)$/, ' (Both sides)') } : bone;
    ui.renderBone(shown, bone.landmark ? state.data.landmarks[bone.landmark] : null);
    return;
  }

  const muscle = findMuscleRecord(state.data.muscleIndex, structureId);
  if (muscle) {
    ui.renderMuscle(muscle.record, both ? 'both' : muscle.side);
    return;
  }

  // Unknown mesh: say so honestly rather than showing an empty card. For a
  // reference tool used clinically, "no data" must never look like "no
  // findings".
  ui.renderBone(
    { display: structureId, region: 'Unclassified', type: 'No content record', landmark: null },
    null
  );
}

/**
 * Selecting from search also frames the structure, since it may be off-screen.
 * 2026-10-15 (team review P0): first make it visible - turn on any layer that
 * hides it, and step Deep view back only as far as this muscle's layer - so
 * a search pick never lands on an empty model. "No mesh" is said only when
 * the structure has no mesh at all, never because one is merely hidden.
 */
function revealForFocus(structureId) {
  const viewer = state.viewer;
  if (!viewer) return false;
  const info = viewer.revealInfo(structureId);
  if (!info.exists) return false;
  let changed = false;
  for (const layer of info.layers) {
    if (state.layerVisibility[layer] === false) {
      state.layerVisibility[layer] = true;
      viewer.setLayerVisible(layer, true);
      changed = true;
    }
  }
  if (info.peeledLayer !== null) {
    state.peelDepth = info.peeledLayer >= 2 ? info.peeledLayer : 0;
    viewer.setPeelDepth(state.peelDepth);
    changed = true;
  }
  if (changed) refreshLayers();
  return true;
}

/** A tap on the model: open the card without moving the model (2026-11-14). */
function showTapped(structureId) {
  state.frameAboveCard = false;
  show(structureId);
  updateViewInset();
}

function showAndFocus(structureId) {
  ui.closeSearch();
  const hasMesh = revealForFocus(structureId);
  show(structureId);
  if (!hasMesh) {
    ui.flashHint('No 3D model for this structure yet - its card is shown.', 4000);
    return;
  }
  // The card has just opened; give the viewer its size now (the observer
  // fires a microtask later) so focus() frames for the visible area.
  state.frameAboveCard = true;
  updateViewInset();
  state.viewer.focus(structureId);
}

/* ----------------------------------------------------------------- model -- */

/**
 * Add every bone currently in the scene to the search index, de-duplicated.
 *
 * Teeth are excluded from search on purpose. They are in the model — a skull
 * with empty sockets looks wrong — and tapping one still identifies it. But 28
 * individually-named teeth in a result list is noise for someone looking up a
 * muscle attachment, which is what this tool is for.
 */
function indexBones() {
  const known = new Set(state.searchIndex.map((i) => i.id));
  for (const id of state.viewer.structureIds()) {
    if (known.has(id)) continue;
    const bone = classifyBone(id);
    if (!bone || bone.type === 'Tooth') continue;
    state.searchIndex.push({
      id,
      name: bone.display,
      subtitle: `${bone.region} · ${bone.type}`,
      kind: 'bone',
      haystack: `${bone.display} ${bone.region} ${bone.type}`.toLowerCase(),
    });
  }
}

function refreshLayers() {
  ui.renderLayers(
    {
      visible: state.layerVisibility,
      available: new Set(LAYERS.map((l) => l.id).filter((id) => state.viewer?.hasLayer(id))),
    },
    (layerId) => {
      // A round sets the layers it needs; changing them mid-round could hide
      // every answer (team review 2026-11-03). End restores the user's own.
      if (state.study) { ui.flashHint('The round sets the layers. End it to change them.'); return; }
      state.layerVisibility[layerId] = !state.layerVisibility[layerId];
      state.viewer.setLayerVisible(layerId, state.layerVisibility[layerId]);
      refreshLayers();
    },
    state.viewer?.layerMap && state.viewer.hasLayer('muscle')
      ? { depth: state.peelDepth, deepest: deepestLayer(state.viewer.layerMap), onCycle: cyclePeel }
      : null
  );
}

/**
 * Depth view (2026-10-14): each press removes one more layer of muscle from
 * the body's right side; the left side stays whole. Turning it on also turns
 * the muscle layer on, since there is nothing to peel otherwise.
 */
function cyclePeel(fromRound = false) {
  if (state.study && !fromRound) { ui.flashHint('Use Peel a layer in the round bar.'); return; }
  const deepest = deepestLayer(state.viewer.layerMap);
  state.peelDepth = nextPeelDepth(state.peelDepth, deepest);
  if (state.peelDepth && !state.layerVisibility.muscle) {
    state.layerVisibility.muscle = true;
    state.viewer.setLayerVisible('muscle', true);
  }
  state.viewer.setPeelDepth(state.peelDepth);
  refreshLayers();
  ui.flashHint(state.peelDepth
    ? `Body's right side: muscles above layer ${state.peelDepth} removed (deepest is ${deepest}). Left side unchanged.`
    : 'Deep view off.');
}

/** Load the measured muscle layers. Optional: a failure just hides the control. */
async function loadLayerMap() {
  try {
    const map = parseLayerMap(await fetchLocal(PATHS.layers));
    if (!map) throw new Error('muscle_layers.json failed validation');
    state.viewer.setLayerMap(map);
  } catch (error) {
    console.info('Deep view unavailable:', error.message);
  }
}

/* ------------------------------------------------------------------ boot -- */

/**
 * Make sure styles.css actually applied (2026-10-15). Jake left the app open
 * on his iPhone overnight; on refresh Safari ran the scripts but the
 * stylesheet never arrived, so the page rendered unstyled: the canvas in
 * normal flow, the search bar below it with a Close button that did nothing,
 * the menu scrolled off the top. Only the model could be moved.
 *
 * Sentinel: styles.css makes #canvas-host position:fixed; the browser default
 * is static. If it is missing, fetch the stylesheet again with a cache-busting
 * query; if that fails too, reload once (guarded so it cannot loop).
 */
const STYLE_RELOAD_KEY = 'skeletonModel.styleReload';

function stylesApplied() {
  return getComputedStyle(byId('canvas-host')).position === 'fixed';
}

async function ensureStyles() {
  if (stylesApplied()) {
    try { sessionStorage.removeItem(STYLE_RELOAD_KEY); } catch { /* storage may be blocked */ }
    return true;
  }
  console.warn('styles.css did not apply - fetching it again');
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  // Re-request the SAME stylesheet the page links to (it carries the build's
  // ?v= suffix on the live site - 2026-10-16), plus a cache-buster.
  const current = document.querySelector('link[rel="stylesheet"]')?.getAttribute('href') || 'styles.css';
  link.href = `${current}${current.includes('?') ? '&' : '?'}retry=${Date.now()}`;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 8000);
    link.addEventListener('load', () => { clearTimeout(timer); resolve(); });
    link.addEventListener('error', () => { clearTimeout(timer); resolve(); });
    document.head.append(link);
  });
  if (stylesApplied()) return true;

  let tried = false;
  try { tried = sessionStorage.getItem(STYLE_RELOAD_KEY) === '1'; } catch { /* treat as not tried */ }
  if (!tried) {
    try { sessionStorage.setItem(STYLE_RELOAD_KEY, '1'); } catch { /* reload anyway */ }
    location.reload();
    return false;
  }
  ui.showError('The page did not finish loading. Check your connection and reload.');
  return false;
}

/**
 * The page must never be scrolled (2026-10-15 - see the html/body rule in
 * styles.css for the overnight iPhone bug). CSS removes the scroll room; this
 * is the backstop: stop the browser restoring an old position on reload, and
 * put the page back at the top whenever anything (iOS focus scrolling, a tab
 * waking up, a rotation) moves it.
 */
function keepPageAtTop() {
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  const reset = () => {
    const root = document.scrollingElement || document.documentElement;
    if (root.scrollTop || root.scrollLeft || window.scrollY || window.scrollX) window.scrollTo(0, 0);
    if (document.body.scrollTop) document.body.scrollTop = 0;
  };
  reset();
  window.addEventListener('scroll', reset, { passive: true });
  window.addEventListener('pageshow', reset);
  window.addEventListener('resize', reset);
  window.addEventListener('focusout', () => setTimeout(reset, 50));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reset();
  });
}

/**
 * Installable app (Microsoft Store beta, 2026-11-14). sw.js is deliberately empty - it caches
 * nothing - so registering it changes no request. Failure is harmless and silent.
 */
function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker.register('sw.js', { scope: './' }).catch(() => { /* not needed to run */ });
}

/** Jake's own machine (serve.py on loopback) - developer wording is only shown there. */
function isDevHost() {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(location.hostname);
}

async function boot() {
  keepPageAtTop();
  if (!(await ensureStyles())) return;
  registerServiceWorker();
  ui.setLoading('Verifying anatomical data…');
  try {
    state.data = await loadDataset();
    state.searchIndex = buildSearchIndex(state.data.muscles);
  } catch (error) {
    ui.showError(
      'The anatomical database could not be verified, so the app has stopped rather than ' +
        'show content that may be incorrect.',
      { detail: error }
    );
    return;
  }

  ui.setLoading('Loading the 3D model… (Wi-Fi recommended)');
  state.viewer = new Viewer(byId('canvas-host'), state.data.muscleIndex);
  state.viewer.onSelect(showTapped);
  watchCardForViewInset();
  state.viewer.bilateral = state.bilateral;

  try {
    // Progress in MB, not percent: GitHub Pages compresses the model (~13 MB
    // on the wire) but the reader counts the unpacked bytes (~19 MB), so the
    // size header (when present) does not match what is counted here.
    let shownMb = -1;
    const added = await state.viewer.load(PATHS.model, {
      replace: true,
      onProgress: (bytes) => {
        const mb = Math.floor(bytes / (1024 * 1024) * 2) / 2;
        if (mb === shownMb) return;
        shownMb = mb;
        ui.setLoading(`Loading the 3D model… ${mb.toFixed(1)} MB (Wi-Fi recommended)`);
      },
    });
    for (const [id, visible] of Object.entries(state.layerVisibility)) {
      state.viewer.setLayerVisible(id, visible);
    }
    indexBones();
    await loadLayerMap();
    await loadLandmarks();
    ui.flashHint(`${added.length} structures loaded · ${state.data.muscles.length} muscle records`);
  } catch (error) {
    // A 404 here almost always means the server is an older process that
    // predates a change to which model files it serves — serve.py does not
    // hot-reload. Say so, rather than making the reader open the console.
    const message = error.status === 404 && isDevHost()
      ? `The server could not find ${error.path}. If you changed the model, ` +
        'stop serve.py and start it again — it does not reload by itself.'
      : 'The 3D model could not be loaded. The reference content still works — try searching.';
    ui.showError(message, { detail: error, onRetry: () => location.reload() });
  }

  refreshLayers();
  ui.setLoading(null);
  wireInterface();

  // Development instrument, loopback hosts only — mountDevPanel() decides and
  // returns null everywhere else. Mounted after the model so it has meshes to
  // repaint; harmless if the load above failed, since retune() then iterates
  // an empty list.
  mountDevPanel(state.viewer);

  // First-run hint waits until the notice is dismissed (2026-10-16, review N3):
  // started before, its timer ran out unseen behind the notice.
  if (!hasAcknowledgedDisclaimer()) {
    ui.renderDisclaimer(() => { acknowledgeDisclaimer(); firstRunHint(); });
  }
}

/**
 * Closing the detail panel also clears the 3D selection, which un-dims the
 * rest of the model (see Viewer.select in viewer.js). Without this, once a
 * user picked a structure the model would stay dimmed with no way back to
 * a normal view short of picking something else.
 */
/**
 * Tell the viewer how much of the screen the detail card covers, so the
 * selection is framed in the uncovered part (2026-10-16, review N1). Phone
 * layout (styles.css, max-width 640px): a bottom sheet; otherwise a right-hand
 * panel. offsetWidth/offsetHeight ignore the slide transform, so this is the
 * card's resting size, known the moment it opens. Watched with a
 * MutationObserver on the card's class, so every open/close path is covered.
 */
const PHONE_LAYOUT = '(max-width: 640px)';
function updateViewInset() {
  if (!state.viewer) return;
  // During a study round the bar at the bottom covers the screen instead.
  if (state.study && !byId('studyBar').hidden) {
    // Plus the keyboard when it is open (2026-11-14), so the marked landmark is framed above both.
    const kb = parseFloat(document.documentElement.style.getPropertyValue('--kb')) || 0;
    state.viewer.setViewInset({ bottom: byId('studyBar').offsetHeight + 16 + kb });
    return;
  }
  const card = byId('info');
  // Only a Search pick is framed above the card; a tap leaves the model where
  // it is and the card opens over it (2026-11-14, Jake).
  if (!card.classList.contains('open') || !state.frameAboveCard) { state.viewer.setViewInset({}); return; }
  const phone = window.matchMedia(PHONE_LAYOUT).matches;
  state.viewer.setViewInset(phone ? { bottom: card.offsetHeight } : { right: card.offsetWidth });
}
function watchCardForViewInset() {
  new MutationObserver(updateViewInset).observe(byId('info'), { attributes: true, attributeFilter: ['class'] });
  window.addEventListener('resize', updateViewInset);
  watchKeyboard();
  updateViewInset();
}

/**
 * Keep the study bar above the on-screen keyboard (2026-11-14, Jake's phone
 * test 7: in Name it the keyboard covered the answer box). iOS shrinks only
 * the visual viewport when the keyboard opens; fixed elements stay put behind
 * it. The covered height goes into --kb, which #studyBar adds to its bottom.
 */
function keyboardInset(innerHeight, vvHeight, vvOffsetTop) {
  const covered = Math.round(innerHeight - vvHeight - vvOffsetTop);
  return covered > 40 ? covered : 0; // ignore Safari toolbar wobble
}
function watchKeyboard() {
  const vv = window.visualViewport;
  if (!vv) return;
  const place = () => {
    const kb = keyboardInset(window.innerHeight, vv.height, vv.offsetTop);
    document.documentElement.style.setProperty('--kb', `${kb}px`);
    document.body.classList.toggle('keyboard-open', kb > 0);
    updateViewInset();
  };
  vv.addEventListener('resize', place);
  vv.addEventListener('scroll', place);
  window.addEventListener('orientationchange', () => setTimeout(place, 300));
  place();
}

/** Home (2026-11-14, Jake): the plain model, from wherever the user is. */
function goHome() {
  cancelPendingStart();
  const home = () => {
    ui.closeStudyPicker();
    ui.closeSearch();
    closeInfoPanel();
  };
  if (state.study) { leaveStudyThen(() => { endStudy(); home(); }); return; }
  home();
}

function closeInfoPanel() {
  state.frameAboveCard = false;
  ui.closeInfo();
  state.viewer?.select(null);
}

/* ----------------------------------------------------------------- study */
// "Find it" (2026-11-02, Jake): pick muscles or bones and a region; the app
// names a structure and the user taps it on the model. While a round runs,
// taps go to studyTap() instead of opening the detail card. Everything the
// round changes (layers, Deep view, X-ray, view) is put back by endStudy().

function studyCatalog() {
  if (!state.catalog && state.viewer) {
    state.catalog = buildStudyCatalog(state.viewer.structureIds(), state.data.muscleIndex);
  }
  if (state.catalog) state.catalog.landmarks = state.landmarkCatalog || {};
  return state.catalog;
}

/** Load the placed landmarks (2026-11-04). Optional: without them the Landmarks tab is empty. */
async function loadLandmarks() {
  try {
    const parsed = parseLandmarks(await fetchLocal(PATHS.landmarks), state.viewer.structureIds());
    if (!parsed) throw new Error('landmarks.json failed validation');
    state.landmarkCatalog = parsed;
  } catch (error) {
    console.info('Landmark study unavailable:', error.message);
  }
}

/**
 * Detailed bones and their landmark areas (2026-11-19, first app update).
 * Each card's bone is fetched once, the first time a landmark round on that
 * card starts (0.3-0.6 MB), so nobody else pays for the download; the areas
 * file is shared by all cards (2026-11-25). Any failure leaves that card's
 * areas out of state.regions and its round falls back to the main model's
 * bone with dots.
 */
function ensureDetail(card) {
  if (!state.detailLoads) state.detailLoads = new Map();
  if (!state.detailLoads.has(card)) {
    state.detailLoads.set(card, (async () => {
      if (!state.regionsRaw) state.regionsRaw = fetchLocal(PATHS.landmarkRegions);
      const raw = await state.regionsRaw;
      const path = DETAIL_CARDS.get(card);
      if (!raw?.metadata?.models?.[path]?.cards?.includes(card)) throw new Error(`landmark_regions.json has no areas for ${card}`);
      // The areas file names the hash of the file it was made for; check it
      // here too, so areas are never painted on a different build of the bone
      // (team review 2026-11-28, web P1).
      const counts = await state.viewer.loadDetail(path, raw.metadata.models[path].sha256);
      const regions = parseLandmarkRegions(raw, state.landmarkCatalog || {}, counts, [card]);
      if (!regions) {
        state.viewer.dropDetail(path);
        throw new Error(`landmark_regions.json failed validation for ${card}`);
      }
      state.regions = new Map([...(state.regions || []), ...regions]);
      return true;
    })().catch((error) => {
      console.info('Detailed bones unavailable:', error.message);
      // Try again next time instead of keeping the failure for the whole
      // session (team review 2026-11-28): forget this attempt, and the areas
      // file too if that was what failed.
      state.detailLoads.delete(card);
      Promise.resolve(state.regionsRaw).catch(() => { state.regionsRaw = null; });
      return false;
    }));
  }
  return state.detailLoads.get(card);
}

/**
 * A detailed card loads before its round starts; anything the user does in
 * the meantime (Home, End, another round, the Study list) cancels that start
 * (team review 2026-11-28: a late load pulled people back into the round).
 */
function cancelPendingStart() {
  state.studyStartToken = (state.studyStartToken || 0) + 1;
}

/** Light landmark areas on the detailed bone: [[item, 'target' | 'tap'], ...]. */
function paintAreas(list = []) {
  const areas = [];
  for (const [item, kind] of list) {
    const r = item && state.regions?.get(item.key);
    if (r) for (const p of r.parts) areas.push({ id: p.mesh, vertices: p.vertices, all: p.all, kind });
  }
  state.viewer.paintRegions(areas);
}

const groupLabel = (kind, id) => studyGroups(kind).find((r) => r.id === id)?.label || id;
// Landmark rounds show the right-side bone when there is one; say so, so
// medial/lateral can be read off the bone (team review 2026-11-12, A7).
function shownGroupLabel(study) {
  const label = groupLabel(study.kind, study.region);
  const right = study.kind === 'landmarks' && (study.shownIds || []).some((id) => /_r_ZA$|_right$/.test(id));
  return right ? `Right ${label.toLowerCase()}` : label;
}
const kindLabel = (id) => STUDY_KINDS.find((k) => k.id === id)?.label || id;
const modeLabel = (id) => STUDY_MODES.find((m) => m.id === id)?.label || id;
// One side of a pair, for framing: the right side if there is one.
// Hand and foot rounds isolate the region (2026-11-13, Jake): only the right
// hand's (or foot's) muscles and bones are drawn, and zoom and pan are limited
// to it, so the small parts can be zoomed right in on without dragging.
const ISOLATED_REGIONS = new Set(['hand', 'foot']);
const REGION_MIN_ZOOM = 0.08;
const oneSide = (ids) => { const r = ids.filter((id) => /_r_ZA$|_right$/.test(id)); return r.length ? r : ids; };
const rightPoint = (item) => item.points[oneSide(item.ids)[0]] || Object.values(item.points)[0];
// Landmark rounds show one bone (one side) alone (2026-11-11, Jake): the id of
// an item on the shown side, its point there, and the card's other landmarks
// as soft dots.
const shownId = (item) => { const ids = state.study?.shownIds; return (ids && item.ids.find((i) => ids.includes(i))) || oneSide(item.ids)[0]; };
const shownPoint = (item) => item.points[shownId(item)] || rightPoint(item);
function softMarkers(except = null) {
  const study = state.study;
  // On a detailed bone there are no hints before a tap (2026-11-19, Jake).
  if (!study || study.kind !== 'landmarks' || study.detail) return [];
  return study.items.filter((i) => !i.whole && i !== except)
    .map((i) => ({ point: shownPoint(i), kind: 'soft', key: i.key, normal: i.normals?.[shownId(i)] || null }));
}

function bestText(kind, group, mode) {
  const b = getStudyBest()[studyKey(kind, group, mode)];
  if (!b) return null;
  return mode === 'name' ? `${formatPoints(b.best / 2)}/${b.total / 2}` : `${b.best}/${b.total}`;
}

// Touch screens pinch, mice and trackpads scroll (team review 2026-12-17, PROD-3 / A11Y-7: the Store
// app runs on Windows desktops, where "pinch" was the wrong instruction).
function coarsePointer() { return !!window.matchMedia?.('(pointer: coarse)').matches; }

function openStudy() {
  leaveStudyThen(openStudyNow);
}

function openStudyNow() {
  cancelPendingStart();
  endStudy();
  ui.closeSearch();
  closeInfoPanel();
  const catalog = studyCatalog();
  if (!catalog) { ui.flashHint('Study needs the 3D model - it has not loaded.'); return; }
  ui.renderStudyPicker({
    kinds: STUDY_KINDS.filter((k) => !k.hidden),
    modes: STUDY_MODES,
    groups: studyGroups,
    counts: (kind, group, mode) => itemsForMode(catalog[kind]?.[group] || [], mode).length,
    best: bestText,
    kind: state.studyKind,
    mode: state.studyMode,
    onStart: startStudy,
  });
}

function setXrayState(on) {
  state.xray = on;
  state.viewer?.setXray(on);
  // No menu switch since 2026-11-16 (Jake); only muscle Study rounds turn it on.
}

function startStudy(kind, region, mode = 'find') {
  // A card with detailed bones waits for them the first time (a second or so).
  if (kind === 'landmarks' && DETAIL_CARDS.has(region) && !state.detailDone?.has(region)) {
    cancelPendingStart();
    const token = state.studyStartToken;
    ui.flashHint('Loading the detailed bone…');
    ensureDetail(region).then((ok) => {
      if (state.studyStartToken !== token) return;
      if (ok) {
        if (!state.detailDone) state.detailDone = new Set();
        state.detailDone.add(region);
      }
      startStudyNow(kind, region, mode);
      if (!ok) ui.flashHint('Detailed bone unavailable - showing the standard bone with dots.');
    });
    return;
  }
  startStudyNow(kind, region, mode);
}

function startStudyNow(kind, region, mode = 'find') {
  cancelPendingStart();
  const catalog = studyCatalog();
  const items = itemsForMode(catalog?.[kind]?.[region] || [], mode);
  if (!items.length) return;
  const viewer = state.viewer;
  if (!state.study) {
    state.study = { saved: { layers: { ...state.layerVisibility }, peel: state.peelDepth, xray: state.xray } };
  }
  const naming = mode === 'name' ? prepareNaming(items, Object.values(catalog[kind]).flat()) : null;
  Object.assign(state.study, { kind, region, mode, items, naming, round: newRound(items) });
  state.studyKind = kind;
  state.studyMode = mode;
  closeInfoPanel();
  // Bones and landmarks: skeleton only. Muscles: skeleton for orientation plus
  // the region's muscles; everything else off.
  for (const layer of LAYERS) {
    const on = layer.id === 'skeleton' || (kind === 'muscles' && layer.id === 'muscle');
    state.layerVisibility[layer.id] = on;
    viewer.setLayerVisible(layer.id, on);
  }
  state.peelDepth = 0;
  viewer.setPeelDepth(0);
  // Muscle rounds ghost the skeleton (X-ray) and let only muscles answer a
  // tap, so a muscle behind bone can be seen and hit (team review 2026-11-03).
  // Bone and landmark rounds show solid bone.
  setXrayState(kind === 'muscles');
  viewer.setTapLayer(kind === 'muscles' ? 'muscle' : null);
  const allIds = [...new Set(items.flatMap((item) => item.ids))];
  state.study.allIds = allIds;
  // Landmark rounds show only the card's bones, so the bone stands out and a
  // tap cannot land on a neighbour.
  // Landmark rounds isolate one bone (one side) in 3D: nothing else is drawn,
  // and orbit, pinch-zoom and pan are limited to it (2026-11-11, Jake).
  const regionIsolated = kind !== 'landmarks' && ISOLATED_REGIONS.has(region);
  state.study.regionIsolated = regionIsolated;
  if (kind === 'landmarks') state.study.shownIds = oneSide(allIds);
  else if (regionIsolated) {
    // The region's bones come too: orientation in a muscle round, the answers in a bone round.
    const boneIds = (catalog.bones?.[region] || []).flatMap((item) => item.ids);
    state.study.shownIds = oneSide([...new Set([...allIds, ...boneIds])]);
  } else state.study.shownIds = null;
  // Detailed bone with landmark areas, when the card has them (2026-11-19).
  state.study.detail = kind === 'landmarks' && regionsCover(items, state.regions)
    && viewer.hasDetail(state.study.shownIds);
  viewer.setDetail(state.study.detail ? state.study.shownIds : null);
  if (kind === 'landmarks') viewer.setStudyScope(state.study.shownIds, 'skeleton');
  else if (regionIsolated) viewer.setStudyScope(state.study.shownIds, 'all');
  else if (kind === 'muscles') viewer.setStudyScope(allIds);
  else viewer.setStudyScope(null);
  viewer.selectIds([]);
  viewer.setMarkers([]);
  refreshLayers();
  viewer.onSelect(studyTap);
  document.body.classList.add('studying');
  drawStudy();
  updateViewInset();
  viewer.isolate(state.study.shownIds, regionIsolated ? { minFraction: REGION_MIN_ZOOM } : undefined);
  // Find it with dots: tapping a dot answers with that landmark.
  viewer.onMarkerTap(kind === 'landmarks' && mode === 'find' && !state.study.detail ? landmarkPick : null);
  if (mode === 'find') {
    if (kind === 'landmarks') viewer.setMarkers(softMarkers());
    else if (!regionIsolated) viewer.frameIds(allIds);
  } else showNameQuestion();
}

/** Name it: show the structure being asked. */
function showNameQuestion() {
  const study = state.study;
  const item = currentItem(study.round);
  if (!item) return;
  const viewer = state.viewer;
  if (study.kind === 'landmarks') {
    // Back to the isolated bone's own view, then (for a point) orbit around the
    // asked landmark and turn the camera to face it, so one on the back of the
    // bone is in view. The card's other landmarks stay as soft dots.
    viewer.isolate(study.shownIds);
    const area = study.detail && state.regions.get(item.key);
    if (area) {
      // The asked landmark's area lit on the detailed bone, the camera turned to face it.
      viewer.selectIds([]);
      viewer.setMarkers([]);
      paintAreas([[item, 'target']]);
      viewer.orbitAround(area.centre);
      viewer.lookFromModel(area.view);
      const fit = viewer.zoomToArea(area.parts);
      if (fit?.cropped) ui.flashHint(`Zoomed in on the area - ${coarsePointer() ? 'pinch out' : 'scroll out'} to see the whole bone.`, 6000);
    } else if (item.whole) {
      viewer.selectIds(item.ids);
      viewer.setMarkers(softMarkers());
      viewer.frameIds(oneSide(item.ids));
    } else {
      viewer.selectIds([]);
      viewer.setMarkers([...softMarkers(item), { point: shownPoint(item), kind: 'target' }]);
      viewer.orbitAround(shownPoint(item));
      const n = item.normals?.[shownId(item)];
      if (n) viewer.lookFromModel(n);
    }
  } else {
    viewer.selectIds(item.ids);
    viewer.frameIds(oneSide(item.ids));
  }
}

const NAME_PROMPT = { muscles: 'Name the lit muscle', bones: 'Name the lit bone', landmarks: 'Name the marked landmark' };
// Whole-bone landmark items light the bone(s) instead of showing a dot (2026-11-11).
const namePrompt = (kind, item) => (kind === 'landmarks' && item?.whole ? 'Name the lit bone(s)'
  : kind === 'landmarks' && state.study?.detail ? 'Name the highlighted landmark' : NAME_PROMPT[kind]);

function drawStudy(feedback = null, typed = '') {
  const study = state.study;
  const round = study.round;
  const item = currentItem(round);
  const actions = [];
  const naming = study.mode === 'name';
  if (!round.answered) {
    actions.push({ label: naming ? 'Show answer' : 'Show me', onClick: studyGiveUp });
    if (!naming && study.kind === 'muscles' && state.viewer.layerMap) {
      actions.push({ label: state.peelDepth ? `Peel: layer ${state.peelDepth}` : 'Peel a layer', onClick: () => { cyclePeel(true); drawStudy(feedback); } });
    }
  } else {
    actions.push({ label: round.index + 1 < round.items.length ? 'Next' : 'See score', primary: true, onClick: studyNext });
  }
  actions.push({ label: 'End', onClick: endStudy });
  const where = study.kind === 'landmarks' ? ` on the ${shownGroupLabel(study).toLowerCase()}` : '';
  // Landmark Find it answers two ways - a dot, or a whole bone - so say which
  // (team review 2026-11-12, A7): on the first question, and on every whole bone.
  let how = '';
  // Not once it is answered: the bar is taller then (Report an error), and the tip is no use any more.
  if (!naming && !round.answered && study.kind === 'landmarks') {
    if (item.whole) how = ' (tap the bone)';
    else if (round.index === 0) how = study.detail ? ` (tap it on the bone - drag to turn, ${coarsePointer() ? 'pinch' : 'scroll'} to zoom)` : ' (tap its dot)';
  }
  ui.renderStudyBar({
    title: `${modeLabel(study.mode)} · ${kindLabel(study.kind)} · ${shownGroupLabel(study)}`,
    progress: `${round.index + 1} / ${round.items.length}`,
    prompt: naming ? `${namePrompt(study.kind, item)}${where}` : `Find: ${item.label}${how}`,
    feedback,
    actions,
    answer: naming && !round.answered ? { onSubmit: studySubmitName, value: typed } : null,
    // After a typed answer is checked, focus moves to Next, so Enter goes on
    // and a keyboard user is not dropped on the page (team review 2026-11-12, B7).
    focusPrimary: round.answered && (naming || !!document.activeElement?.closest?.('#studyBar')),
    // A wrong area or a misplaced landmark is reported straight from the round,
    // once the answer is shown (team review 2026-11-28, B13).
    report: study.kind === 'landmarks' && round.answered
      ? { title: `${groupLabel(study.kind, study.region)} / ${item.label}`, prefix: 'Landmark area' } : null,
  });
}

/** "the Neck", but "Gerdy's tubercle" - a name that starts with a person's takes no "the". */
const theName = (label, start = false) => (/^\S+[\u0027\u2019]s\b/.test(label) ? label : `${start ? 'The' : 'the'} ${label}`);

/** Px at the bottom of the screen the study bar covers right now (it grows once a question is answered). */
function barCover() {
  const bar = byId('studyBar');
  return bar.hidden ? 0 : Math.max(0, window.innerHeight - bar.getBoundingClientRect().top);
}

/**
 * Show a wrong answer's feedback, then turn to the answer (team review
 * 2026-12-28). The bar is drawn FIRST: the answered bar is taller, and a blue
 * dot that was clear of the old one could end up under it. After the turn the
 * user's own tap may be out of sight; the text then says the view turned
 * instead of pointing at an orange mark nobody can see.
 */
function showWrong(seenText, turnedText, tap, turn) {
  drawStudy({ text: seenText, good: false });
  if (turn() && !state.viewer.tapInView(tap, barCover())) ui.setStudyFeedback(turnedText);
}

/** Plain name for whatever was tapped, for "that was the ..." feedback. */
function nameForId(id) {
  const item = itemForId(state.study.items, id);
  if (item) return item.label;
  const bone = classifyBone(id);
  if (bone) return boneBaseName(bone.display);
  const muscle = findMuscleRecord(state.data.muscleIndex, id);
  return muscle ? studyMuscleLabel(muscle.record.name) : 'a structure outside this set';
}

function studyTap(id, info = {}) {
  const study = state.study;
  if (!study || study.round.answered) return;
  if (study.mode === 'name') { ui.flashHint('Type the name in the box below.'); return; }
  if (study.kind === 'landmarks') { landmarkTap(id, info.point, info.normal, info.face, info.bary); return; }
  // In a muscle round the bones are there for orientation; a bone tap is not
  // an answer.
  if (study.kind === 'muscles' && classifyBone(id)) {
    ui.flashHint(`That is the ${boneBaseName(classifyBone(id).display)} - tap a muscle.`);
    return;
  }
  const result = answerTap(study.round, id);
  if (!result) return;
  state.viewer.selectIds(result.item.ids);
  drawStudy(result.correct
    ? { text: 'Correct!', good: true }
    : { text: `Not quite - that was ${nameForId(id)}. ${result.item.label} is now lit.`, good: false });
}

/** Find it: the user tapped a landmark's dot (2026-11-11). */
function landmarkPick(key) {
  const study = state.study;
  if (!study || study.round.answered || study.mode !== 'find') return;
  const result = answerLandmarkPick(study.round, key);
  if (!result) return;
  const markers = [...softMarkers(result.item), { point: shownPoint(result.item), kind: 'target' }];
  if (!result.correct) markers.push({ point: shownPoint(result.nearest), kind: 'tap' });
  state.viewer.setMarkers(markers);
  if (result.correct) { drawStudy({ text: `Correct - ${result.item.label}.`, good: true }); return; }
  showWrong(
    `Not quite - that dot (orange) is ${theName(result.nearest.label)}. ${theName(result.item.label, true)} is the blue dot.`,
    `Not quite - that dot is ${theName(result.nearest.label)}. The view turned to show ${theName(result.item.label)} (blue dot).`,
    { point: shownPoint(result.nearest) }, () => turnToAnswer(result.item),
  );
}

function landmarkTap(id, point, normal, face = null, bary = null) {
  const study = state.study;
  if (!study.allIds.includes(id)) {
    ui.flashHint(`Tap on the ${groupLabel('landmarks', study.region).toLowerCase()}.`);
    return;
  }
  if (study.detail && face) { landmarkAreaTap(id, point, face, bary); return; }
  const result = answerLandmarkTap(study.round, id, point, normal);
  if (!result) return;
  if (result.item.whole) {
    state.viewer.selectIds(result.item.ids);
    state.viewer.setMarkers([...softMarkers(), ...(result.correct ? [] : [{ point, kind: 'tap' }])]);
    drawStudy(result.correct
      ? { text: `Correct - ${result.item.label}.`, good: true }
      : { text: `Not quite - that was ${result.nearest ? theName(result.nearest.label) : nameForId(id)}. ${theName(result.item.label, true)} ${result.item.ids.length > 2 ? 'are' : 'is'} now lit.`, good: false });
    if (!result.correct) turnToAnswer(result.item);
    return;
  }
  const target = result.item.points[id] || shownPoint(result.item);
  state.viewer.setMarkers([...softMarkers(result.item), { point: target, kind: 'target' }, ...(result.correct ? [] : [{ point, kind: 'tap' }])]);
  if (result.correct) { drawStudy({ text: `Correct - ${result.item.label}.`, good: true }); return; }
  const where = result.nearest ? `is nearest ${theName(result.nearest.label)}` : 'is not near a landmark on this card';
  showWrong(
    `Not quite - your tap (orange) ${where}. ${theName(result.item.label, true)} is the blue dot.`,
    `Not quite - your tap ${where}. The view turned to show ${theName(result.item.label)} (blue dot).`,
    { point }, () => turnToAnswer(result.item, target, result.item.normals?.[id]),
  );
}

/** Find it on a detailed bone: the tap counts for the landmark area under it (2026-11-19). */
function landmarkAreaTap(id, point, face, bary = null) {
  const study = state.study;
  const keys = regionsAtFace(state.regions, study.items.map((i) => i.key), id, face, bary);
  // A tap on bare bone (no landmark area there) does not use up the question
  // the first time: the same words wherever it lands and nothing lit, so it
  // gives no hint (Jake 2026-11-28, team review D1). The second one counts.
  if (!keys.length && !study.round.answered && study.round.retried !== study.round.index) {
    study.round.retried = study.round.index;
    drawStudy({ text: 'Not on a landmark - try again.', good: false });
    return;
  }
  const result = answerLandmarkRegion(study.round, keys);
  if (!result) return;
  const wrongArea = !result.correct && result.nearest;
  paintAreas([...(wrongArea ? [[result.nearest, 'tap']] : []), [result.item, 'target']]);
  state.viewer.setMarkers(!result.correct && !result.nearest ? [{ point, kind: 'tap' }] : []);
  if (result.correct) { drawStudy({ text: `Correct - ${result.item.label}.`, good: true }); return; }
  const lit = `The view turned to show ${theName(result.item.label)}, now lit.`;
  if (wrongArea) {
    showWrong(`Not quite - you tapped ${theName(result.nearest.label)} (orange). ${theName(result.item.label, true)} is now lit.`,
      `Not quite - you tapped ${theName(result.nearest.label)}. ${lit}`,
      { parts: state.regions.get(result.nearest.key)?.parts }, () => turnToAnswer(result.item));
  } else {
    showWrong(`Not quite - that spot (orange) is not one of this card's landmarks. ${theName(result.item.label, true)} is now lit.`,
      `Not quite - that spot is not one of this card's landmarks. ${lit}`, { point }, () => turnToAnswer(result.item));
  }
}

/**
 * After a wrong tap or Show me in Find it, turn the camera to the answer with
 * the same framing Name it uses, so an answer on the far side of the bone is in
 * view (PROD-1, team review 2026-12-17 - seen live on the femur's quadrate
 * tubercle). The next question starts back at the view the user was on.
 * Call it after drawStudy, so the bar has its answered height. True if it turned.
 */
function turnToAnswer(item, point = null, normal = null) {
  const study = state.study;
  const viewer = state.viewer;
  const area = study.detail && state.regions.get(item.key);
  // A blue dot already in view stays put: no need to move the bone under the user.
  if (!area && !item.whole && viewer.targetInView(barCover())) return false;
  // Remember the view the user was on, to go back to it for the next question.
  if (!study.round.turned) study.round.turnedFrom = viewer.saveView();
  if (area) {
    viewer.orbitAround(area.centre);
    viewer.lookFromModel(area.view);
    viewer.zoomToArea(area.parts);
  } else if (item.whole) {
    viewer.frameIds(oneSide(item.ids));
  } else {
    const at = point || shownPoint(item);
    if (!at) return false;
    viewer.orbitAround(at);
    const n = normal || item.normals?.[shownId(item)];
    if (n) viewer.lookFromModel(n);
  }
  study.round.turned = true;
  return true;
}

function studySubmitName(raw) {
  const study = state.study;
  if (!study || study.round.answered) return;
  const typed = sanitizeQuery(raw);
  const result = answerName(study.round, typed, study.naming);
  if (!result) return;
  if (result.pending) {
    if (result.verdict === 'vague') drawStudy({ text: `"${typed}" fits more than one structure here - give the full name.`, good: false }, typed);
    else ui.flashHint('Type a name first.');
    return;
  }
  const label = result.item.label;
  const text = {
    exact: `Correct - ${label}.`,
    close: `Half a point: you wrote "${typed}". Correct spelling: ${label}.`,
    other: `Not quite - "${typed}" is the ${result.other}. This is the ${label}.`,
    wrong: `Not quite - this is the ${label}.`,
  }[result.verdict];
  drawStudy({ text, good: result.verdict === 'exact' });
}

function studyGiveUp() {
  const study = state.study;
  const result = giveUp(study.round);
  if (!result) return;
  if (study.mode === 'name') { drawStudy({ text: `This is the ${result.item.label}.`, good: false }); return; }
  if (study.kind === 'landmarks' && study.detail && state.regions.get(result.item.key)) {
    paintAreas([[result.item, 'target']]);
    drawStudy({ text: `${theName(result.item.label, true)} is now lit.`, good: false });
    turnToAnswer(result.item);
    return;
  }
  if (study.kind === 'landmarks' && result.item.whole) {
    state.viewer.selectIds(result.item.ids);
    drawStudy({ text: `${theName(result.item.label, true)} ${result.item.ids.length > 2 ? 'are' : 'is'} now lit.`, good: false });
    turnToAnswer(result.item);
    return;
  }
  if (study.kind === 'landmarks') {
    state.viewer.setMarkers([...softMarkers(result.item), { point: shownPoint(result.item), kind: 'target' }]);
    drawStudy({ text: `${theName(result.item.label, true)} is the blue dot.`, good: false });
    turnToAnswer(result.item);
    return;
  }
  state.viewer.selectIds(result.item.ids);
  drawStudy({ text: `${result.item.label} is now lit.`, good: false });
}

function studyNext() {
  const study = state.study;
  state.viewer.selectIds([]);
  state.viewer.setMarkers([]);
  if (study.detail) state.viewer.paintRegions([]);
  const from = study.round.turned ? study.round.turnedFrom : null;
  study.round.turned = false;
  study.round.turnedFrom = null;
  // Before the score too, or Again would start at the last answer's angle (team review 2026-12-28).
  if (from) state.viewer.restoreView(from);
  if (nextQuestion(study.round)) {
    drawStudy();
    if (study.mode === 'name') showNameQuestion();
    else state.viewer.setMarkers(softMarkers());
    return;
  }
  const { correct, missed, items } = study.round;
  const total = items.length;
  const half = study.mode === 'name';
  const key = studyKey(study.kind, study.region, study.mode);
  const before = getStudyBest()[key];
  const isNewBest = recordStudyScore(study.kind, study.region, half ? Math.round(correct * 2) : correct, half ? total * 2 : total, study.mode);
  const prev = before ? (half ? `${formatPoints(before.best / 2)} / ${before.total / 2}` : `${before.best} / ${before.total}`) : '';
  const bestNote = !before ? ' First score saved.' : isNewBest ? ' New best!' : ` Best: ${prev}.`;
  const shown = missed.slice(0, 8).join(', ') + (missed.length > 8 ? `, and ${missed.length - 8} more` : '');
  ui.renderStudyBar({
    title: `${modeLabel(study.mode)} · ${kindLabel(study.kind)} · ${groupLabel(study.kind, study.region)}`,
    progress: 'Done',
    prompt: `Score: ${formatPoints(correct)} / ${total}.${bestNote}`,
    feedback: missed.length ? { text: `${half ? 'Not full marks' : 'Missed'}: ${shown}`, good: false } : { text: 'Perfect round!', good: true },
    actions: [
      { label: 'Again', primary: true, onClick: () => startStudy(study.kind, study.region, study.mode) },
      { label: 'Other set', onClick: openStudy },
      { label: 'Done', onClick: endStudy },
    ],
  });
}

/**
 * Leaving a round part-way loses it, so Escape, "/", Search and Study ask
 * first (team review 2026-11-03). Since 2026-11-13 (Jake) that is a pop-up
 * with "Leave anyway" / "Keep going"; before, it was a hint and a second
 * press within 4 s, which took three taps on a phone. A round not yet
 * started, or already finished, leaves at once.
 */
function okToLeaveStudy() {
  const study = state.study;
  if (!study) return true;
  const round = study.round;
  const started = round.index > 0 || round.answered;
  const finished = round.index >= round.items.length || (round.index === round.items.length - 1 && round.answered);
  return !started || finished;
}

/** Run `action` now, or after "Leave anyway" if a round would be lost. */
function leaveStudyThen(action) {
  if (okToLeaveStudy()) { action(); return; }
  ui.confirmLeaveStudy({ onLeave: () => { endStudy(); action(); } });
}

/** Leave study and put the model back the way the user had it. */
function endStudy() {
  cancelPendingStart();
  const study = state.study;
  if (!study) return;
  state.study = null;
  ui.hideStudyBar();
  document.body.classList.remove('studying');
  updateViewInset();
  const viewer = state.viewer;
  if (!viewer) return;
  viewer.onSelect(showTapped);
  viewer.setTapLayer(null);
  viewer.setDetail(null);
  viewer.setStudyScope(null);
  viewer.setMarkers([]);
  viewer.selectIds([]);
  viewer.select(null);
  for (const [id, on] of Object.entries(study.saved.layers)) {
    state.layerVisibility[id] = on;
    viewer.setLayerVisible(id, on);
  }
  state.peelDepth = study.saved.peel;
  viewer.setPeelDepth(state.peelDepth);
  if (study.saved.xray !== state.xray) setXrayState(study.saved.xray);
  refreshLayers();
  viewer.onMarkerTap(null);
  viewer.isolate(null);
  viewer.resetView();
}

/* ------------------------------------------------------------------ menu */
// The dropdown that holds every control (2026-10-14). Toggles (layers, Both
// sides, X-ray, Deep view) leave it open so several can be flipped in a row;
// one-shot actions (Search, Recentre, Credits) close it.
function isMenuOpen() { return !byId('menu').hidden; }
function setMenu(open) {
  const menu = byId('menu');
  if (menu.hidden === !open) return;
  menu.hidden = !open;
  byId('menuBtn').setAttribute('aria-expanded', String(open));
  if (open) {
    // Groups start folded each time (2026-11-14, Jake: less clutter).
    for (const d of menu.querySelectorAll('details.menu-group')) d.open = false;
    menu.querySelector('button:not([disabled]):not([hidden])')?.focus({ preventScroll: true });
  }
}

function wireMenu() {
  byId('menuBtn').addEventListener('click', () => setMenu(!isMenuOpen()));
  // Any press outside the menu closes it (including on the model itself).
  document.addEventListener('pointerdown', (event) => {
    if (isMenuOpen() && !event.target.closest('.menu-wrap')) setMenu(false);
  });
  byId('homeBtn').addEventListener('click', goHome);
  for (const id of ['homeBtn', 'studyBtn', 'searchBtn', 'resetViewBtn', 'creditsBtn']) {
    byId(id).addEventListener('click', () => setMenu(false));
  }
}

function wireInterface() {
  wireMenu();
  byId('studyBtn').addEventListener('click', openStudy);
  byId('searchBtn').addEventListener('click', () => leaveStudyThen(() => { endStudy(); ui.openSearch(); }));
  byId('searchClose').addEventListener('click', ui.closeSearch);
  byId('infoClose').addEventListener('click', closeInfoPanel);


  // Bilateral / unilateral selection (2026-10-09). Remembered between visits.
  const sidesBtn = byId('sidesBtn');
  const paintSides = () => {
    sidesBtn.classList.toggle('active', state.bilateral);
    sidesBtn.setAttribute('aria-pressed', String(state.bilateral));
  };
  paintSides();
  sidesBtn.addEventListener('click', () => {
    state.bilateral = !state.bilateral;
    setBilateral(state.bilateral);
    paintSides();
    // Re-run show() so the card title matches what is now lit.
    const current = state.viewer?.selectedId;
    if (state.viewer) state.viewer.setBilateral(state.bilateral);
    if (current) show(current);
    ui.flashHint(state.bilateral ? 'Selecting both sides together.' : 'Selecting one side at a time.');
  });

  // Panning (added 2026-08-01) means the model can be dragged well off centre,
  // so there has to be a way back that does not involve hunting for it.
  byId('resetViewBtn').addEventListener('click', () => {
    state.viewer?.resetView();
    ui.flashHint('View recentered.');
  });

  const input = byId('searchInput');
  input.addEventListener('input', () => {
    const query = sanitizeQuery(input.value);
    ui.renderSearchResults(ui.filterIndex(state.searchIndex, query), query, showAndFocus);
  });

  // Credits screen (2026-10-08): the full attribution CC BY-SA requires.
  // Clearing stored data moved in here 2026-10-14 (off the phone top bar).
  // It also resets the Both sides toggle, since clearAll() forgets that
  // setting - otherwise the button would show "on" with nothing stored.
  byId('creditsBtn').addEventListener('click', () => ui.renderCredits({
    onClearData: () => {
      clearAll();
      if (state.bilateral) {
        state.bilateral = false;
        paintSides();
        state.viewer?.setBilateral(false);
      }
      ui.flashHint('Stored history cleared.');
    },
  }));

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (isMenuOpen()) { setMenu(false); byId('menuBtn').focus(); return; }
      if (ui.closeCredits()) return;
      if (ui.closeStudyPicker()) { byId('menuBtn').focus(); return; }
      if (ui.closeLeaveDialog()) return; // Escape on the pop-up = keep going
      if (state.study) { leaveStudyThen(endStudy); return; }
      if (ui.isSearchOpen()) ui.closeSearch();
      else closeInfoPanel();
    }
    // "/" is the conventional focus-search shortcut; ignore it while typing.
    if (event.key === '/' && !['INPUT', 'TEXTAREA'].includes(event.target.tagName)) {
      event.preventDefault();
      setMenu(false);
      leaveStudyThen(() => { endStudy(); ui.openSearch(); });
    }
  });

  const recents = getRecents();
  // Panning has no visible affordance, so first-time users are told once.
  if (recents.length) ui.flashHint(`Last viewed: ${recents[0]}`);
  else if (hasAcknowledgedDisclaimer()) firstRunHint();
}

function firstRunHint() {
  // Mouse and trackpad wording on computers (Microsoft Store beta, 2026-11-14); touch wording on phones.
  const touch = window.matchMedia('(pointer: coarse)').matches;
  ui.flashHint(touch
    ? 'Tap a muscle or bone, or Menu > Search · drag to rotate · pinch to zoom · two fingers to move'
    : 'Click a muscle or bone, or Menu > Search · drag to rotate · scroll to zoom · right-drag to move', 7000);
}

/**
 * Anything that escapes a try/catch still reaches the user as plain language,
 * with the real error kept in the console for debugging.
 */
window.addEventListener('error', (event) => {
  ui.showError('The app hit an unexpected error. Reloading usually fixes it.', {
    detail: event.error || event.message,
  });
});
window.addEventListener('unhandledrejection', (event) => {
  ui.showError('The app hit an unexpected error. Reloading usually fixes it.', {
    detail: event.reason,
  });
});

boot();

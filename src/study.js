/**
 * study.js - the study section (2026-11-02, Jake). Pure logic, no DOM and no
 * three.js, so every rule here is tested in Node against the real model and
 * database.
 *
 * First version: "Find it" - the app names a structure, the user taps it on
 * the 3D model. Two subjects (muscles, bones), nine body regions chosen by
 * Jake: head, thorax, upper arm, lower arm (wrist included), hand, hip, upper
 * leg, lower leg (ankle included), foot. Hip was split out of the upper leg
 * on 2026-11-02 at Jake's request: the gluteals, iliopsoas, tensor fasciae
 * latae and the deep six rotators, and the bony pelvis (hip bone, sacrum,
 * coccyx); the thigh muscles (quadriceps, hamstrings, adductors, gracilis,
 * sartorius, pectineus) stay in the upper leg.
 *
 * Region rules (Jake's answers, 2026-11-02):
 * - Neck goes with the head; back, abdomen and the rest of the spine go with
 *   the thorax.
 * - Shoulder and hip are split by attachment: muscles that only move the
 *   scapula count as thorax, muscles that move the arm count as upper arm;
 *   at the hip, muscles acting only on the spine or pelvis count as thorax,
 *   muscles that move the thigh count as upper leg.
 * - Bones have no attachments to split by, so the shoulder girdle (scapula,
 *   clavicle) goes with the upper arm; the hip bone, sacrum and coccyx form
 *   the hip.
 *   The carpals are bones of the hand and every tarsal, the talus included,
 *   is a bone of the foot (2026-11-04, Jake, decision D1 of the 11-03 team
 *   review - how Moore and Gray's teach them; it was lower arm / lower leg).
 *
 * Left out of Find it, because they cannot be tapped fairly: teeth, the ear
 * ossicles, bones hidden inside the skull (inferior nasal concha, palatine,
 * vomer) and the foot sesamoids. Muscles with no 3D model drop out by
 * themselves: an item is built only from meshes that are in the scene.
 * Eight throat and jaw muscles are also left out for now (2026-11-04, decision
 * D3): the team review measured 0 visible pixels for each from the front, the
 * back and every Peel depth, so a round could not be fair. They stay in
 * Search and on the cards.
 */

import { classifyBone, findMuscleRecord, prettyName } from './anatomy.js?v=d6ad4c024faf';

export const STUDY_KINDS = Object.freeze([
  { id: 'muscles', label: 'Muscles' },
  { id: 'bones', label: 'Bones' },
  // Offered again 2026-11-11 (Jake: "I want all the bony landmarks on there").
  // Add `hidden: true` to take a subject out of the picker.
  { id: 'landmarks', label: 'Landmarks' },
]);

/**
 * How a question is asked (2026-11-04, Jake). Find it: the app names a
 * structure and the user taps it. Name it: the app shows the structure and
 * the user types its name; spelling counts (see gradeName).
 */
export const STUDY_MODES = Object.freeze([
  { id: 'find', label: 'Find it' },
  { id: 'name', label: 'Name it' },
]);

export const STUDY_REGIONS = Object.freeze([
  { id: 'head', label: 'Head' },
  { id: 'thorax', label: 'Thorax' },
  { id: 'upperArm', label: 'Upper arm' },
  { id: 'lowerArm', label: 'Lower arm' },
  { id: 'hand', label: 'Hand' },
  { id: 'hip', label: 'Hip' },
  { id: 'upperLeg', label: 'Upper leg' },
  { id: 'lowerLeg', label: 'Lower leg' },
  { id: 'foot', label: 'Foot' },
]);

const REGION_IDS = new Set(STUDY_REGIONS.map((r) => r.id));

/** Database section -> region, for sections that sit wholly in one region. */
const SECTION_REGION = Object.freeze({
  'Shoulder Girdle': 'thorax',            // these muscles only move the scapula
  'Shoulder Joint': 'upperArm',           // these move the arm
  'Neck and Atlanto-Occipital Joints': 'head',
  'Back - Spinal Joints': 'thorax',
  'Abdominal and Respiratory': 'thorax',
  'Pelvic Girdle and Hip Joint': 'upperLeg',
  'Face and Scalp': 'head',
  'Muscles of Mastication': 'head',
  'Eye (Extraocular)': 'head',
  'Tongue': 'head',
  'Suprahyoid and Infrahyoid': 'head',
});

/** Muscles placed by where they lie rather than by their database section. */
const MUSCLE_OVERRIDES = Object.freeze({
  // Elbow section: the arm muscles sit in the upper arm, the rest in the forearm.
  BicepsBrachii: 'upperArm', Brachialis: 'upperArm', TricepsBrachii: 'upperArm',
  Brachioradialis: 'lowerArm', PronatorTeres: 'lowerArm', PronatorQuadratus: 'lowerArm',
  Supinator: 'lowerArm', Anconeus: 'lowerArm',
  // Hip section: psoas minor acts only on the spine and pelvis.
  PsoasMinor: 'thorax',
  // The hip region (2026-11-02): gluteals, iliopsoas, TFL and the deep six.
  Iliacus: 'hip', PsoasMajor: 'hip', GluteusMaximus: 'hip', GluteusMedius: 'hip', 'Gluteus Minimus': 'hip',
  TensorFasciaeLatae: 'hip', Piriformis: 'hip', 'Gemellus Superior': 'hip', 'Obturator Internus': 'hip',
  'Gemellus Inferior': 'hip', 'Obturator Externus': 'hip', 'Quadratus Femoris': 'hip',
  // Knee section.
  VastusLateralis: 'upperLeg', VastusIntermedius: 'upperLeg', VastusMedialis: 'upperLeg',
  Popliteus: 'lowerLeg',
});

/** Intrinsic muscles of the hand; every other wrist/hand muscle is a forearm muscle. */
const HAND_INTRINSIC = new Set([
  'AbductorPollicisBrevis', 'OpponensPollicis', 'FlexorPollicisBrevis', 'AbductorDigitiMinimi',
  'FlexorDigitiMinimi', 'OpponensDigitiMinimi', 'AdductorPollicis', 'Dorsal Interossei (Hand)',
  'Palmar Interossei (Hand)', 'Lumbricals (Hand)',
]);

/** Intrinsic muscles of the foot; every other ankle/foot muscle is a leg muscle. */
const FOOT_INTRINSIC = new Set([
  'FlexorDigitorumBrevis', 'Abductor Digiti Minimi', 'FlexorHallucisBrevis', 'AbductorHallucis',
  'FlexorDigitiMinimi (Foot)', 'QuadratusPlantae', 'Lumbricals (Foot)', 'AdductorHallucis',
  'PlantarInterossei', 'Dorsal Interossei (Foot)', 'ExtensorDigitorumBrevis',
]);

/** Region id for a muscle record, or null if it is not placed. */
export function muscleRegion(record) {
  if (!record || typeof record.name !== 'string') return null;
  if (MUSCLE_OVERRIDES[record.name]) return MUSCLE_OVERRIDES[record.name];
  if (record.section === 'Wrist and Hand Joints') return HAND_INTRINSIC.has(record.name) ? 'hand' : 'lowerArm';
  if (record.section === 'Ankle and Foot Joints') return FOOT_INTRINSIC.has(record.name) ? 'foot' : 'lowerLeg';
  return SECTION_REGION[record.section] || null;
}

/** Muscles that cannot be seen from any view the app frames (decision D3). */
export const MUSCLE_EXCLUDED = new Set([
  'Genioglossus', 'Geniohyoid', 'Hyoglossus', 'Mylohyoid', 'Stylohyoid', 'Thyrohyoid', 'Sternothyroid',
  'LateralPterygoid',
]);

/**
 * Question labels for muscles whose database name does not read well
 * (2026-11-04, team review #7). Database names are mesh lookup keys and stay
 * unchanged; these are display only. Terminologia Anatomica terms.
 */
const MUSCLE_LABELS = Object.freeze({
  'AbductorDigitiMinimi': 'Abductor Digiti Minimi (Hand)',
  'Abductor Digiti Minimi': 'Abductor Digiti Minimi (Foot)',
  'FlexorDigitiMinimi': 'Flexor Digiti Minimi Brevis (Hand)',
  'FlexorDigitiMinimi (Foot)': 'Flexor Digiti Minimi Brevis (Foot)',
  'ObliquusCapitis(SuperiorandInferior)': 'Obliquus Capitis (Superior and Inferior)',
  'RectusCapitisPosterior(MajorandMinor)': 'Rectus Capitis Posterior (Major and Minor)',
  'Scalenes(Anterior,Middle,Posterior)': 'Scalenes (Anterior, Middle, Posterior)',
  'Peroneus(Fibularis)Brevis': 'Fibularis (Peroneus) Brevis',
  'Peroneus(Fibularis)Longus': 'Fibularis (Peroneus) Longus',
  'Peroneus(Fibularis)Tertius': 'Fibularis (Peroneus) Tertius',
  'ErectorSpinae:Iliocostalis(Lumborum,Thoracis,Cervicis)': 'Erector Spinae: Iliocostalis',
  'ErectorSpinae:Longissimus(Thoracis,Cervicis,Capitis)': 'Erector Spinae: Longissimus',
  'ErectorSpinae:Spinalis(Thoracis,Cervicis)': 'Erector Spinae: Spinalis',
  'Transverse Abdominis': 'Transversus Abdominis',
  'TransverseThoracis': 'Transversus Thoracis',
  'Rhomboids(major&minor)': 'Rhomboids (Major and Minor)',
  'Trapezius(upper)': 'Trapezius (Upper)',
  'Trapezius(middle)': 'Trapezius (Middle)',
  'Trapezius(lower)': 'Trapezius (Lower)',
  'Deltoid(anteriorhead)': 'Deltoid (Anterior Head)',
  'Deltoid(middlehead)': 'Deltoid (Middle Head)',
  'Deltoid(posteriorhead)': 'Deltoid (Posterior Head)',
  'PectoralisMajor(clavicularhead)': 'Pectoralis Major (Clavicular Head)',
  'PectoralisMajor(sternalhead)': 'Pectoralis Major (Sternal Head)',
});

/** The name a muscle is asked by, and named by in Study feedback. */
export function studyMuscleLabel(name) {
  return MUSCLE_LABELS[name] || studyLabel(prettyName(name));
}

/** Bones that cannot be tapped fairly (hidden or tiny) - not asked in Find it. */
const BONE_EXCLUDED = new Set(['Inferior nasal concha', 'Palatine bone', 'Vomer', 'Sesamoid bones of foot']);

/** A bone's display name without its side, e.g. "Femur (Left)" -> "Femur". */
export function boneBaseName(display) {
  return String(display || '').replace(/ \((Left|Right)\)$/, '');
}

/** Region id for a classifyBone() result, or null if it is not asked. */
export function boneRegion(bone) {
  if (!bone) return null;
  if (bone.type === 'Tooth' || bone.type === 'Auditory ossicle') return null;
  const name = boneBaseName(bone.display);
  if (BONE_EXCLUDED.has(name)) return null;
  switch (bone.region) {
    case 'Head': case 'Neck': return 'head';
    case 'Thorax': case 'Lumbar': return 'thorax';
    case 'Pelvis': return 'hip';
    case 'Shoulder girdle': return 'upperArm';
    case 'Upper limb': return name === 'Humerus' ? 'upperArm' : 'lowerArm';
    case 'Wrist': return 'hand';
    case 'Hand': return 'hand';
    case 'Lower limb': return (name === 'Femur' || name === 'Patella') ? 'upperLeg' : 'lowerLeg';
    case 'Foot': return 'foot';
    default: return null;
  }
}

/**
 * Everything that can be asked, from the meshes actually in the scene:
 * kind -> region -> [{ key, label, ids }]. One item per structure, both sides
 * together (`ids` holds every scene id that counts as a correct tap).
 */
export function buildStudyCatalog(sceneIds, muscleIndex) {
  const catalog = { muscles: {}, bones: {} };
  for (const kind of Object.keys(catalog)) {
    for (const region of REGION_IDS) catalog[kind][region] = new Map();
  }
  for (const id of sceneIds) {
    const bone = classifyBone(id);
    if (bone) {
      const region = boneRegion(bone);
      if (!region) continue;
      const key = boneBaseName(bone.display);
      addTo(catalog.bones[region], key, key, id);
      continue;
    }
    const hit = findMuscleRecord(muscleIndex, id);
    if (!hit) continue;
    if (MUSCLE_EXCLUDED.has(hit.record.name)) continue;
    const region = muscleRegion(hit.record);
    if (!region) continue;
    addTo(catalog.muscles[region], hit.record.name, studyMuscleLabel(hit.record.name), id);
  }
  const out = { muscles: {}, bones: {} };
  for (const kind of Object.keys(catalog)) {
    for (const [region, items] of Object.entries(catalog[kind])) {
      out[kind][region] = [...items.values()].sort((a, b) => a.label.localeCompare(b.label));
    }
  }
  return out;
}

function addTo(map, key, label, id) {
  if (!map.has(key)) map.set(key, { key, label: studyLabel(label), ids: [] });
  map.get(key).ids.push(id);
}

/** Label for the question: drop the database's group tag, e.g. "(*rotator cuff muscle group)". */
export function studyLabel(label) {
  return String(label).replace(/\s*\(\*[^)]*\)/, '').trim();
}

/** Fisher-Yates shuffle, with an injectable random source for tests. */
export function shuffled(items, rand = Math.random) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** A fresh round over the given items. */
export function newRound(items, rand = Math.random) {
  return { items: shuffled(items, rand), index: 0, correct: 0, missed: [], answered: false };
}

export function currentItem(round) {
  return round && round.index < round.items.length ? round.items[round.index] : null;
}

/**
 * Record a tap. Either side counts. Returns { correct, item } or null if the
 * question was already answered. A tap is one attempt: right or wrong, the
 * question is then answered and the caller shows the result.
 */
export function answerTap(round, tappedId) {
  const item = currentItem(round);
  if (!item || round.answered) return null;
  const correct = item.ids.includes(tappedId);
  round.answered = true;
  if (correct) round.correct += 1; else round.missed.push(item.label);
  return { correct, item };
}

/** "Show me": reveal the answer, counted as missed. */
export function giveUp(round) {
  const item = currentItem(round);
  if (!item || round.answered) return null;
  round.answered = true;
  round.missed.push(item.label);
  return { correct: false, item };
}

/** Move to the next question. Returns false when the round is over. */
export function nextQuestion(round) {
  if (!round) return false;
  round.index += 1;
  round.answered = false;
  return round.index < round.items.length;
}

/** Which item a scene id belongs to, for "That was the ..." feedback. */
export function itemForId(items, id) {
  return items.find((item) => item.ids.includes(id)) || null;
}


/* ------------------------------------------------------- bony landmarks -- */
// Landmark study (2026-11-04, Jake). Positions come from Z-Anatomy's own
// landmark pointers, matched to the Section 11 bone cards by
// "03 Testing & Review/(C) landmarks_2026-11-04/(C) extract_landmarks.py".
// Groups are the bone cards, not body regions.

export const LANDMARK_GROUPS = Object.freeze([
  { id: 'clavicle', label: 'Clavicle' },
  { id: 'scapula', label: 'Scapula' },
  { id: 'humerus', label: 'Humerus' },
  { id: 'radius', label: 'Radius' },
  { id: 'ulna', label: 'Ulna' },
  { id: 'hand', label: 'Hand' },
  { id: 'atlasaxis', label: 'Atlas and axis' },
  { id: 'cervical', label: 'Cervical vertebra' },
  { id: 'thoracic', label: 'Thoracic vertebra' },
  { id: 'lumbar', label: 'Lumbar vertebra' },
  { id: 'hip', label: 'Hip bone' },
  { id: 'sacrum', label: 'Sacrum' },
  { id: 'femur', label: 'Femur' },
  { id: 'patella', label: 'Patella' },
  { id: 'tibia', label: 'Tibia' },
  { id: 'fibula', label: 'Fibula' },
  { id: 'foot', label: 'Foot' },
]);

/** Items asked in a mode: spaces (a foramen) have no bone to tap, so Find it leaves them out (2026-11-11). */
export function itemsForMode(items, mode) {
  return mode === 'find' ? items.filter((item) => !item.space) : items;
}

/** The groups a subject is studied by: body regions, or bone cards for landmarks. */
export function studyGroups(kind) {
  return kind === 'landmarks' ? LANDMARK_GROUPS : STUDY_REGIONS;
}

const LANDMARK_GROUP_IDS = new Set(LANDMARK_GROUPS.map((g) => g.id));

/**
 * Validate landmarks.json and build group -> [item]. An item is
 * { key, label, alt, ids, points } where points maps each scene id to a
 * model-space [x, y, z]. Points for bones not in the scene are dropped. Any
 * malformed entry rejects the whole file (returns null), like parseLayerMap,
 * so a damaged file turns the feature off rather than asking wrong questions.
 */
export function parseLandmarks(raw, sceneIds) {
  if (!raw || !Array.isArray(raw.landmarks)) return null;
  const scene = new Set(sceneIds);
  const out = {};
  for (const g of LANDMARK_GROUPS) out[g.id] = [];
  const seen = new Set();
  for (const lm of raw.landmarks) {
    if (!lm || typeof lm !== 'object') return null;
    const { card, label, za, points, normals, whole, space } = lm;
    if (!LANDMARK_GROUP_IDS.has(card)) return null;
    if (whole != null && typeof whole !== 'boolean') return null;
    if (space != null && typeof space !== 'boolean') return null;
    if (whole && space) return null;
    if (typeof label !== 'string' || !label || label.length > 80) return null;
    if (za != null && (typeof za !== 'string' || za.length > 120)) return null;
    if (!points || typeof points !== 'object' || Array.isArray(points)) return null;
    const key = `${card}:${label}`;
    if (seen.has(key)) return null;
    seen.add(key);
    if (normals != null && (typeof normals !== 'object' || Array.isArray(normals))) return null;
    const kept = {};
    const facing = {};
    for (const [id, p] of Object.entries(points)) {
      if (typeof id !== 'string' || id.length > 128) return null;
      if (!Array.isArray(p) || p.length !== 3 || !p.every((v) => Number.isFinite(v) && Math.abs(v) < 5000)) return null;
      const n = normals ? normals[id] : null;
      if (n != null && (!Array.isArray(n) || n.length !== 3 || !n.every((v) => Number.isFinite(v) && Math.abs(v) <= 1.01))) return null;
      if (scene.has(id)) { kept[id] = p; if (n) facing[id] = n; }
    }
    const ids = Object.keys(kept);
    if (!ids.length) continue;
    out[card].push({ key, label, alt: za || null, ids, points: kept, normals: facing, whole: Boolean(whole), space: Boolean(space) });
  }
  for (const g of Object.keys(out)) out[g].sort((a, b) => a.label.localeCompare(b.label));
  return out;
}

function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/** Taps further than this (model units, about mm) from every landmark count for none. */
export const LANDMARK_TAP_MAX = 50;

/** Landmarks whose surface faces further from the tapped surface than this (cosine) are on another side of the bone. */
export const LANDMARK_FACING_MIN = -0.3;

/**
 * Which landmark a tap on bone `id` at model-space `point` is nearest to,
 * among `items` (the group's landmarks). Returns { item, distance } or null.
 * A landmark is stored as one point, so a tap counts for the NEAREST one:
 * that keeps neighbours (lateral condyle vs lateral epicondyle) apart
 * without a fixed radius that would be too big for one and too small for
 * another. With the tapped surface's `normal`, landmarks on the far side of
 * the bone are left out: a tap on the front of the femur is not "nearest the
 * popliteal surface" just because the bone is thin there (found 2026-11-04).
 */
export function nearestLandmark(items, id, point, max = LANDMARK_TAP_MAX, normal = null) {
  if (!Array.isArray(point) || point.length !== 3) return null;
  const n = Array.isArray(normal) && normal.length === 3 && normal.every(Number.isFinite) ? normal : null;
  const midline = isMidlineBone(id);
  let best = null;
  for (const item of items) {
    // Whole bones are matched by bone, spaces are never tapped (2026-11-11).
    if (item.whole || item.space) continue;
    const p = item.points[id];
    if (!p) continue;
    const ln = item.normals && item.normals[id];
    // A bone on the midline (a vertebra, the sacrum) has its paired features
    // stored once, on one side; the twin on the other side is the mirror image
    // and a tap there counts too (team review 2026-11-12, A4; "Either side counts").
    const spots = [[p, ln]];
    if (midline) spots.push([mirrorX(p), ln ? [-ln[0], ln[1], ln[2]] : ln]);
    for (const [q, qn] of spots) {
      if (n && qn && n[0] * qn[0] + n[1] * qn[1] + n[2] * qn[2] < LANDMARK_FACING_MIN) continue;
      const d = dist3(q, point);
      if (!best || d < best.distance) best = { item, distance: d };
    }
  }
  return best && best.distance <= max ? best : null;
}

/**
 * The model's midline (x, model units). The left-side bones are mirror copies
 * of the right about this plane (checked 2026-11-12: every left/right landmark
 * pair mirrors to within 0.05 mm).
 */
export const MIDLINE_X = -34.0;

/** Mirror a model-space point across the midline. */
export function mirrorX(p) {
  return [2 * MIDLINE_X - p[0], p[1], p[2]];
}

/** True for a bone with no left/right copy (vertebrae, sacrum, coccyx). */
export function isMidlineBone(id) {
  return typeof id === 'string' && !/_[lr]_ZA$|_(left|right)$/.test(id);
}

/** Record a landmark tap. Same contract as answerTap; also returns `nearest`. */
export function answerLandmarkTap(round, id, point, normal = null) {
  const item = currentItem(round);
  if (!item || round.answered) return null;
  // A whole-bone item (2026-11-11: "Lunate", "Metacarpals") is answered by a
  // tap anywhere on its bones. Otherwise the nearest point landmark decides;
  // a tap on a bone with no point landmark near it falls back to the
  // whole-bone item for that bone, so the feedback can name it.
  let nearest = null;
  if (item.whole && item.ids.includes(id)) nearest = { item, distance: 0 };
  else {
    nearest = nearestLandmark(round.items, id, point, LANDMARK_TAP_MAX, normal);
    if (!nearest) {
      const bone = round.items.find((i) => i.whole && i.ids.includes(id));
      if (bone) nearest = { item: bone, distance: 0 };
    }
  }
  const correct = Boolean(nearest && nearest.item === item);
  round.answered = true;
  if (correct) round.correct += 1; else round.missed.push(item.label);
  return { correct, item, nearest: nearest ? nearest.item : null };
}

/** Record a tap on a landmark's dot (2026-11-11): the dot tapped is the answer given. */
export function answerLandmarkPick(round, key) {
  const item = currentItem(round);
  if (!item || round.answered) return null;
  const picked = round.items.find((i) => i.key === key) || null;
  if (!picked) return null;
  const correct = picked === item;
  round.answered = true;
  if (correct) round.correct += 1; else round.missed.push(item.label);
  return { correct, item, nearest: picked };
}

/* ---------------------------------------------- landmark areas (detail) -- */
// The first app update (2026-11-19, Jake): on a detailed bone each landmark is
// an AREA of the surface (data/landmark_regions.json), shown as a highlight
// instead of a dot, and a tap counts for the area under the finger.

/**
 * Validate landmark_regions.json against the landmark catalog. Returns
 * Map key -> { key, parts: [{ mesh, vertices: Uint32Array, all }], mesh, vertices,
 * size, centre, view, space } or null
 * if anything is malformed. `vertexCounts` ({ meshId: count }), when given,
 * must match the file's own record of the detailed meshes, so a region file
 * written for another build of the .glb is refused rather than painting the
 * wrong triangles. `cards` (2026-11-25, one detailed file per card), when
 * given, limits the result - and the vertex-count check - to those cards'
 * areas, so a card can be used as soon as its own bone has loaded.
 */
export function parseLandmarkRegions(raw, catalog, vertexCounts = null, cards = null) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.regions)) return null;
  const meshes = raw.metadata && raw.metadata.meshes;
  if (!meshes || typeof meshes !== 'object') return null;
  const wanted = cards ? new Set(cards) : null;
  const list = wanted ? raw.regions.filter((r) => r && wanted.has(r.card)) : raw.regions;
  if (wanted && !list.length) return null;
  // An area is one surface patch ({ mesh, vertices }) or, for a whole bone or
  // a row of bones (the hand and foot cards: "Lunate", "Proximal phalanges"),
  // several ({ parts: [{ mesh, vertices }] }) - team review 2026-11-28, B6.
  const partsOf = (r) => (r && Array.isArray(r.parts) ? r.parts : r ? [{ mesh: r.mesh, vertices: r.vertices, ...(r.all != null ? { all: r.all } : {}) }] : []);
  if (vertexCounts) {
    const used = wanted ? new Set(list.flatMap((r) => partsOf(r).map((p) => p && p.mesh))) : new Set(Object.keys(meshes));
    for (const id of used) {
      const info = meshes[id];
      if (!info || vertexCounts[id] !== info.vertices) return null;
    }
  }
  const known = new Map();
  for (const items of Object.values(catalog || {})) for (const item of items) known.set(item.key, item);
  const out = new Map();
  const vec = (v, lim) => Array.isArray(v) && v.length === 3 && v.every((x) => Number.isFinite(x) && Math.abs(x) <= lim);
  for (const r of list) {
    if (!r || typeof r !== 'object') return null;
    const key = `${r.card}:${r.label}`;
    const item = known.get(key);
    if (!item || out.has(key)) return null;
    if (r.parts != null && (r.mesh != null || r.vertices != null || r.all != null)) return null;
    const raws = partsOf(r);
    if (!raws.length || raws.length > 64) return null;
    const parts = [];
    for (const p of raws) {
      if (!p || typeof p !== 'object') return null;
      const count = meshes[p.mesh] && meshes[p.mesh].vertices;
      if (!Number.isInteger(count) || !item.ids.includes(p.mesh)) return null;
      if (parts.some((q) => q.mesh === p.mesh)) return null;
      // { mesh, all: true } is the whole bone, without listing every vertex
      // (team review 2026-12-17, B2-5: the hand's 27 bones would bloat the file).
      if (p.all != null) {
        if (p.all !== true || p.vertices != null) return null;
        parts.push({ mesh: p.mesh, vertices: Uint32Array.from({ length: count }, (_, i) => i), all: true });
        continue;
      }
      if (!Array.isArray(p.vertices) || !p.vertices.length) return null;
      if (!p.vertices.every((v) => Number.isInteger(v) && v >= 0 && v < count)) return null;
      parts.push({ mesh: p.mesh, vertices: Uint32Array.from(p.vertices).sort(), all: false });
    }
    if (!vec(r.centre, 5000) || !vec(r.view, 1.01)) return null;
    const size = parts.reduce((n, p) => n + p.vertices.length, 0);
    out.set(key, { key, parts, mesh: parts[0].mesh, vertices: parts[0].vertices, size, centre: r.centre, view: r.view, space: Boolean(r.space) });
  }
  return out;
}

/**
 * Do the landmark areas cover every item of the round (so it can use them)?
 * Whole-bone items need an area too (team review 2026-11-28, B6): on a
 * detailed bone they are painted like any other area - lighting them with
 * selectIds() would turn the other areas off.
 */
export function regionsCover(items, regions) {
  return Boolean(regions) && items.length > 0 && items.every((i) => regions.has(i.key));
}

/**
 * Which landmark areas a tapped triangle (three vertex indices of `mesh`)
 * lies in. With `bary` (the tap's barycentric weights in that triangle) an
 * area counts when the weights of its corners add up to >= 0.5 - the same
 * line the shader paints the area's edge on (team review 2026-11-28, B10),
 * so a tap counts exactly where the area is drawn. Without it, when two of
 * the three corners are in it. Smallest area first, so a tubercle on an
 * arch is named before the arch.
 */
export function regionsAtFace(regions, keys, mesh, face, bary = null) {
  const weights = Array.isArray(bary) && bary.length === 3 && bary.every(Number.isFinite) ? bary : null;
  if (!Array.isArray(face) || face.length !== 3) return [];
  const hits = [];
  for (const key of keys) {
    const r = regions.get(key);
    if (!r || r.space) continue;
    const part = (r.parts || [r]).find((p) => p.mesh === mesh);
    if (!part) continue;
    let n = 0;
    let w = 0;
    face.forEach((v, i) => { if (binaryHas(part.vertices, v)) { n += 1; if (weights) w += weights[i]; } });
    if (weights ? w >= 0.5 : n >= 2) hits.push(r);
  }
  const size = (r) => r.size ?? r.vertices.length;
  hits.sort((a, b) => size(a) - size(b));
  return hits.map((r) => r.key);
}

function binaryHas(sorted, v) {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] === v) return true;
    if (sorted[mid] < v) lo = mid + 1; else hi = mid - 1;
  }
  return false;
}

/**
 * Find it on a detailed bone: the tap lies in the areas `hitKeys` (smallest
 * first). Correct when the asked landmark's area is among them - an arch
 * includes its tubercle - otherwise the answer names the smallest area tapped,
 * or none. Returns { correct, item, nearest } like answerLandmarkPick().
 */
export function answerLandmarkRegion(round, hitKeys) {
  const item = currentItem(round);
  if (!item || round.answered) return null;
  const keys = Array.isArray(hitKeys) ? hitKeys : [];
  const correct = keys.includes(item.key);
  const nearest = correct ? item : round.items.find((i) => i.key === keys[0]) || null;
  round.answered = true;
  if (correct) round.correct += 1; else round.missed.push(item.label);
  return { correct, item, nearest };
}

/* ------------------------------------------------------ Name it grading -- */
// Spelling counts (2026-11-04, Jake: "half credit if close"). Exact name =
// 1 point; one or two letters off = 1/2 point with the right spelling shown;
// anything else = 0. Capitals, spaces, hyphens, word order and small words
// ("of", "the") never cost anything; neither does leaving off a word in
// brackets when nothing else in the round shares the rest of the name.

const ORDINAL_WORDS = {
  first: '1st', second: '2nd', third: '3rd', fourth: '4th', fifth: '5th', sixth: '6th',
  seventh: '7th', eighth: '8th', ninth: '9th', tenth: '10th', eleventh: '11th', twelfth: '12th',
};
const PHRASES = [
  [/\bbig toe\b|\bgreat toe\b|\bhallux\b/g, '1st toe'], [/\blittle toe\b/g, '5th toe'],
  [/\bthumb\b/g, '1st finger'], [/\bindex finger\b/g, '2nd finger'], [/\bmiddle finger\b/g, '3rd finger'],
  [/\bring finger\b/g, '4th finger'], [/\blittle finger\b|\bpinky\b/g, '5th finger'],
  [/&/g, ' and '], [/\bperoneal\b/g, 'fibular'],
];
const FILLER = new Set(['of', 'the', 'and', 'a', 'muscle', 'muscles', 'bone', 'vertebra']);

function ordinal(n) {
  const v = Number(n);
  const t = v % 100;
  if (t >= 11 && t <= 13) return `${v}th`;
  return v + ({ 1: 'st', 2: 'nd', 3: 'rd' }[v % 10] || 'th');
}

/** Words of a name, normalised for comparison. */
export function nameTokens(text) {
  let s = String(text || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
  // "Lister's", "Listers" and "Lister’s" are one word (team review 2026-11-12).
  s = s.replace(/['’ʼ`]/g, '');
  for (const [re, to] of PHRASES) s = s.replace(re, to);
  return s.replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean)
    .map((w) => ORDINAL_WORDS[w] || (/^\d+$/.test(w) ? ordinal(w) : w))
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))
    .filter((w) => !FILLER.has(w));
}

const sortedKey = (tokens) => [...tokens].sort().join(' ');

/** Every written form of a label that counts as that name (before ambiguity checks). */
export function nameForms(label, extra = [], { bracketAlone = false } = {}) {
  const forms = new Set();
  // Each form is kept twice: words sorted (word order is free), and the words
  // run together in written order, so "sterno-cleidomastoid" and "supra
  // scapular notch" match (team review 2026-11-12, A5).
  const add = (t) => {
    const k = nameTokens(t);
    if (!k.length) return;
    forms.add(sortedKey(k));
    if (k.length > 1) forms.add(k.join(''));
  };
  for (const text of [label, ...extra]) {
    if (!text) continue;
    add(text);
    // Landmarks: what is in the brackets is a name on its own when it is an
    // abbreviation or a phrase - "ASIS", "odontoid process", "median sacral
    // crest" - not a single word saying which bone ("(axis)") (A8).
    if (bracketAlone) {
      for (const m of text.matchAll(/\(([^)]*)\)/g)) {
        const inner = m[1].trim();
        if (/^[A-Z]{2,5}$/.test(inner) || inner.split(/\s+/).length >= 2) add(inner);
      }
    }
    add(text.replace(/\([^)]*\)/g, ' '));            // leave the bracket off
    add(text.replace(/[()]/g, ' '));                 // bracket words inline
    const sub = text.match(/^(.*?)(\S+) \((\S+)\)(\s+\S.*)$/); // "Fibularis (Peroneus) Longus"
    if (sub) add(sub[1] + sub[3] + sub[4]);
    const colon = text.indexOf(':');                 // "Erector Spinae: Iliocostalis"
    if (colon > 0) add(text.slice(colon + 1));
    if (/\([^)]*\bhead\b[^)]*\)/i.test(text)) {     // "Deltoid (Anterior Head)" -> "anterior deltoid"
      add(text.replace(/\bhead\b/gi, ' ').replace(/[()]/g, ' '));
    }
  }
  return forms;
}

/** Explicit other names a person may fairly write (common, correct synonyms). */
const NAME_ALIASES = Object.freeze({
  'Atlas (C1)': ['C1', 'Atlas'], 'Axis (C2)': ['C2', 'Axis'],
  'Hip bone (os coxae)': ['Os coxae', 'Coxal bone', 'Innominate bone', 'Pelvic bone'],
  'Manubrium of sternum': ['Manubrium'], 'Body of sternum': ['Sternal body', 'Gladiolus'],
  'Xiphoid process': ['Xiphoid'], 'Patella': ['Kneecap'], 'Clavicle': ['Collarbone', 'Collar bone'],
  'Scapula': ['Shoulder blade'], 'Talus': ['Astragalus'],
  // One mesh holds both muscles, so naming either one names what is shown.
  'Rhomboids (Major and Minor)': ['Rhomboid', 'Rhomboid major', 'Rhomboid minor'],
  'Obliquus Capitis (Superior and Inferior)': ['Obliquus capitis superior', 'Obliquus capitis inferior'],
  'Rectus Capitis Posterior (Major and Minor)': ['Rectus capitis posterior major', 'Rectus capitis posterior minor'],
  'Scalenes (Anterior, Middle, Posterior)': ['Scalene', 'Anterior scalene', 'Middle scalene', 'Posterior scalene', 'Scalenus anterior', 'Scalenus medius', 'Scalenus posterior'],
  'Intrinsic Tongue Muscles': ['Intrinsic muscles of the tongue'],
  // Sacrum card (team review 2026-11-12, sme): its two short labels by their usual names.
  'Foramina': ['Sacral foramina'],
  'Articulating facets': ['Superior articular process', 'Superior articular facets'],
});

/**
 * Terminologia Anatomica names for card labels that use an older or common
 * name (team review 2026-11-28, trust; Jake: accept both, labels unchanged).
 * Keyed by card:label, because the same label means different things on
 * different cards (e.g. "Styloid process" on the radius vs the fibula).
 */
const KEY_ALIASES = Object.freeze({
  'atlasaxis:Superior articular process (atlas)': ['Superior articular facet of atlas', 'Superior articular surface of atlas', 'Superior articular surface', 'Superior articular facet', 'Superior articular facet of lateral mass of atlas'],
  'atlasaxis:Inferior articular process (atlas)': ['Inferior articular facet of atlas', 'Inferior articular surface of atlas', 'Inferior articular surface', 'Inferior articular facet', 'Inferior articular facet of lateral mass of atlas'],
  // The axis has the same pairs: the bare names fit both bones, so they ask which one (team review 2026-12-28).
  'atlasaxis:Superior articular process (axis)': ['Superior articular facet of axis', 'Superior articular surface of axis', 'Superior articular surface', 'Superior articular facet'],
  'atlasaxis:Inferior articular process (axis)': ['Inferior articular facet of axis', 'Inferior articular surface of axis', 'Inferior articular surface', 'Inferior articular facet'],
  'scapula:Acromion process': ['Acromion'],
  'scapula:Glenoid fossa': ['Glenoid cavity'],
  'fibula:Styloid process': ['Apex of head', 'Apex of head of fibula', 'Apex of fibular head'],
  'tibia:Interosseous crest': ['Interosseous border', 'Interosseous margin'],
  'fibula:Interosseous crest': ['Interosseous border', 'Interosseous margin'],
  'tibia:Superior fibular articulation': ['Fibular articular facet', 'Fibular facet'],
  'tibia:Inferior fibular articulation': ['Fibular notch'],
  // Team review 2026-12-17 (sme): common names missing from the list, and the upper limb's.
  'tibia:Soleal line': ['Popliteal line'],
  'femur:Intercondylar fossa': ['Intercondylar notch'],
  // (a name whose fuller form names the bone, "Anatomical neck of humerus", was refused without it)
  'humerus:Neck': ['Anatomical neck'],
  'humerus:Shaft': ['Body'], 'femur:Shaft': ['Body'], 'tibia:Shaft': ['Body'], 'fibula:Shaft': ['Body'],
  'radius:Dorsal tubercle': ["Lister's tubercle"],
  'radius:Interosseous crest': ['Interosseous border', 'Interosseous margin'],
  'ulna:Interosseous crest': ['Interosseous border', 'Interosseous margin'],
  'hand:Hook of hamate': ['Hamulus', 'Hamulus of hamate'],
  // Found by trying every landmark's Z-Anatomy (TA) name without the bone's name (2026-12-23):
  'scapula:Spine of scapula': ['Spine'],
  'hip:External surface of ilium': ['Gluteal surface'],
  'hip:Sacroiliac articulation': ['Auricular surface'],
  'sacrum:Sacroiliac articulation (sacrum)': ['Auricular surface'],
  'femur:Fovea of the head': ['Fovea for ligament of head'],
  'tibia:Facet for the talus (tibia)': ['Inferior articular surface'],
  'foot:Peroneal groove of cuboid': ['Groove for tendon of fibularis longus'],
});

/** Extra accepted forms for a vertebra label, e.g. "T7 Vertebra" -> "7th thoracic". */
function vertebraAliases(label) {
  const m = String(label).match(/^([CTL])(\d+) Vertebra$/);
  if (!m) return [];
  const word = { C: 'cervical', T: 'thoracic', L: 'lumbar' }[m[1]];
  return [`${ordinal(m[2])} ${word}`];
}

/**
 * Prepare a round's items for Name it. `pool` is every item of the subject
 * (all groups) so a name that belongs to something else can be recognised.
 * Returns { accepts: Map<item, Set<form>>, others: [{ label, forms }] }.
 */
export function prepareNaming(items, pool = items) {
  const formsOf = (item) => nameForms(item.label, [...(NAME_ALIASES[item.label] || []), ...(KEY_ALIASES[item.key] || []), ...vertebraAliases(item.label), item.alt].filter(Boolean),
    { bracketAlone: Boolean(item.points) });
  // A shortened form shared by two structures names neither of them. Within
  // the round such a form is "vague" (asked to be more specific, not marked
  // wrong); across the rest of the subject it is simply dropped.
  const prune = (map) => {
    const count = new Map();
    for (const forms of map.values()) for (const f of forms) count.set(f, (count.get(f) || 0) + 1);
    const shared = new Set();
    for (const [item, forms] of map) {
      const words = nameTokens(item.label);
      const full = sortedKey(words);
      const fullJoined = words.join('');
      for (const f of [...forms]) if (count.get(f) > 1 && f !== full && f !== fullJoined) { forms.delete(f); shared.add(f); }
    }
    return shared;
  };
  const accepts = new Map(items.map((item) => [item, formsOf(item)]));
  const vague = prune(accepts);
  const inRound = new Set(items);
  const rest = new Map([...new Map(pool.filter((p) => !inRound.has(p)).map((p) => [p.label, p])).values()]
    .map((p) => [p, formsOf(p)]));
  prune(rest);
  const others = [...rest].map(([p, forms]) => ({ label: p.label, forms }));
  for (const item of items) others.push({ label: item.label, forms: accepts.get(item), item });
  return { accepts, others, vague };
}

/** Optimal string alignment distance (Levenshtein plus swapped neighbours). */
export function editDistance(a, b, cap = 3) {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** Letters allowed off for half credit: 1 for names of 5 letters or fewer, 2 otherwise. */
export function closeLimit(label) {
  return String(label).replace(/[^A-Za-z0-9]/g, '').length <= 5 ? 1 : 2;
}

function bestDistance(answerKey, forms, joined = null) {
  let best = Infinity;
  const a = answerKey.replace(/ /g, '');
  for (const f of forms) {
    const g = f.replace(/ /g, '');
    best = Math.min(best, editDistance(answerKey, f), editDistance(a, g));
    // The words run together in the order typed, against the forms kept that
    // way, so a split or hyphenated word costs nothing (A5).
    if (joined) best = Math.min(best, editDistance(joined, g));
    if (best === 0) break;
  }
  return best;
}

/**
 * The bone's own name, which a student adds to a landmark ("femoral neck",
 * "greater trochanter of femur") and which the card already says (A8).
 * Dropped from an answer only when the landmark's own name does not use it
 * ("radial tuberosity" keeps "radial").
 */
const CARD_WORDS = Object.freeze({
  clavicle: 'clavicle clavicular', scapula: 'scapula scapular', humerus: 'humerus humeral',
  radius: 'radius radial', ulna: 'ulna ulnar', hand: 'hand', atlasaxis: 'atlas axis c1 c2',
  cervical: 'cervical c5', thoracic: 'thoracic t8', lumbar: 'lumbar l3', hip: 'hip coxal',
  sacrum: 'sacrum sacral', femur: 'femur femoral', patella: 'patella patellar',
  tibia: 'tibia tibial', fibula: 'fibula fibular', foot: 'foot',
});

function dropCardWords(tokens, item) {
  if (!item || !item.points || typeof item.key !== 'string') return tokens;
  const words = CARD_WORDS[item.key.split(':')[0]];
  if (!words) return tokens;
  const card = new Set(nameTokens(words));
  const own = new Set(nameTokens(`${item.label} ${item.alt || ''}`));
  // Two bones on one card: where the label says which - "... process (atlas)" - the bone in the answer
  // counts (its words come here without the final s), and "of axis" is the other bone's (team review 2026-12-28: it was dropped, for full marks).
  if (/\((atlas|axis)\)/.test(item.label)) return tokens.map((w) => ({ c1: 'atla', c2: 'axi' }[w] || w));
  const kept = tokens.filter((w) => !card.has(w) || own.has(w));
  return kept.length ? kept : tokens;
}

/** True when two sets of forms share one: the same structure under another card or a shared name. */
function sameName(o, item, own) {
  if (o.label === item.label) return true;
  for (const f of o.forms) if (own.has(f)) return true;
  return false;
}

/**
 * Grade a typed answer for `item`. Returns
 *   { points: 1 | 0.5 | 0, verdict: 'exact' | 'close' | 'other' | 'wrong' | 'vague' | 'empty', other }
 * 'other' means the answer is (or is closest to) the name of a different
 * structure, which is never half credit: "teres minor" for teres major is
 * wrong, not a typo.
 */
export function gradeName(text, item, naming) {
  const tokens = dropCardWords(nameTokens(text), item);
  if (!tokens.length) return { points: 0, verdict: 'empty', other: null };
  const key = sortedKey(tokens);
  const joined = tokens.join('');
  const own = naming.accepts.get(item) || new Set();
  if (own.has(key) || own.has(joined)) return { points: 1, verdict: 'exact', other: null };
  if (naming.vague && (naming.vague.has(key) || naming.vague.has(joined))) return { points: 0, verdict: 'vague', other: null };
  // Exactly another structure's name?
  for (const o of naming.others) {
    if (o.item === item) continue;
    if (o.forms.has(key) || o.forms.has(joined)) return { points: 0, verdict: 'other', other: o.label };
  }
  const mine = bestDistance(key, own, joined);
  const vague = naming.vague || new Set();
  let rival = null;
  let rivalDist = Infinity;
  for (const o of naming.others) {
    if (o.item === item) continue;
    // A structure elsewhere named by a form this round finds vague
    // ("Transverse process", asked on the atlas/axis card) is that same name.
    if ([...o.forms].some((f) => vague.has(f))) continue;
    // The same name on another bone card ("Head" of the humerus, asked on the
    // femur) is not a rival: a typo of it is a typo of this name (team review
    // 2026-11-12, A2 - it used to tie and score 0 with "is the Head. This is
    // the Head.").
    if (sameName(o, item, own)) continue;
    const d = bestDistance(key, o.forms, joined);
    if (d < rivalDist) { rivalDist = d; rival = o.label; }
  }
  const limit = closeLimit(item.label);
  // A typo of a name two structures here share asks for the full name, as the
  // name itself does, rather than scoring 0.
  const vagueDist = vague.size ? bestDistance(key, vague, joined) : Infinity;
  if (vagueDist <= limit && vagueDist < mine && vagueDist < rivalDist) return { points: 0, verdict: 'vague', other: null };
  if (mine <= limit && mine < rivalDist) return { points: 0.5, verdict: 'close', other: null };
  if (rivalDist <= mine && rivalDist <= 2) return { points: 0, verdict: 'other', other: rival };
  return { points: 0, verdict: 'wrong', other: null };
}

/** Record a typed answer. Same contract as answerTap, plus the grade. */
export function answerName(round, text, naming) {
  const item = currentItem(round);
  if (!item || round.answered) return null;
  const grade = gradeName(text, item, naming);
  // Nothing typed, or a name several structures share: not an attempt yet.
  if (grade.verdict === 'empty' || grade.verdict === 'vague') return { ...grade, item, pending: true };
  round.answered = true;
  round.correct += grade.points;
  if (grade.points < 1) round.missed.push(item.label);
  return { correct: grade.points === 1, item, ...grade };
}

/** A score for storage and display: whole points, or half points for Name it. */
export function formatPoints(n) {
  return Number.isInteger(n) ? String(n) : `${Math.floor(n)}½`;
}

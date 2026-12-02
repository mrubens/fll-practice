// Wires the editor, the simulator, the hub panel, project storage and file import/export together.
import { createWorkspace, installDialogs, setSensorDefaults, refreshPalette } from './blocks.js';
import { World, MATCH_SECONDS } from './world.js';
import { Robot, PORT_LETTERS, MAX_DEG_PER_S } from './robot.js';
import { Sim3D } from './sim3d.js';
import { HubPanel } from './hub.js';
import { Runtime } from './interpreter.js';
import { exportLlsp3, importLlsp3 } from './llsp3.js';
import { SAMPLE_STATE, SAMPLE_NAME, emptyState } from './sample.js';
import { compile as compilePython } from './python.js';
import { SpikeHub, isSupported as bleSupported } from './ble.js';
import { PRESETS, defaultBuild, advancedBuild, normalizeBuild, geometryFor } from './build.js';
import { TOOL_PRESETS, EXAMPLE_ARM } from './tools.js';
import { parseLdr, loadLego } from './lego.js';
import { partTemplates } from './lego3d.js';
import { demoBuild } from './demos.js';
import { Scoring } from './scoring.js';
import { BOARDS, boardById } from './boards.js';
import { MISSIONS } from './missions.js';
import { EQUIPMENT_PIECES, FIELD, FIELD_SEEDS, inHome, homeSide } from './mechanisms.js';
import { ModelCard } from './missionsui.js';
import { AttachmentBuilder } from './legobuilder.js';

const B = window.Blockly;
const $ = (sel) => document.querySelector(sel);

// ---------- storage ----------
const STORE_KEY = 'spikesim.v1';
function loadStore() {
  try { return Object.assign({ projects: {}, current: null, config: null }, JSON.parse(localStorage.getItem(STORE_KEY) || '{}')); }
  catch { return { projects: {}, current: null, config: null }; }
}
// Saving can fail (storage full, private window, blocked site data): say so, once per run of failures, so work is
// not lost silently, and say when it works again.
let saveFailing = false;
function saveStore() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
    if (saveFailing) { saveFailing = false; toast('Saving works again.'); }
    return true;
  } catch {
    if (!saveFailing) { saveFailing = true; setTimeout(() => toast('This browser is not saving your programs (its storage is full or blocked). Use Save or Save all to keep your work.', 'error'), 0); }
    return false;
  }
}
const store = loadStore();
if (store.shelf && !store.shelfTidy) {
  // the shelf used to remember every step of a build made in the builder: keep only the latest build of the team's own
  for (const list of Object.values(store.shelf)) {
    let kept = false;
    for (let i = 0; i < list.length; i++) if (list[i] && list[i].module === 'custom') { if (kept) list.splice(i--, 1); else kept = true; }
  }
  store.shelfTidy = 1;
}
const uid = () => Math.random().toString(36).slice(2, 10);

// ---------- toasts ----------
const toasts = $('#toasts');
const recent = new Map();
export function toast(msg, kind = 'info') {
  const now = Date.now();
  if (recent.get(msg) > now - 4000) return;
  recent.set(msg, now);
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  toasts.appendChild(el);
  setTimeout(() => el.classList.add('show'), 10);
  setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 300); }, kind === 'error' ? 7000 : 4000);
}

// ---------- editor + sim ----------
const modal = installDialogs();
const workspace = createWorkspace($('#blocklyDiv'));
const world = new World();
const robot = new Robot(world);
// Older saves kept just the ports; fold them into a build.
if (store.config && !store.lastBuild) { store.lastBuild = normalizeBuild({ ports: store.config }); delete store.config; }
robot.applyBuild(store.lastBuild || defaultBuild());
const sim = new Sim3D($('#view3d'), world, robot);
const hub = new HubPanel($('#hubPanel'), robot);
sim.onQualityChange = (q, reason) => { if (reason === 'slow') toast(q === 'low' ? 'Graphics turned down so the robot stays smooth on this device.' : 'Graphics turned down a notch to keep the robot smooth.'); };
const runtime = new Runtime({
  workspace, robot,
  onChange: () => { updateRunState(); },
  onLog: (m) => toast(m, 'warn'),
});
robot.on('hint', (m) => toast(m, 'warn'));
// sensor blocks taken from the palette start on the robot's own sensor ports (its first color sensor, and so on)
function syncSensorDefaults() {
  const map = {};
  const sensors = (robot.config && robot.config.sensors) || {};
  for (const port of Object.keys(sensors).sort()) if (!map[sensors[port]]) map[sensors[port]] = port;
  if (setSensorDefaults(map)) refreshPalette(workspace);
}
robot.on('build', () => syncSensorDefaults());
syncSensorDefaults();

// ---------- missions: scripted interactions, scoresheet, mission cards ----------
const scoring = new Scoring(robot, world);
const replay = { active: false, start: null, snaps: new Map() };   // stepping back: snapshots keyed by step count
/** Everything that a step back has to put back: the physics world, the robot, the referee, the clock, the program. */
function takeSnapshot() {
  if (!world.physics) return null;
  return {
    physics: world.physics.snapshot(),
    robot: structuredClone({ x: robot.x, y: robot.y, heading: robot.heading, time: robot.time, motors: robot.motors, movement: robot.movement, hub: robot.hub }),
    scoring: structuredClone({ state: scoring.state, flags: scoring.flags, missionPoints: scoring.missionPoints, match: scoring.match, score: scoring.score, missions: scoring.missions, primed: scoring.primed }),
    matchLeft: hub.matchLeft,
    threads: runtime.threadPaths(),
    vars: Object.fromEntries(runtime.vars), edge: Object.fromEntries(runtime.edge),
    stepMode: runtime.stepMode, stepsTaken: runtime.stepsTaken,
  };
}
function restoreSnapshot(s) {
  runtime.stop();
  world.physics.restore(s.physics);
  const r = structuredClone(s.robot);
  robot.x = r.x; robot.y = r.y; robot.heading = r.heading; robot.time = r.time; robot.motors = r.motors; robot.movement = r.movement; robot.hub = r.hub;
  robot.emit('pose');
  Object.assign(scoring, structuredClone(s.scoring));
  hub.matchLeft = s.matchLeft;
  runtime.stepMode = s.stepMode;
  runtime.restoreThreads(s.threads, s.vars, s.edge);
  runtime.stepsTaken = s.stepsTaken;
  scoring.emit({ type: 'score', score: scoring.score });
}
// a loop that takes no time runs through its later rounds without pausing at each block: say so once a run
runtime.onQuickLoop = () => { if (!replay.active) toast('This loop takes no time, so Step runs it until it ends. Press Step again to pause it.'); };
runtime.onPause = () => { setTimeout(() => { if (runtime.running && runtime.paused && !replay.active) { const snap = takeSnapshot(); if (snap) replay.snaps.set(runtime.stepsTaken, snap); } }, 0); };
scoring.on((ev) => {
  if (replay.active) return;
  if (ev.type === 'done') { sim.celebrate(ev.obstacle); toast(`${ev.mission.id} ${ev.mission.name}: ${ev.task.label}`); }
  if (ev.type === 'token') toast(`Robot interrupted outside home: one precision token lost (${ev.tokens} left). ${ev.allowed === 'both' ? 'It may go to either home.' : `It goes back to the ${ev.allowed} home.`}`, 'warn');
  if (ev.type === 'end') toast(`Match over. Final score: ${ev.score} pts.`);
});
// M04's nest: since FIRST's update 01 the leaves are shuffled before each match and teams are not told where the
// katydid is. 'shuffle' picks a recess for every fresh field (Run, Launch); 0-2 fixes it (left, middle, right).
const NEST_DEFAULT = 2;
let nestNow = NEST_DEFAULT;
function pickNest() {
  const v = store.nest ?? 'shuffle';
  nestNow = v === 'shuffle' ? Math.floor(Math.random() * 3) : v;
  if (world.physics) world.physics.nestOdd = nestNow;
}
const modelCard = new ModelCard($('#modelCard'), $('#scoreChip'), {
  scoring,
  onClose: () => { sim.flyHome(); },
  nest: {
    get: () => store.nest ?? 'shuffle',
    set: (v) => { store.nest = v; saveStore(); if (!runtime.running) { pickNest(); world.resetObstacles(); scoring.reset(); } },
    current: () => nestNow,
  },
});
// Where the cursor is on the mat, measured the way teams measure on the real table: from the left wall and
// from the near (south) wall, plus how far and which way from the robot. A shift-drag ruler shows its length.
const matReadout = $('#matReadout');
sim.onMatPoint = (p) => {
  sim.lastMatPoint = p;
  if (!p && !sim.ruler) { matReadout.hidden = true; return; }
  const parts = [];
  if (sim.ruler) {
    const r = sim.ruler, len = Math.hypot(r.b.x - r.a.x, r.b.y - r.a.y);
    const ang = ((Math.atan2(r.b.y - r.a.y, r.b.x - r.a.x) / DEG - robot.heading + 540) % 360) - 180;
    parts.push(`<b>Ruler ${len.toFixed(1)} cm</b><small>${Math.abs(ang) < 0.5 ? 'straight ahead of the robot' : `${Math.abs(ang).toFixed(0)}° ${ang > 0 ? 'right' : 'left'} of the robot's heading`}</small>`);
  }
  if (p) {
    const fromLeft = p.x + world.innerHalfW, fromNear = world.innerHalfH - p.y;
    const dist = Math.hypot(p.x - robot.x, p.y - robot.y);
    const bearing = ((Math.atan2(p.y - robot.y, p.x - robot.x) / DEG - robot.heading + 540) % 360) - 180;
    // the yaw the hub would read with the robot turned to face the spot (yaw counts from where it was last set to 0)
    const yawTo = Math.round(((robot.yaw() + bearing + 540) % 360) - 180);
    parts.push(`${fromLeft.toFixed(1)} cm from the left wall · ${fromNear.toFixed(1)} cm from the near wall<small>${dist.toFixed(1)} cm from the robot, ${Math.abs(bearing) < 0.5 ? 'straight ahead' : `${Math.abs(bearing).toFixed(0)}° to the ${bearing > 0 ? 'right' : 'left'}`} · facing it: yaw ${yawTo}°</small>`);
  }
  matReadout.innerHTML = parts.join('');
  matReadout.hidden = false;
};
// dragging the keystone species with the mouse (between runs): set it down on the robot, in a carrier, anywhere
let dropSettle = 0;            // after a drop the referee watches for two seconds, so a keystone set on M13 by hand scores
let looseSide = null;                  // the side a piece was picked up on, while it is being carried during a match
sim.onDragLoose = (oid, name, pos) => {
  if (!pos) looseSide = null;
  else if (inMatchNow()) {              // rule 13: nothing is handed from one home to the other
    looseSide ||= homeSide((oid ? world.physics?.loosePiece(oid, name) : world.physics?.equipmentPoses()[name])?.x ?? pos.x);
    if (homeSide(pos.x) !== looseSide) return;
  }
  if (world.physics) world.physics.dragPiece(oid, name, pos); if (pos) handsUsed(); else dropSettle = 2;
};
sim.onDragEquipment = (id, pos) => sim.onDragLoose(null, id, pos);
// Hands on the field. In a match only what the rules allow: a seed that is loose and completely in home, with the
// robot stopped. In free practice anything, even while a program runs: a seed anywhere (off its model too), and any
// moving part of a model pulled with the mouse to try the mechanisms.
const inMatchNow = () => !!(scoring.match.launched && !scoring.match.ended);
const handsUsed = () => { if (runtime.running) { runFrom = null; replay.start = null; replay.snaps.clear(); updateRunState(); } };   // step back can't replay a hand
sim.canDragPiece = (oid, name) => {
  if (!world.physics || !world.season || !FIELD_SEEDS.some(([m, n]) => m === oid && n === name)) return false;
  const at = world.physics.loosePiece(oid, name);
  if (!at) return false;
  if (inMatchNow()) return !runtime.running && inHome(at.x, at.y) && world.physics.pieces.some((q) => q.o && q.o.id === oid && q.name === name && q.freed);
  return true;
};
sim.canGrabPiece = (oid, name) => !inMatchNow() && !!world.physics && world.physics.grabbable(oid, name);
sim.onGrab = (oid, name, at) => { if (world.physics) { world.physics.grabStart(oid, name, at); handsUsed(); } };
sim.onGrabMove = (at) => { if (world.physics) world.physics.grabTo(at); };
sim.onGrabEnd = () => { if (world.physics) world.physics.grabEnd(); dropSettle = 2; };
sim.onPick = (obstacle) => {
  if (!obstacle) { if (!modelCard.card.hidden) modelCard.close(); return; }
  if (!world.season) return;                 // only the season table has mission cards
  modelCard.show(obstacle);
  sim.flyTo({ x: obstacle.x, y: obstacle.y });
};
/** Free run (no match rules): models and the sheet start fresh every time. During a launched match, Run is a relaunch. */
function startRun() {
  if (!world.matReady) { toast('The field is still loading. Try again in a moment.', 'warn'); return; }
  sim.endChase();
  if (scoring.match.launched && !scoring.match.ended) { relaunch(); return; }
  hub.matchLeft = null;
  pickNest();
  world.resetObstacles();
  scoring.reset();
  sim.resetEffects();
  hub.ensureAudio();
  replay.start = { kind: 'run', pose: { x: robot.x, y: robot.y, heading: robot.heading }, shafts: robot.shaftAngles(), equipment: equipmentNow() };
  replay.snaps.clear();
  noteRunStart();
  runtime.start();
}

/**
 * The team's loose equipment (the keystone species) in home: on the table strip left of the mat, or loaded in the
 * basket. With `keep`, a piece already in home stays where it is (the kids may have set it on the robot by hand);
 * `items` puts them exactly where a replay needs them.
 */
function placeEquipment(keep = false, items = null) {
  const a = robot.geom.attachment;
  const now = keep && world.physics ? world.physics.equipmentPoses() : {};
  items = items || EQUIPMENT_PIECES.map((e, i) => {
    const k = now[e.id];
    if (k && inHome(k.x, k.y)) return { ...e, x: k.x, y: k.y, h: k.h, q: k.q };
    if (a.module === 'basket') {   // the technicians load the basket by hand before the launch
      const [x, y] = robot._point(a.fwd + 4 + (i % 2) * 1.6, -1.6 + Math.floor(i / 2) * 3.2);
      return { ...e, x, y, h: a.height + 2 + e.box[1] / 2 + 0.3 };      // on the basket's floor, 2 cm above the arm axle
    }
    return { ...e, x: -108, y: 44 + i * 6 };      // the strip of table left of the mat is home too, out of the robot's way
  });
  if (world.physics) world.physics.spawnEquipment(items);
  sim.buildEquipment(items);
  return items;
}
let equipmentShown = false;
let partsPrefetch = false;
/** The equipment where it is now, as items placeEquipment can put back (a replay starts from them). */
function equipmentNow() {
  if (!world.physics || !world.season) return null;
  const now = world.physics.equipmentPoses();
  const items = EQUIPMENT_PIECES.filter((e) => now[e.id]).map((e) => ({ ...e, x: now[e.id].x, y: now[e.id].y, h: now[e.id].h, q: now[e.id].q }));
  return items.length ? items : null;
}     // the keystone sits in home whenever the season table is up

/** A launch under match rules: the robot must be completely inside a launch area. */
function relaunch() {
  const { area } = scoring.fit();
  if (!area) { toast('To launch, the robot and its attachments must be completely inside a launch area (the quarter circles in home).', 'warn'); return false; }
  scoring.interrupt();              // in home when it is launched again without having been moved
  if (!scoring.mayUse(area.id)) { toast(`${sideRule()} Put it back in the ${scoring.match.allowed} home to launch.`, 'warn'); return false; }
  const res = scoring.launch();
  hub.ensureAudio();
  noteRunStart();
  runtime.start();
  return res;
}

/** Rule 13, as a sentence for a toast. */
function sideRule(what = 'the robot') { return `Rule 13: ${what} can't be carried from one home to the other.`; }
// The robot moved by hand during a match: picking it up settles where it may go, and the other home is refused.
let liftedFrom = null;
sim.onRobotLift = () => { liftedFrom = { x: robot.x, y: robot.y, heading: robot.heading }; if (inMatchNow()) scoring.interrupt(); };
sim.onRobotSet = () => {
  const from = liftedFrom; liftedFrom = null;
  if (!from || !inMatchNow() || !inHome(robot.x, robot.y)) return;
  if (scoring.mayUse(homeSide(robot.x))) { scoring.placed(); return; }
  robot.setPose(from.x, from.y, from.heading);
  toast(`${sideRule()} It goes in the ${scoring.match.allowed} home.`, 'warn');
};
/**
 * During a match, an attachment stays in the home where it was taken off: whether `attachment` can go on the robot in
 * the home on `side`. Put on, the one it replaces is left there.
 */
function gearHere(attachment, side) { const at = scoring.match.gear[attachmentKey(attachment)]; return !attachment || attachment.module === 'none' || !at || at === side; }
function swapGear(attachment, side) {
  const old = robot.build.attachment, k = attachmentKey(attachment);
  if (attachmentKey(old) === k) return;
  if (old && old.module !== 'none') scoring.match.gear[attachmentKey(old)] = side;
  delete scoring.match.gear[k];      // on the robot now: it goes where the robot goes
}

/** Start a whole match: fresh field, equipment in home, inspection, 2:30 on the clock. */
function startMatch() {
  if (!world.matReady) { toast('The field is still loading. Try again in a moment.', 'warn'); return; }
  runtime.stop();
  pickNest();
  world.resetObstacles();
  scoring.reset();
  sim.resetEffects();
  robot.resetPose();
  robot.homeTools();
  const equipment = placeEquipment(true);
  hub.matchLeft = MATCH_SECONDS;
  replay.start = { kind: 'match', equipment, pose: { x: robot.x, y: robot.y, heading: robot.heading } };
  replay.snaps.clear();
  const res = relaunch();
  if (res) toast(res.inspection ? 'Match started. Equipment inspection passed: +20 pts, 6 precision tokens.' : `Match started. Inspection failed (${res.top > FIELD.heightLimit ? `the robot is ${res.top.toFixed(1)} cm tall, over the 30.5 cm limit` : 'robot not in one launch area'}): no bonus.`, res.inspection ? undefined : 'warn');
  else hub.matchLeft = null;
}

/** Stop during a match = the technicians interrupted the robot. */
function stopRun() {
  const wasRunning = runtime.running;
  runtime.stop();
  if (wasRunning && scoring.match.launched && !scoring.match.ended && hub.matchLeft > 0) {
    const outside = scoring.interrupt();
    if (outside === false) toast(`Robot interrupted in home: no token lost. Launch it again from the ${scoring.match.allowed} home.`);
  }
}

const btnRun = $('#btnRun'), btnStop = $('#btnStop'), btnStep = $('#btnStep'), btnBack = $('#btnBack');
function updateRunState() {
  document.body.classList.toggle('running', runtime.running);
  document.body.classList.toggle('stepping', runtime.running && runtime.stepMode);
  sim.locked = runtime.running || replay.active;
  sim.handsFree = !replay.active && !(scoring.match.launched && !scoring.match.ended);   // free practice: hands on the field even mid-run
  btnRun.disabled = (runtime.running && !runtime.paused) || replay.active;
  btnStop.disabled = !runtime.running || replay.active;
  btnStep.disabled = replay.active || (runtime.finished && !runtime.running);   // at the end of a program there is nothing to step on to
  btnStep.classList.toggle('active', runtime.running && runtime.stepMode);
  const stepped = runtime.stepMode && runtime.stepsTaken > 0 && (runtime.paused || !runtime.running);
  const ranToEnd = runtime.finished && !runtime.stepMode;   // a full-speed run that finished
  btnBack.disabled = replay.active || !replay.start || !(stepped || ranToEnd);
}
/**
 * Step back: the simulation is deterministic, so going back a step is a restart plus a replay of the steps
 * before it, run flat out with no drawing. Shift-click goes back to the start.
 */
async function stepBack(toStart) {
  if (replay.active || !replay.start) return;
  const finished = runtime.finished && !runtime.stepMode;   // after a full-speed run: back to before its last block
  const target = toStart ? 0 : finished ? Infinity : Math.max(0, runtime.stepsTaken - 1);
  const snap = replay.snaps.get(target);
  if (snap) {                                           // the usual case: put the whole state back as it was
    replay.active = true;
    restoreSnapshot(snap);
    for (const k of [...replay.snaps.keys()]) if (k > target) replay.snaps.delete(k);
    replay.active = false;
    sim.render();
    updateRunState();
    return;
  }
  const start = replay.start;
  replay.active = true;
  updateRunState();
  runtime.stop();
  world.resetObstacles(); scoring.reset(); sim.resetEffects();
  if (start.kind === 'match') { robot.resetPose(start.pose); robot.homeTools(); placeEquipment(false, start.equipment); hub.matchLeft = MATCH_SECONDS; scoring.launch(); }
  else { hub.matchLeft = null; robot.resetPose(start.pose); robot.setShaftAngles(start.shafts); if (start.equipment) placeEquipment(false, start.equipment); }
  runtime.setStepMode(true);
  runtime.start();
  await drain();
  const limit = 200 * 600;                              // at most ten simulated minutes, whatever the program does
  let steps = 0;
  if (target > 0) toast(toStart ? 'Back to the start.' : finished ? 'Rewinding to the last block…' : 'Rewinding one step…');
  if (finished) replay.snaps.clear();
  let last = null;
  for (let n = 0; n < target && runtime.running && steps < limit; n++) {
    if (finished) { last = takeSnapshot(); if (last) replay.snaps.set(runtime.stepsTaken, last); }   // each pause, for later steps back
    runtime.step();
    await drain();
    while (runtime.running && !runtime.paused && steps < limit) { simStep(); steps++; await drain(); }
  }
  if (finished) {                                       // ran to its end again: go to the pause before the last block
    if (runtime.running) runtime.stop();
    if (last) restoreSnapshot(last);
  }
  replay.active = false;
  sim.render();
  updateRunState();
}
btnBack.addEventListener('click', (e) => stepBack(e.shiftKey));
// Moving the robot by hand after a program ended leaves the end behind: Step starts afresh, Step back has nothing to undo.
function leaveEnd() { if (runtime.finished && !runtime.running && !replay.active) { runtime.finished = false; updateRunState(); } }
robot.on('pose', leaveEnd);
// Run while paused at a step continues at full speed; otherwise it starts the program.
btnRun.addEventListener('click', () => { if (runtime.running && runtime.paused) runtime.setStepMode(false); else startRun(); });
btnStop.addEventListener('click', () => { stopRun(); runtime.setStepMode(false); });
// Step: start the program paused before its first block, or run the next block of a paused program.
btnStep.addEventListener('click', () => {
  if (!runtime.running) { runtime.setStepMode(true); startRun(); return; }
  if (runtime.paused) runtime.step();
  else runtime.pauseSoon();                             // a running program pauses before its next block
});
updateRunState();

// ---------- projects ----------
const nameInput = $('#projectName');
let saveTimer = null;

/** The order programs are listed in: by name, numbers by their value (Run 2 before Run 10). */
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) || (a.id < b.id ? -1 : 1);
function currentProject() { return store.projects[store.current]; }

// ---------- a match like the real one: a different program each run, attachments swapped in home ----------
const matchBar = $('#matchBar'), nextRun = $('#nextRun'), nextRunPanel = $('#nextRunPanel'), shelf = $('#shelf');
const MODULE_NAMES = { none: 'None', arm: 'Arm', plow: 'Dozer blade', basket: 'Basket', sweeper: 'Sweeper', scoop: 'Side scoop', lift: 'Forklift' };
const partKeys = (ldr) => new Set(parseLdr(ldr || '').map((q) => q.f + '@' + q.p.map((v) => Math.round(v)).join(',')));
/** A short name for an attachment: the built-in's, the ready-made tools it is made of, or "My own". */
function attachmentName(a, chassis) {
  if (!a || a.module !== 'custom') return MODULE_NAMES[(a && a.module) || 'none'] || 'Attachment';
  const have = partKeys(a.ldr);
  if (!have.size) return 'None';
  const names = (TOOL_PRESETS[chassis] || []).filter((t) => [...partKeys(t.ldr)].every((k) => have.has(k))).map((t) => t.label);
  if (chassis === 'driving-base' && [...partKeys(EXAMPLE_ARM)].every((k) => have.has(k))) names.unshift('Arm');
  return names.length ? names.join(' + ') : 'My own';
}
// the same parts in the same places are the same attachment, however the file is spaced or ordered
const attachmentKey = (a) => JSON.stringify(a ? { m: a.module, l: a.module === 'custom' ? [...partKeys(a.ldr)].sort().join(';') : '' } : null);
/** The robot's standard attachments: always on the shelf, whatever the projects use. */
function standardAttachments(chassis) {
  if (chassis === 'advanced') return [advancedBuild().attachment, demoBuild('rake').attachment];
  if (chassis === 'driving-base') return [{ module: 'arm', mount: 'front' }];
  return [];
}
/** Remember every attachment the robot has had (per chassis), so the shelf never loses one. */
const builderOpen = () => !!(window.legoBuilder && window.legoBuilder.root && !window.legoBuilder.root.hidden);
function rememberAttachment() {
  const chassis = robot.build.chassis, a = robot.build.attachment;
  if (!a || a.module === 'none') return;
  if (builderOpen()) return;          // only what the builder ends with, not every step on the way
  store.shelf = store.shelf || {};
  const list = store.shelf[chassis] || (store.shelf[chassis] = []);
  const k = attachmentKey(a);
  if (list.some((x) => attachmentKey(x) === k)) return;
  list.unshift(a); list.length = Math.min(list.length, 8);
  saveStore();
}
/** The attachments the team has for this robot: none, the standard ones, any it has had, and every project's. */
// the back pusher LEGO-style build that used to be offered (two 15L beams across the robot's back on four long pins)
const OLD_BACK_PUSHER = `1 1 -40 -90 100 0 0 -1 0 1 0 1 0 0 6558.dat
1 1 40 -90 100 0 0 -1 0 1 0 1 0 0 6558.dat
1 1 -40 -70 100 0 0 -1 0 1 0 1 0 0 6558.dat
1 1 40 -70 100 0 0 -1 0 1 0 1 0 0 6558.dat
1 0 0 -90 120 0 0 1 1 0 0 0 1 0 32278.dat
1 0 0 -70 120 0 0 1 1 0 0 0 1 0 32278.dat
`;
function shelfItems() {
  const chassis = robot.build.chassis;
  const seen = new Map();
  const add = (a) => { const k = attachmentKey(a); if (!seen.has(k)) seen.set(k, a); };
  add({ module: 'none', mount: 'front' });
  standardAttachments(chassis).forEach(add);
  add(robot.build.attachment);
  ((store.shelf || {})[chassis] || []).forEach(add);
  for (const p of Object.values(store.projects).sort((x, y) => x.name.localeCompare(y.name))) if (p.build && (p.build.chassis || 'driving-base') === chassis) add(p.build.attachment);
  // the back pusher was taken out of the app: the old arm + pusher builds are not offered (a build of the team's own
  // that has more on it is, pusher beams and all)
  const pusher = partKeys(OLD_BACK_PUSHER), arm = partKeys(EXAMPLE_ARM);
  for (const [k, a] of [...seen]) {
    if (!a || a.module !== 'custom') continue;
    const have = partKeys(a.ldr);
    if ([...pusher].every((x) => have.has(x)) && [...have].every((x) => pusher.has(x) || arm.has(x))) seen.delete(k);
  }
  const names = new Map();
  return [...seen.entries()].map(([k, a]) => {
    let n = attachmentName(a, chassis); const c = (names.get(n) || 0) + 1; names.set(n, c);
    return { key: k, attachment: a, name: c > 1 ? `${n} (${c})` : n };
  });
}
let matchBarKey = '';
function updateMatchBar() {
  const inMatch = !!(scoring.match.launched && !scoring.match.ended);
  const show = !!world.season;
  const busy = runtime.running || replay.active;
  const key = [show, inMatch, busy, store.current, attachmentKey(robot.build.attachment), Object.keys(store.projects).length, builderOpen()].join('|');
  if (key === matchBarKey) return;
  matchBarKey = key;
  rememberAttachment();
  const launchBtn = $('#btnLaunch');
  launchBtn.textContent = inMatch ? 'End match' : 'Start match';
  launchBtn.title = inMatch ? 'End the match now and keep its score (Run is free practice again)'
    : 'A match like the competition: the field is reset, 2:30 on the clock, each run launched from a launch area with Run, and attachments swapped in home';
  launchBtn.classList.toggle('ending', inMatch);
  matchBar.hidden = !show;
  if (!show) return;
  nextRun.querySelector('.what').textContent = inMatch ? 'Next run' : 'Program';
  nextRun.querySelector('.name').textContent = currentProject().name;
  nextRun.disabled = busy;
  if (busy) closeNextRun(); else if (!nextRunPanel.hidden) renderNextRun();
  const cur = attachmentKey(robot.build.attachment);
  const items = shelfItems();
  shelf.innerHTML = '<span>Attachment</span>' + items.map((it, i) => `<button type="button" data-i="${i}" class="${it.key === cur ? 'on' : ''}" ${busy ? 'disabled' : ''}>${it.name}</button>`).join('');
  shelf.items = items;
}
// ---------- where the program starts ----------
const startInfo = $('#startInfo'), setStartBtn = $('#btnSetStart'), clearStartBtn = $('#btnClearStart');
/** The program's own robot: an attachment swapped in during a match is not the program's. */
function programBuild() { const p = currentProject(); return (inMatchNow() && p && p.build) || robot.build; }
/**
 * How to set the robot down at `pose`, as you would measure it on the real table: the gap from the nearest side wall
 * and the nearest front or back wall to the closest point of the robot's base (not its attachment), and which way it
 * faces.
 */
function startText(pose, build = robot.build) {
  const fp = geometryFor(normalizeBuild(build)).footprint, h = pose.heading * Math.PI / 180, c = Math.cos(h), s = Math.sin(h);
  const pts = [[fp.x0, fp.z0], [fp.x0, fp.z1], [fp.x1, fp.z0], [fp.x1, fp.z1]].map(([f, r]) => [pose.x + f * c - r * s, pose.y + f * s + r * c]);
  const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
  const west = Math.min(...xs) + world.innerHalfW, east = world.innerHalfW - Math.max(...xs);
  const north = Math.min(...ys) + world.innerHalfH, south = world.innerHalfH - Math.max(...ys);
  const gap = (v, wall) => (v < 0.15 ? `against the ${wall} wall` : `${v.toFixed(1)} cm from the ${wall} wall`);
  const a = ((pose.heading % 360) + 360) % 360, k = Math.round(a / 90), off = Math.round(a - k * 90);
  const dir = ['east', 'south', 'west', 'north'][k % 4];
  const facing = off ? `facing ${Math.abs(off)}° ${off > 0 ? 'right' : 'left'} of ${dir}` : `facing ${dir}`;
  return `${west <= east ? gap(west, 'west') : gap(east, 'east')}, ${south <= north ? gap(south, 'south') : gap(north, 'north')}, ${facing}`;
}
/** A build's attachment by the name the shelf shows it under. */
function attachmentLabel(build) {
  const b = normalizeBuild(build), k = attachmentKey(b.attachment);
  return ((b.chassis || 'driving-base') === robot.build.chassis && (shelf.items || []).find((it) => it.key === k)?.name) || attachmentName(b.attachment, b.chassis);
}
/** Where a program starts on the season table: its own start, or the table's when it has none. */
let seasonStart = { x: -90, y: 20, heading: 0 };      // mat/season.json's, until it has loaded
function startOf(p) {
  if (world.season && world.tableStart) seasonStart = world.tableStart;
  return p.launch || seasonStart;
}
/** A program's attachment, the side it starts on and when it last changed, for the My programs list; and its exact start. */
function programSetup(p) {
  const b = p.build || store.lastBuild || defaultBuild(), at = startOf(p), on = at.board, name = attachmentLabel(b);
  const other = on && on !== 'season' ? boardById(on).name : null;
  const start = other || `${homeSide(at.x) === 'left' ? 'Left' : 'Right'} → ${p.end ? endWord(p.end) : '?'}`;
  const d = new Date(p.updated), today = d.toDateString() === new Date().toDateString();
  const when = today ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return { line: [name === 'None' ? 'No attachment' : name, start, when].map((t) => t.replace(/ /g, '\u00a0')).join(' · '),
    exact: `Start: ${startText(at, b)}${p.launch ? '' : ' (the default)'}${other ? ` (${other})` : `\n${endText(p, b)}`}` };
}
function fillProgramRow(row, p) {
  const setup = programSetup(p);
  row.querySelector('.pn').textContent = p.name;
  row.querySelector('.pd').textContent = setup.line;
  row.querySelector('.open').title = setup.exact;
}
let startInfoKey = '';
function updateStartInfo() {
  const p = currentProject();
  if (!p || !world.matReady) return;
  const own = world._ownStart(), b = programBuild(), busy = runtime.running || replay.active;
  const key = JSON.stringify([store.current, own, world.startPose, attachmentKey(b.attachment), b.chassis, busy, p.end, (shelf.items || []).length]);
  if (key === startInfoKey) return;
  startInfoKey = key;
  startInfo.textContent = `Start: ${startText(world.startPose)}${own ? '' : ' (the default)'}${world.season ? ` · ${endText(p, b)}` : ''} · Attachment: ${attachmentLabel(b)}`;
  setStartBtn.disabled = busy;
  clearStartBtn.hidden = !own;
  clearStartBtn.disabled = busy;
}
// Where the program ended the last time it ran to its end from its own start, on the season table. It goes when the
// program, its start or its robot changes: it would be about something else then.
let runFrom = null;                    // the run going on, when its end will count
function noteRunStart() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; persistWorkspace(); }
  const p = currentProject(), o = p && startOf(p);
  const turn = o ? Math.abs((((robot.heading - o.heading) % 360) + 540) % 360 - 180) : 0;
  const fits = o && world.season && (!o.board || o.board === 'season') && Math.hypot(robot.x - o.x, robot.y - o.y) < 1 && turn < 2
    && attachmentKey(robot.build.attachment) === attachmentKey(normalizeBuild(p.build || robot.build).attachment);
  if (fits) p.state = B.serialization.workspaces.save(workspace);
  runFrom = fits ? p.id : null;
}
runtime.onEnd = () => {
  const p = currentProject(), from = runFrom;
  runFrom = null;
  if (!p || from !== p.id || saveTimer || replay.active || !world.season) return;
  const r = (v) => Math.round(v * 100) / 100, { home, side } = scoring.whereHome();
  p.end = { x: r(robot.x), y: r(robot.y), heading: r(robot.heading), home, side };
  p.state = B.serialization.workspaces.save(workspace);
  startInfoKey = '';
  saveStore();
};
function forgetEnd(p) { if (!p) return; delete p.end; startInfoKey = ''; if (p.id === store.current) runFrom = null; }
/** Where a program ends, in words: 'Right' (in home), 'Partly right' or 'Field'. */
function endWord(e) { const s = e.side === 'left' ? 'left' : 'right'; return e.home ? s[0].toUpperCase() + s.slice(1) : e.side ? `Partly ${s}` : 'Field'; }
function endText(p, b) {
  if (!p.end) return 'End: run it from its start to see';
  const at = p.end.home ? `in the ${p.end.side} home` : p.end.side ? `partly in the ${p.end.side} home` : 'outside home';
  return `End: ${at}, ${startText(p.end, b)}`;
}
function setStart(pose) {
  const p = currentProject();
  if (!p || runtime.running || replay.active) return false;
  p.launch = pose;
  forgetEnd(p);
  p.updated = Date.now();
  world.setLaunchOverride(pose);
  saveStore();
  return true;
}
setStartBtn.addEventListener('click', () => {
  const r = (v) => Math.round(v * 100) / 100;
  if (!setStart({ x: r(robot.x), y: r(robot.y), heading: r(((robot.heading % 360) + 540) % 360 - 180), board: (world.board && world.board.id) || 'season' })) return;
  if (world.season && !scoring.fit().area) toast(`Start saved for "${currentProject().name}", but the robot and its attachment are not completely inside a launch area, so it could not launch there in a match.`, 'warn');
  else toast(`Start saved for "${currentProject().name}".`);
});
clearStartBtn.addEventListener('click', () => { if (setStart(null)) toast(`"${currentProject().name}" uses the default start again.`); });
startInfo.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(`${currentProject().name}\n${startInfo.textContent}`); toast('Copied for the run sheet.'); }
  catch { toast('Could not copy it. Copy it by hand instead.', 'warn'); }
});
function pickProgram(id) {
  if (runtime.running || replay.active) return;
  loadProject(id);                        // its program, its robot and attachment, the robot on its start spot
  replay.start = null; replay.snaps.clear(); updateRunState();   // step back can't cross a program change
  if (!scoring.match.launched || scoring.match.ended) return;
  if (!scoring.mayUse(homeSide(world.startPose.x))) return;      // it was told why the robot was not moved there
  if (!scoring.fit().area) toast('Put the robot in a launch area before the next launch.', 'warn');
  else toast(`Next run: ${currentProject().name}. Press Run to launch it.`);
}
/** The program picker over the field: the programs as My programs lists them, to open one (nothing to rename or delete). */
function renderNextRun() {
  const list = Object.values(store.projects).sort(byName);
  nextRunPanel.innerHTML = list.map((p) => `<div class="proj${p.id === store.current ? ' current' : ''}" data-id="${p.id}"><button type="button" class="open"><span class="pn"></span><span class="pd"></span></button></div>`).join('');
  nextRunPanel.querySelectorAll('.proj').forEach((row, i) => fillProgramRow(row, list[i]));
}
function closeNextRun() { nextRunPanel.hidden = true; nextRun.setAttribute('aria-expanded', 'false'); }
nextRun.addEventListener('click', () => {
  if (!nextRunPanel.hidden) { closeNextRun(); return; }
  renderNextRun();
  nextRunPanel.hidden = false;
  nextRun.setAttribute('aria-expanded', 'true');
  // keep it inside the field's pane
  nextRunPanel.style.left = '0';
  const pane = $('.simpane').getBoundingClientRect(), box = nextRunPanel.getBoundingClientRect();
  nextRunPanel.style.maxHeight = `${Math.max(140, pane.bottom - box.top - 12)}px`;
  nextRunPanel.style.left = `${Math.max(pane.left + 8 - box.left, Math.min(0, pane.right - 8 - box.right))}px`;
});
nextRunPanel.addEventListener('click', (e) => {
  const row = e.target.closest('.proj');
  if (!row) return;
  closeNextRun();
  if (row.dataset.id !== store.current) pickProgram(row.dataset.id);
});
document.addEventListener('pointerdown', (e) => { if (!nextRunPanel.hidden && !e.target.closest('.prog-pick')) closeNextRun(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !nextRunPanel.hidden) { closeNextRun(); nextRun.focus(); } });
shelf.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-i]');
  if (!b || runtime.running || replay.active) return;
  const it = shelf.items[Number(b.dataset.i)];
  if (scoring.match.launched && !scoring.match.ended) {
    if (!scoring.fit().home) { toast('Attachments are swapped in home: bring the robot home first.', 'warn'); return; }
    scoring.interrupt();
    const side = homeSide(robot.x);
    if (!gearHere(it.attachment, side)) { toast(`${sideRule(it.name)} It was left in the ${side === 'left' ? 'right' : 'left'} home.`, 'warn'); return; }
    swapGear(it.attachment, side);
    robot.applyBuild({ ...robot.build, attachment: it.attachment });   // swapped in home mid-match: the project keeps its own
    hub.updatePortTypes();
    robot.setPose(robot.x, robot.y);
  } else applyBuildFromUi({ ...robot.build, attachment: it.attachment });   // outside a match it's this project's attachment now
  replay.start = null; replay.snaps.clear(); updateRunState();
  toast(`Attachment: ${it.name}.`);
});

function loadProject(id) {
  const p = store.projects[id];
  if (!p) return;
  // an edit still waiting to be saved belongs to the project being left: save it there first
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; persistWorkspace(); }
  // during a match, changing programs is the technicians handling the robot: the rules decide where it may go
  const match = inMatchNow();
  if (match) { if (runtime.running) stopRun(); else scoring.interrupt(); }
  runtime.stop();
  store.current = id;
  B.Events.disable();
  try {
    workspace.clear();
    B.serialization.workspaces.load(p.state, workspace);
  } finally { B.Events.enable(); }
  workspace.scroll(24, 16);
  world.setLaunchOverride(p.launch || null);        // a sample written for a particular start keeps it
  let build = normalizeBuild(p.build || store.lastBuild || defaultBuild());
  const start = world.startPose, across = match && start && !scoring.mayUse(homeSide(start.x));
  if (match) {
    const side = homeSide(across ? robot.x : start.x), a = build.attachment;
    const away = across && !scoring.fit().home;      // not home yet: nothing is swapped out there
    if (!away && gearHere(a, side)) swapGear(a, side);
    else {
      if (!away) toast(`${sideRule(attachmentLabel(build))} It was left in the ${side === 'left' ? 'right' : 'left'} home, so the robot keeps what it has on.`, 'warn');
      build = { ...build, attachment: build.chassis === robot.build.chassis ? robot.build.attachment : { module: 'none', mount: 'front' } };
    }
  }
  robot.applyBuild(build);
  if (hub.updatePortTypes) hub.updatePortTypes();
  if (across) toast(`${sideRule()} "${p.name}" starts on the ${homeSide(start.x)}, so the robot was left where it is.`, 'warn');
  else if (!runtime.running) { robot.resetPose(); if (match) scoring.placed(); }
  nameInput.value = p.name;
  syncSlot();
  saveStore();
  document.title = `${p.name} · FLL Practice`;
}

function createProject(name, state, build, launch) {
  const id = uid();
  store.projects[id] = { id, name, state, updated: Date.now(), build: normalizeBuild(build || store.lastBuild || defaultBuild()), launch: launch || null };
  loadProject(id);
  return id;
}

function persistWorkspace() {
  const p = currentProject();
  if (!p) return;
  const state = B.serialization.workspaces.save(workspace);
  if ((p.end || runFrom) && JSON.stringify(state) !== JSON.stringify(p.state)) forgetEnd(p);
  p.state = state;
  p.updated = Date.now();
  saveStore();
}

workspace.addChangeListener((e) => {
  if (e.isUiEvent || e.type === B.Events.FINISHED_LOADING) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveTimer = null; persistWorkspace(); }, 400);
});

function renameProject(id, name) {
  const p = store.projects[id];
  if (!p) return;
  p.name = name.trim() || 'Untitled';
  if (id === store.current) { nameInput.value = p.name; document.title = `${p.name} · FLL Practice`; }
  matchBarKey = '';   // the match bar lists the names: draw it again
  saveStore();
}
nameInput.addEventListener('change', () => renameProject(store.current, nameInput.value));

$('#btnNew').addEventListener('click', async () => {
  const name = await modal({ message: 'Name for the new program', defaultValue: `Program ${Object.keys(store.projects).length + 1}`, input: true, cancel: true });
  if (name === null) return;
  const build = normalizeBuild(store.lastBuild || defaultBuild());   // the robot last used (the Training Camp robot at first)
  createProject(name.trim() || 'Untitled', emptyState(build), build);
});

// Projects list popover.
const panel = $('#projectsPanel');
$('#btnProjects').addEventListener('click', (e) => {
  e.stopPropagation(); selecting = null; renderProjects(); panel.hidden = !panel.hidden;
  if (!panel.hidden) {   // keep the list on screen: open toward whichever side has room
    panel.style.left = panel.style.right = '';
    if (panel.getBoundingClientRect().left < 8) { panel.style.left = '0'; panel.style.right = 'auto'; }
  }
});
// A click in a confirm dialog (gone by now) or inside the list keeps it open.
document.addEventListener('click', (e) => { if (!panel.hidden && e.target.isConnected && !panel.contains(e.target) && !e.target.closest('.spike-modal-back')) panel.hidden = true; });
let selecting = null;   // a Set of project ids while choosing several to delete, else null
function deleteProjects(ids) {
  for (const id of ids) delete store.projects[id];
  if (!store.projects[store.current]) {
    const next = Object.values(store.projects).sort((a, b) => b.updated - a.updated)[0];
    if (next) loadProject(next.id); else { const build = normalizeBuild(store.lastBuild || defaultBuild()); createProject('Program 1', emptyState(build), build); }
  }
  saveStore();
}
function renderProjects() {
  const list = Object.values(store.projects).sort(byName);
  const n = selecting ? selecting.size : 0;
  panel.innerHTML = `<div class="proj-head"><h3>My programs</h3>${list.length > 1
    ? `<button type="button" class="tb sel-toggle">${selecting ? 'Done' : 'Select'}</button>` : ''}</div>`
    + list.map((p) => `
    <div class="proj${p.id === store.current ? ' current' : ''}${selecting?.has(p.id) ? ' picked' : ''}" data-id="${p.id}">
      ${selecting ? `<input type="checkbox" class="pick" aria-label="Select"${selecting.has(p.id) ? ' checked' : ''}>` : ''}
      <button type="button" class="open"><span class="pn"></span><span class="pd"></span></button>
      ${selecting ? '' : '<button type="button" class="ren" title="Rename this program">Rename</button><button type="button" class="del" title="Delete this program">Delete</button>'}
    </div>`).join('')
    + (selecting
      ? `<div class="sel-bar"><button type="button" class="tb sel-all">${n === list.length ? 'Select none' : 'Select all'}</button>
         <button type="button" class="tb danger del-picked"${n ? '' : ' disabled'}>Delete ${n || ''} selected</button></div>`
      : `<button type="button" class="tb add-sample" title="LEGO's Training Camp 1 lesson program, on the Training Camp robot">Add Training Camp 1</button>`);
  panel.querySelector('.sel-toggle')?.addEventListener('click', (e) => { e.stopPropagation(); selecting = selecting ? null : new Set(); renderProjects(); });
  panel.querySelector('.add-sample')?.addEventListener('click', () => {
    createProject(SAMPLE_NAME, structuredClone(SAMPLE_STATE), normalizeBuild({ ...PRESETS['training-camp'], preset: 'training-camp' }));
    panel.hidden = true;
    toast(`Added ${SAMPLE_NAME} (My programs).`);
  });
  panel.querySelector('.sel-all')?.addEventListener('click', (e) => {
    e.stopPropagation();
    selecting = new Set(selecting.size === list.length ? [] : list.map((p) => p.id));
    renderProjects();
  });
  panel.querySelector('.del-picked')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const names = list.filter((p) => selecting.has(p.id)).map((p) => p.name);
    const shown = names.length > 8 ? [...names.slice(0, 8), `and ${names.length - 8} more`] : names;
    const ok = await modal({ message: `Delete ${names.length} program${names.length > 1 ? 's' : ''}? This cannot be undone.\n\n${shown.join('\n')}`, cancel: true });
    if (!ok) return;
    deleteProjects([...selecting]);
    toast(`Deleted ${names.length} program${names.length > 1 ? 's' : ''}.`);
    selecting = null;
    renderProjects();
  });
  panel.querySelectorAll('.proj').forEach((row, i) => {
    const id = row.dataset.id;
    fillProgramRow(row, list[i]);
    row.querySelector('.open').addEventListener('click', (e) => {
      if (selecting) { e.stopPropagation(); selecting.has(id) ? selecting.delete(id) : selecting.add(id); renderProjects(); return; }
      loadProject(id); panel.hidden = true;
    });
    row.querySelector('.pick')?.addEventListener('change', (e) => { e.target.checked ? selecting.add(id) : selecting.delete(id); renderProjects(); });
    row.querySelector('.ren')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const name = await modal({ message: `New name for "${list[i].name}"`, defaultValue: list[i].name, input: true, cancel: true, okLabel: 'Rename' });
      if (!name || !name.trim() || !store.projects[id]) return;
      renameProject(id, name);
      renderProjects();
    });
    row.querySelector('.del')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const ok = await modal({ message: `Delete "${list[i].name}"? This cannot be undone.`, cancel: true });
      if (!ok) return;
      deleteProjects([id]);
      renderProjects();
    });
  });
}

// ---------- files ----------
const fileBase = (name) => name.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Program';
/** Hands `blob` to the viewer as `filename` (`ext` is its extension). `done` says what to do with it once saved. */
async function saveBlob(blob, filename, ext, done) {
  const downloads = window.claude && typeof window.claude.use === 'function' ? await window.claude.use('downloads') : null;
  if (downloads) {
    // Published (claude.ai) version: the viewer confirms the save. ".llsp3" may not be an allowed extension there.
    try {
      await downloads.save({ filename, data: blob });
      toast(`Saved ${filename}. ${done}`);
    } catch (err) {
      if (err && err.code === 'rejected_extension' && ext !== '.zip') {
        await downloads.save({ filename: `${filename}.zip`, data: blob });
        toast(`Saved ${filename}.zip. Rename it to "${filename}" (remove .zip), then ${done.charAt(0).toLowerCase() + done.slice(1)}`, 'warn');
      } else if (!err || err.code !== 'declined') throw err;
    }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  toast(`Saved ${filename}. ${done}`);
}
$('#btnSave').addEventListener('click', async () => {
  const p = currentProject();
  persistWorkspace();
  try {
    const blob = await exportLlsp3(workspace, p.name, { build: programBuild(), slot: p.slot || 0, launch: p.launch, id: p.id });
    await saveBlob(blob, `${fileBase(p.name)}.llsp3`, '.llsp3', 'Open it in the SPIKE App with Open Project.');
  } catch (err) {
    console.error(err);
    toast('Could not save: ' + err.message, 'error');
  }
});
// Every program in My programs, each its own .llsp3, in one .zip. Open takes the .zip back.
$('#btnSaveAll').addEventListener('click', async () => {
  persistWorkspace();
  const btn = $('#btnSaveAll');
  btn.disabled = true;
  const scratch = new B.Workspace();   // a hidden workspace to turn each program's blocks into a file
  try {
    const zip = new window.JSZip(), used = new Set(), failed = [];
    for (const p of Object.values(store.projects).sort(byName)) {
      let file = fileBase(p.name);
      for (let n = 2; used.has(file.toLowerCase()); n++) file = `${fileBase(p.name)} (${n})`;
      used.add(file.toLowerCase());
      try {
        let ws = workspace, build = programBuild();
        if (p.id !== store.current) {
          B.Events.disable();
          try { scratch.clear(); B.serialization.workspaces.load(p.state, scratch); } finally { B.Events.enable(); }
          ws = scratch; build = normalizeBuild(p.build || store.lastBuild || defaultBuild());
        }
        zip.file(`${file}.llsp3`, await exportLlsp3(ws, p.name, { build, slot: p.slot || 0, launch: p.launch, id: p.id }));
      } catch (err) { console.error(err); failed.push(p.name); }
    }
    const count = Object.keys(store.projects).length - failed.length;
    const blob = await zip.generateAsync({ type: 'blob', mimeType: 'application/zip' });
    const day = new Date().toLocaleDateString('en-CA');   // YYYY-MM-DD
    await saveBlob(blob, `FLL programs ${day}.zip`, '.zip', `${count} program${count === 1 ? '' : 's'}. Unzip it to open them in the SPIKE App, or open the .zip here to get them all back.`);
    if (failed.length) toast(`Left out (could not be saved): ${failed.join(', ')}`, 'error');
  } catch (err) {
    console.error(err);
    toast('Could not save: ' + err.message, 'error');
  } finally {
    scratch.dispose();
    btn.disabled = false;
  }
});

const fileInput = $('#fileOpen');
$('#btnOpen').addEventListener('click', () => { fileInput.value = ''; fileInput.click(); });
fileInput.addEventListener('change', () => { if (fileInput.files[0]) openFile(fileInput.files[0]); });
document.addEventListener('dragover', (e) => { e.preventDefault(); });
document.addEventListener('drop', (e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) openFile(f); });

async function openFile(file) {
  try {
    const data = await file.arrayBuffer();
    const zip = await window.JSZip.loadAsync(data);
    const inner = zip.file('manifest.json') ? [] : zip.file(/\.llsp3$/i).filter((f) => !/(^|\/)(__MACOSX|\.)/.test(f.name));
    if (!inner.length) {
      const r = await importLlsp3(data);
      await addPrograms([{ ...r, name: r.name || file.name.replace(/\.llsp3$/i, '') }], file.name);
      return;
    }
    // a .zip of .llsp3 files (from Save all)
    const items = [], failed = [];
    for (const f of inner) {
      const fallback = f.name.replace(/^.*\//, '').replace(/\.llsp3$/i, '');
      try { const r = await importLlsp3(await f.async('uint8array')); items.push({ ...r, name: r.name || fallback }); } catch (err) { console.error(err); failed.push(fallback); }
    }
    await addPrograms(items, file.name, failed);
  } catch (err) {
    console.error(err);
    toast(err.message || 'Could not open that file.', 'error');
  }
}

// Programs compare by what they do: their blocks (not block ids or where they sit), robot, start and slot.
const sameKey = (v) => (Array.isArray(v) ? v.map(sameKey) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).filter((k) => k !== 'id' && k !== 'x' && k !== 'y').sort().map((k) => [k, sameKey(v[k])])
    .filter(([, x]) => !(x && typeof x === 'object' && !Array.isArray(x) && !Object.keys(x).length)))
  : v);
const slotOf = (p) => (Number.isInteger(p.slot) ? p.slot : 0);
/** What differs between two programs, in words ([] when they are the same). */
function differences(a, b, scratch) {
  const blocks = (state) => {
    B.Events.disable();
    try { scratch.clear(); B.serialization.workspaces.load(state, scratch); return JSON.stringify(sameKey(B.serialization.workspaces.save(scratch))); } finally { B.Events.enable(); }
  };
  const robotOf = (p) => JSON.stringify(normalizeBuild(p.build || store.lastBuild || defaultBuild()));
  const out = [];
  if (blocks(a.state) !== blocks(b.state)) out.push('blocks');
  if (robotOf(a) !== robotOf(b)) out.push('robot');
  if (JSON.stringify(a.launch || null) !== JSON.stringify(b.launch || null)) out.push('start');
  if (slotOf(a) !== slotOf(b)) out.push('hub slot');
  return out;
}
const listWords = (w) => (w.length < 2 ? w.join('') : `${w.slice(0, -1).join(', ')} and ${w[w.length - 1]}`);
/**
 * Puts opened programs in My programs. One with the name of a program already here, and the same blocks, robot,
 * start and slot, is left as it is; one that differs asks, like the Mac's Finder: keep both, skip it or replace it.
 */
async function addPrograms(items, fileName, failed = []) {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  persistWorkspace();   // the program on screen, as it is now, before comparing with it or replacing it
  const scratch = new B.Workspace();
  const added = [], replaced = [], same = [], skipped = [], warned = [];
  let show = null, rest = null;   // rest: the choice ticked "for the rest"
  try {
    // compare first, so the question can say how many more will be asked
    // the same program: the one this file was saved from (even if renamed since), else one with its name
    const plan = items.map((it) => {
      const key = it.name.trim().toLowerCase();
      const mine = it.id && store.projects[it.id];
      const here = mine ? [mine] : Object.values(store.projects).filter((p) => p.name.trim().toLowerCase() === key);
      const diffs = here.map((p) => [...(p.name.trim().toLowerCase() !== key ? ['name'] : []), ...differences(p, it, scratch)]);
      return { here, diffs, twin: here.find((p, j) => !diffs[j].length) };
    });
    for (let i = 0; i < items.length; i++) {
      const it = items[i], { here, diffs, twin } = plan[i];
      if (twin) { same.push(it.name); show = twin.id; continue; }
      let choice = 'both';
      if (here.length) {
        choice = rest;
        if (!choice) {
          const more = plan.slice(i + 1).filter((x) => x.here.length && !x.twin).length;
          const r = await modal({
            message: here[0].name.trim().toLowerCase() === it.name.trim().toLowerCase()
              ? `A program named "${here[0].name}" is already in My programs. Do you want to replace it with the one in ${fileName}?`
              : `"${it.name}" in ${fileName} is "${here[0].name}" in My programs, renamed. Do you want to replace it with the one in the file?`,
            hint: `${(() => {
              const d = diffs[0].filter((w) => w !== 'name');
              return d.length ? `Their ${listWords(d)} ${d.length > 1 || d[0] === 'blocks' ? 'are' : 'is'} different.` : 'Only the name is different.';
            })()} Replacing it can't be undone.`,
            check: more ? `Do the same for the ${more === 1 ? 'next one like this' : `other ${more} like this`}` : null,
            buttons: [{ label: 'Keep both', value: 'both' }, { label: items.length > 1 ? 'Skip' : 'Stop', value: 'skip' }, { label: 'Replace', value: 'replace', primary: true }],
            escape: 'skip',
          });
          choice = more ? r.value : r;
          if (more && r.all) rest = choice;
        }
      }
      if (choice === 'skip') { skipped.push(it.name); continue; }
      if (choice === 'replace') {
        const p = here[0];
        Object.assign(p, { name: it.name, state: it.state, build: normalizeBuild(it.build || store.lastBuild || defaultBuild()), launch: it.launch || null, slot: it.slot, updated: Date.now() });
        forgetEnd(p);
        replaced.push(p.name); show = p.id; matchBarKey = '';
      } else {
        let name = it.name;
        const taken = (n) => Object.values(store.projects).some((p) => p.name.trim().toLowerCase() === n.trim().toLowerCase());
        for (let n = 2; taken(name); n++) name = `${it.name} ${n}`;   // "Program 2", as the Finder does
        const id = it.id && !store.projects[it.id] ? it.id : uid();
        store.projects[id] = { id, name, state: it.state, updated: Date.now(), build: normalizeBuild(it.build || store.lastBuild || defaultBuild()), launch: it.launch || null, slot: it.slot };
        added.push(name); show = id;
      }
      if (it.warnings?.length) warned.push(it);
    }
  } finally { scratch.dispose(); }
  if (show) loadProject(show); else saveStore();
  syncSlot();
  matchBarKey = '';
  if (items.length === 1 && !failed.length) {
    const it = items[0];
    if (warned.length) toast(it.warnings.slice(0, 3).join(' '), 'warn');
    else if (same.length) toast(`"${it.name}" is already in My programs, just the same.`);
    else if (replaced.length) toast(`Replaced "${replaced[0]}" with the one in ${fileName}.`);
    else if (added.length) toast(added[0] === it.name ? `Opened ${fileName}` : `Opened ${fileName} as "${added[0]}".`);
    return;
  }
  const n = (k, w) => `${k} ${w}`;
  const parts = [added.length && n(added.length, 'added'), replaced.length && n(replaced.length, 'replaced'), same.length && n(same.length, 'already here'), skipped.length && n(skipped.length, 'skipped')].filter(Boolean);
  toast(`${fileName}: ${parts.join(', ') || 'nothing to add'}.`
    + (warned.length ? ` Check ${warned.map((w) => w.name).join(', ')}: some blocks were changed.` : '')
    + (failed.length ? ` Could not open: ${failed.join(', ')}.` : ''), failed.length ? 'error' : warned.length ? 'warn' : 'info');
}

// ---------- robot builder ----------
function applyBuildFromUi(b) {
  robot.applyBuild(b);
  hub.updatePortTypes();
  if (!runtime.running) robot.setPose(robot.x, robot.y);
  const p = currentProject();
  if (p) { if (p.end && JSON.stringify(p.build) !== JSON.stringify(robot.build)) forgetEnd(p); p.build = robot.build; p.updated = Date.now(); }
  store.lastBuild = robot.build;
  saveStore();
}
sim.renderer.domElement.addEventListener('pointerdown', () => sim.endChase(), { capture: true });
// The robot builder (legobuilder.js): the Driving Base with the sensors the child snaps on and plugs into ports, and
// its attachment (a built-in one, none, or the child's own build from real LEGO parts). Every change goes straight
// onto the robot on the table and is saved with the project.
const legoBuilder = new AttachmentBuilder({
  normalize: normalizeBuild,
  presets: {
    'training-camp': { ...PRESETS['training-camp'], label: 'Training Camp robot' },
    'guided-mission': { ...PRESETS['guided-mission'], label: 'Guided Mission robot' },
    advanced: { ...advancedBuild(), label: 'Advanced Driving Base', name: 'Advanced Driving Base with LEGO\'s Lift Arm and Dozer Blade' },
  },
  onChange: (b, customLdr) => {
    if (customLdr !== null && customLdr !== undefined) store.lastCustom = { module: 'custom', ldr: customLdr };
    applyBuildFromUi(b);
  },
});
function openBuilder() {
  runtime.stop();
  legoBuilder.open(robot.build, (store.lastCustom || {}).ldr || '');
}
$('#btnRobot').addEventListener('click', openBuilder);
window.legoBuilder = legoBuilder;   // for tests, like window.spikeApp

// ---------- workspace tools ----------
$('#btnFit').addEventListener('click', () => workspace.zoomToFit());
$('#btnZoomIn').addEventListener('click', () => workspace.zoomCenter(1));
$('#btnZoomOut').addEventListener('click', () => workspace.zoomCenter(-1));
$('#btnUndo').addEventListener('click', () => workspace.undo(false));
$('#btnRedo').addEventListener('click', () => workspace.undo(true));

// ---------- sim view tools ----------
// a running program stops first, as you'd stop the real robot before picking it up
$('#btnResetPos').addEventListener('click', () => {
  if (inMatchNow()) {                  // in a match: by the rules, and the models stay as they are
    if (runtime.running) stopRun(); else scoring.interrupt();
    runtime.setStepMode(false);
    if (scoring.mayUse(homeSide(world.startPose.x))) { robot.resetPose(); robot.homeTools(); scoring.placed(); }
    else toast(`${sideRule()} This program starts on the ${homeSide(world.startPose.x)}, and the robot must be launched from the ${scoring.match.allowed}.`, 'warn');
    return;
  }
  stopRun(); runtime.setStepMode(false); robot.resetPose(); robot.homeTools(); world.resetObstacles(); if (world.season) placeEquipment(true);
});
// Start match / End match: a match is the competition (2:30 on the clock, launches from a launch area, precision
// tokens); outside one, Run is free practice
$('#btnLaunch').addEventListener('click', () => {
  if (scoring.match.launched && !scoring.match.ended) {
    runtime.stop();
    scoring.endMatch();
    hub.matchLeft = null;          // the scoring's own "Match over" message reports the score
    return;
  }
  startMatch();
});
// ---------- boards (tables) ----------
const DEG = Math.PI / 180;
const boardSelect = $('#boardSelect');
boardSelect.innerHTML = BOARDS.map((b) => `<option value="${b.id}">${b.name}</option>`).join('');
/** Match rules, scores and mission cards only make sense on the season table. */
function applyBoardUi() {
  const season = !!world.season;
  $('#btnLaunch').hidden = !season;
  $('#scoreChip').hidden = !season;
  if (!season) { modelCard.closeSheet(); if (!modelCard.card.hidden) modelCard.close(); if (world.physics) world.physics.spawnEquipment([]); sim.buildEquipment([]); }
  equipmentShown = false;      // back on the season table the keystone comes back to home
  boardSelect.value = (world.board && world.board.id) || 'season';
  const b = world.board || {};
  $('#btnGuide').hidden = !b.guide;
  if (b.guide) $('#btnGuide').href = b.guide;
  calReadout.hidden = !b.lane;
  calShown = '';
}
// The calibration strip measures the robot the way you would on the real one: where the middle of its wheels is on
// the tape measure (0 at the start line), which line of sheet 2's fan its front is on (the angle from the start
// point), which way it points, how far off the middle it is, and how long the program took.
const calReadout = $('#calReadout');
let calShown = '';
function updateCalReadout() {
  const lane = world.board && world.board.lane;
  if (!lane || calReadout.hidden) return;
  const along = robot.x - lane.x0, side = robot.y - lane.y;
  const turn = ((robot.heading % 360) + 540) % 360 - 180;
  const deg = (v) => (Math.abs(v) < 0.05 ? '0°' : `${Math.abs(v).toFixed(1)}° ${v > 0 ? 'right' : 'left'}`);
  // the middle of the robot's front, as far ahead of the wheels as its furthest part
  const h = robot.heading * DEG;
  const o = world.physics && world.physics.robotOutline();
  const front = o ? Math.max(...o.pts.map(([x, y]) => (x - robot.x) * Math.cos(h) + (y - robot.y) * Math.sin(h))) : 0;
  const fx = along + front * Math.cos(h), fy = side + front * Math.sin(h);
  const fan = Math.atan2(fy, fx) / DEG;
  const sideTxt = Math.abs(side) < 0.05 ? 'on the middle' : `${Math.abs(side).toFixed(1)} cm ${side > 0 ? 'right' : 'left'} of the middle`;
  const html = `<b>Wheels at ${along.toFixed(1)} cm from the start line</b><small>Front on the ${deg(fan)} line · pointing ${deg(turn)}</small><small>${sideTxt} · program time ${robot.time.toFixed(2)} s</small>`;
  if (html !== calShown) { calReadout.innerHTML = html; calShown = html; }
}

// every mission model is on the table (the Models panel that hid some was taken out; a saved choice is dropped)
if (store.hiddenMissions) { delete store.hiddenMissions; saveStore(); }
world.setHiddenModels(new Set());
async function switchBoard(id, quiet) {
  const b = boardById(id);
  runtime.stop();
  hub.matchLeft = null;
  scoring.reset();
  sim.resetEffects();
  const ok = await world.loadBoard(b);
  robot.resetPose();
  store.board = b.id; saveStore();
  applyBoardUi();
  if (!quiet) toast(ok ? `${b.name} loaded.` : `${b.name} could not be loaded; using the line practice table.`);
}
boardSelect.addEventListener('change', () => switchBoard(boardSelect.value));
switchBoard(store.board || 'season', true);
$('#btnFollow').addEventListener('click', (e) => { sim.endChase(); sim.follow = !sim.follow; e.currentTarget.classList.toggle('active', sim.follow); });

// ---------- Python view ----------
function currentPython() {
  const res = compilePython(workspace, { ...robot.config, calibration: robot.geom.calibration, hub: robot.build.hub });
  if (res.warnings.length) toast(res.warnings.slice(0, 2).join(' '), 'warn');
  return res.code;
}
$('#btnPython').addEventListener('click', () => {
  const code = currentPython();
  const back = document.createElement('div');
  back.className = 'spike-modal-back';
  back.innerHTML = `<div class="spike-modal wide" role="dialog" aria-modal="true">
    <h3>Python for the SPIKE App</h3>
    <p class="hint">Paste this into a Python project in the SPIKE App, or use "Send to hub" to upload it over Bluetooth.</p>
    <textarea class="code" readonly spellcheck="false"></textarea>
    <div class="btns"><button type="button" class="cancel">Close</button><button type="button" class="ok">Copy</button></div>
  </div>`;
  back.querySelector('.code').value = code;
  document.body.appendChild(back);
  back.querySelector('.cancel').addEventListener('click', () => back.remove());
  back.querySelector('.ok').addEventListener('click', async () => {
    const ta = back.querySelector('.code');
    try { await navigator.clipboard.writeText(code); toast('Python copied to the clipboard.'); }
    catch { ta.focus(); ta.select(); toast('Press Ctrl/Cmd+C to copy.', 'warn'); }
  });
});

// ---------- hub over Web Bluetooth ----------
const hubBtn = $('#btnHub'), sendBtn = $('#btnSendHub'), saveHubBtn = $('#btnSaveHub'), clearHubBtn = $('#btnClearHub'), stopHubBtn = $('#btnStopHub'), slotSel = $('#hubSlot');
let hubLink = null;
// The hub keeps 20 programs (slots 0-19), like the SPIKE App's slot picker. Each project remembers its slot, which
// also goes into its .llsp3.
slotSel.innerHTML = Array.from({ length: 20 }, (_, i) => `<option value="${i}">Slot ${i}</option>`).join('');
function hubSlot() { const p = currentProject(); return p && Number.isInteger(p.slot) ? p.slot : 0; }
function syncSlot() { const el = $('#hubSlot'); if (el && el.options.length) el.value = String(hubSlot()); }   // also from loadProject, which can run before this point
slotSel.addEventListener('change', () => { const p = currentProject(); if (p) { p.slot = Number(slotSel.value); saveStore(); } });
function hubUi() {
  const on = !!(hubLink && hubLink.connected);
  hubBtn.textContent = on ? hubLink.name : 'Connect hub';
  hubBtn.classList.toggle('connected', on);
  sendBtn.hidden = !on;
  saveHubBtn.hidden = !on;
  clearHubBtn.hidden = !on;
  stopHubBtn.hidden = !on;
  slotSel.hidden = !on;
  syncSlot();
}
if (!bleSupported()) {
  hubBtn.addEventListener('click', () => toast('This browser cannot talk to the hub over Bluetooth. Use Chrome or Edge on a laptop or Android, or save the .llsp3 and open it in the SPIKE App.', 'warn'));
} else {
  hubBtn.addEventListener('click', async () => {
    if (hubLink && hubLink.connected) { hubLink.disconnect(); return; }
    hubLink = new SpikeHub();
    hubLink.on('status', (s) => toast(s));
    hubLink.on('console', (t) => toast('Hub: ' + t, /Error|Traceback|Exception/.test(t) ? 'error' : 'info'));
    hubLink.on('disconnect', () => { toast('Hub disconnected.', 'warn'); hub.setReal(null); hubUi(); });
    hubLink.on('devices', (d) => hub.setReal(d));   // live readings: the hub panel can show the real robot's
    try {
      await hubLink.connect();
      try { await hubLink.startLive(100); } catch (err) { toast('The hub would not send live readings: ' + (err.message || err), 'warn'); }
    } catch (err) {
      if (err && err.name === 'NotFoundError') toast('No hub chosen. Turn the hub on and make sure Bluetooth is enabled, then try again.', 'warn');
      else toast('Could not connect: ' + (err.message || err), 'error');
    }
    hubUi();
  });
}
/**
 * What sending project `p` to `slot` would replace: the project this browser last sent to that slot of this hub or,
 * when it has sent none there, the other projects set to the same slot. Null when there is nothing to warn about.
 */
function slotConflict(p, slot, hubName) {
  const last = store.hubSlots?.[hubName]?.[slot];
  if (last === null) return null;   // emptied from here with Clear slot
  if (last) return last.id === p.id ? null : `Slot ${slot} of ${hubName} has "${store.projects[last.id]?.name || last.name}".`;
  const others = Object.values(store.projects).filter((q) => q.id !== p.id && (Number.isInteger(q.slot) ? q.slot : 0) === slot).map((q) => `"${q.name}"`);
  if (!others.length) return null;
  const list = others.slice(0, 3).join(', ') + (others.length > 3 ? ` and ${others.length - 3} more` : '');
  return `${list} ${others.length > 1 ? 'are' : 'is'} also set to slot ${slot}.`;
}
let hubBusy = false;
function setHubBusy(on) { hubBusy = on; for (const el of [sendBtn, saveHubBtn, clearHubBtn, slotSel]) el.disabled = on; }
/** Upload the open project to its slot and, with `start`, run it there at once. */
async function sendToHub(btn, start) {
  if (hubBusy || !hubLink || !hubLink.connected) return;
  setHubBusy(true);
  const label = btn.textContent, p = currentProject(), slot = hubSlot(), link = hubLink;
  try {
    const conflict = slotConflict(p, slot, link.name);
    if (conflict && !await modal({ message: `${conflict}\nReplace what is in the slot with "${p.name}"? To keep it, cancel and pick another slot.`, cancel: true, okLabel: 'Replace', careful: true })) return;
    if (!link.connected) return;
    const code = currentPython();
    // from here the slot is this project's: an upload clears it first
    ((store.hubSlots ||= {})[link.name] ||= {})[slot] = { id: p.id, name: p.name };
    p.slot = slot;
    saveStore();
    await link.uploadProgram(code, slot, { start, onProgress: (f) => { btn.textContent = `${start ? 'Sending' : 'Saving'} ${Math.round(f * 100)}%`; } });
  } catch (err) {
    toast(`${start ? 'Sending' : 'Saving'} failed: ` + (err.message || err), 'error');
  } finally {
    setHubBusy(false);
    btn.textContent = label;
  }
}
sendBtn.addEventListener('click', () => sendToHub(sendBtn, true));
saveHubBtn.addEventListener('click', () => sendToHub(saveHubBtn, false));
clearHubBtn.addEventListener('click', async () => {
  if (hubBusy || !hubLink || !hubLink.connected) return;
  setHubBusy(true);
  const slot = hubSlot(), link = hubLink, last = store.hubSlots?.[link.name]?.[slot];
  try {
    const what = last ? `"${store.projects[last.id]?.name || last.name}", the last program sent there from this browser` : 'whatever program is there';
    if (!await modal({ message: `Clear slot ${slot} of ${link.name}?\nThis deletes ${what}. My programs keeps its copies.`, cancel: true, okLabel: 'Clear slot', careful: true })) return;
    if (!link.connected) { toast('Hub disconnected: the slot was not cleared.', 'warn'); return; }
    if (await link.clearSlot(slot)) {
      ((store.hubSlots ||= {})[link.name] ||= {})[slot] = null;
      saveStore();
      toast(`Slot ${slot} of ${link.name} is empty now.`);
    } else toast(`The hub did not clear slot ${slot}. It may already be empty.`, 'warn');
  } catch (err) {
    toast('Could not clear the slot: ' + (err.message || err), 'error');
  } finally { setHubBusy(false); }
});
stopHubBtn.addEventListener('click', async () => {
  if (!hubLink || !hubLink.connected) return;
  try { await hubLink.stopProgram(hubSlot()); } catch (err) { toast('Could not stop: ' + (err.message || err), 'error'); }
});
hubUi();

// ---------- draggable divider between the blocks and the simulator ----------
(() => {
  const splitter = $('#splitter'), pane = $('.simpane'), layout = $('.layout');
  const isColumn = () => getComputedStyle(layout).flexDirection.startsWith('column');
  const apply = (size) => {
    if (isColumn()) pane.style.flex = `0 0 ${size}px`; else pane.style.flex = `0 0 ${size}px`;
  };
  const saved = (() => { try { return JSON.parse(localStorage.getItem('spikesim.split') || 'null'); } catch { return null; } })();
  if (saved) { if (!isColumn() && saved.w) pane.style.flex = `0 0 ${saved.w}px`; if (isColumn() && saved.h) pane.style.flex = `0 0 ${saved.h}px`; }
  let drag = null;
  splitter.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const rect = pane.getBoundingClientRect();
    drag = { column: isColumn(), startX: e.clientX, startY: e.clientY, startW: rect.width, startH: rect.height };
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add('active');
    document.body.classList.add('resizing');
  });
  splitter.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const total = layout.getBoundingClientRect();
    let size;
    if (drag.column) size = Math.min(total.height - 160, Math.max(180, drag.startH + (e.clientY - drag.startY)));
    else size = Math.min(total.width - 420, Math.max(280, drag.startW - (e.clientX - drag.startX)));
    apply(size);
    B.svgResize(workspace);
  });
  const end = () => {
    if (!drag) return;
    const rect = pane.getBoundingClientRect();
    const next = Object.assign({}, saved || {}, drag.column ? { h: Math.round(rect.height) } : { w: Math.round(rect.width) });
    try { localStorage.setItem('spikesim.split', JSON.stringify(next)); } catch { /* ignore */ }
    drag = null;
    splitter.classList.remove('active');
    document.body.classList.remove('resizing');
    B.svgResize(workspace);
  };
  splitter.addEventListener('pointerup', end);
  splitter.addEventListener('pointercancel', end);
  splitter.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 80 : 20;
    const rect = pane.getBoundingClientRect();
    if (isColumn() ? (e.key === 'ArrowUp' || e.key === 'ArrowDown') : (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      const grow = e.key === 'ArrowLeft' || e.key === 'ArrowDown';
      apply((isColumn() ? rect.height : rect.width) + (grow ? step : -step));
      B.svgResize(workspace);
    }
  });
  window.addEventListener('resize', () => { pane.style.flex = ''; });
})();

// ---------- main loop ----------
let last = performance.now();
let acc = 0;
const STEP = 1 / 200;

// ---------- hand driving (WASD and Q/E, or the touch controls) when no program is running ----------
const drive = { keys: new Set(), stick: null, warned: false, idle: 0 };
const typing = () => { const a = document.activeElement; return !!(a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || a.isContentEditable)); };
/** A drive input (a key or a pad button) went down; false when hand driving is not allowed right now. */
function driveDown(k) {
  if (runtime.running || replay.active) return false;
  if (scoring.match.launched && !scoring.match.ended) { if (!drive.warned) { drive.warned = true; toast('Hands off during a match: the robot drives itself. Press Run for free driving.', 'warn'); } return false; }
  drive.keys.add(k);
  return true;
}
// The arrow keys drive like W A S D when no program is running (while one runs they press the hub's buttons).
const ARROWS = { ArrowUp: 'w', ArrowDown: 's', ArrowLeft: 'a', ArrowRight: 'd' };
const driveKey = (e) => { const k = e.key.toLowerCase(); return ARROWS[e.key] || ('wasdqezx'.includes(k) && k.length === 1 ? k : null); };
document.addEventListener('keydown', (e) => {
  const k = driveKey(e);
  if (!k || e.metaKey || e.ctrlKey || e.altKey || typing()) return;
  if (ARROWS[e.key] && (runtime.running || replay.active)) return;
  if (driveDown(k)) e.preventDefault();
});
document.addEventListener('keyup', (e) => { const k = driveKey(e); if (k) drive.keys.delete(k); });
window.addEventListener('blur', () => drive.keys.clear());
// Touch controls (shown by the stylesheet on touch screens only). The thumbstick is analog: how far it is pushed
// sets the speed, sideways sets the steering. The buttons act like holding a key.
(() => {
  const stick = $('#stick'), knob = stick.querySelector('.stick-knob');
  let id = null;
  const move = (e) => {
    const r = stick.getBoundingClientRect(), R = r.width / 2 - 14;
    let dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
    const d = Math.hypot(dx, dy);
    if (d > R) { dx *= R / d; dy *= R / d; }
    knob.style.transform = `translate(${dx}px, ${dy}px)`;
    drive.stick = { x: dx / R, y: -dy / R };
  };
  const end = () => { id = null; stick.classList.remove('live'); knob.style.transform = ''; drive.stick = null; };
  stick.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (!driveDown('stick')) return;
    drive.keys.delete('stick');
    id = e.pointerId; stick.setPointerCapture(id); stick.classList.add('live'); move(e);
  });
  stick.addEventListener('pointermove', (e) => { if (e.pointerId === id) move(e); });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) stick.addEventListener(ev, (e) => { if (e.pointerId === id) end(); });
})();
for (const btn of document.querySelectorAll('#touchPad button')) {
  const k = btn.dataset.key;
  const up = () => { drive.keys.delete(k); btn.classList.remove('held'); };
  btn.addEventListener('pointerdown', (e) => { e.preventDefault(); btn.setPointerCapture(e.pointerId); if (driveDown(k)) btn.classList.add('held'); });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) btn.addEventListener(ev, up);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}
scoring.on((ev) => { if (ev.type === 'reset' || ev.type === 'end') drive.warned = false; });
/** Set wheel and arm targets from the held keys; returns true while anything should keep moving. */
function driveFromKeys() {
  const k = drive.keys, cfg = robot.config, s = drive.stick;
  let fwd = (k.has('w') ? 1 : 0) - (k.has('s') ? 1 : 0);
  let turn = (k.has('d') ? 1 : 0) - (k.has('a') ? 1 : 0);          // d turns right (clockwise)
  if (s) { if (Math.abs(s.y) > 0.15) fwd = s.y; if (Math.abs(s.x) > 0.15) turn = s.x; }   // the stick, past a dead zone
  const v = MAX_DEG_PER_S * 0.5;
  let l = 0, r = 0;
  if (fwd) { l = r = fwd * v; const ease = 1 - Math.min(1, Math.abs(turn)) * 0.7; if (turn > 0) r *= ease; else if (turn < 0) l *= ease; }   // arcs while moving
  else if (turn) { l = turn * v * 0.6; r = -turn * v * 0.6; }                           // pivots in place
  robot.motors[cfg.left].target = l; robot.motors[cfg.right].target = r;
  // Q and E: the attachment motor (the Advanced Driving Base's front tool motor D); Z and X: its back tool motor C
  const tools = cfg.tools || [];
  const arm = (cfg.attachment || tools[0]) && robot.motors[cfg.attachment || tools[0]];
  if (arm) arm.target = ((k.has('q') ? 1 : 0) - (k.has('e') ? 1 : 0)) * MAX_DEG_PER_S * 0.2;
  const arm2 = tools[1] && robot.motors[tools[1]];
  if (arm2) arm2.target = ((k.has('z') ? 1 : 0) - (k.has('x') ? 1 : 0)) * MAX_DEG_PER_S * 0.2;
  const moving = [robot.motors[cfg.left], robot.motors[cfg.right], arm, arm2].some((m) => m && (m.target !== 0 || Math.abs(m.velocity) > 1));
  return moving;
}
// One simulated step (1/200 s): the robot, the referee, the program's tick, and the match clock. The live loop and
// the step-back replay both use it, with the same microtask drain after each step, so a replay reproduces a run.
function simStep() {
  robot.update(STEP); scoring.update(STEP); runtime.tick();
  matchTick(STEP);
}
/** The match clock runs from the launch to the end of the match, between programs too (as on the real table). */
function matchTick(dt) {
  if (hub.matchLeft !== null && hub.matchLeft > 0 && scoring.match.launched && !scoring.match.ended) {
    hub.matchLeft -= dt;
    if (hub.matchLeft <= 0) { hub.matchLeft = 0; runtime.stop(); scoring.endMatch(); }
  }
}
// A full task boundary after every step (a MessageChannel hop: no timer clamping), so the program settles at its
// next yield before the next tick whatever the frame batching. That is what makes a replay match the live run.
const hop = new MessageChannel();
const drain = () => new Promise((resolve) => { hop.port1.onmessage = () => resolve(); hop.port2.postMessage(0); });
let frameBusy = false;
async function frame(now) {
  if (frameBusy) { requestAnimationFrame(frame); return; }
  frameBusy = true;
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  if (replay.active || (runtime.running && runtime.paused)) {
    acc = 0;                                            // paused at a step (or replaying): the clock stands still
  } else if (runtime.running) {
    acc += dt;
    while (acc >= STEP && runtime.running && !runtime.paused) { simStep(); acc -= STEP; await drain(); }
  } else if (drive.keys.size || drive.stick || driveFromKeys()) {
    driveFromKeys();                                   // hand driving: same fixed steps, scoring counts on free runs
    leaveEnd();
    acc += dt;
    while (acc >= STEP) { robot.update(STEP); scoring.update(STEP); matchTick(STEP); acc -= STEP; }
    drive.idle = 0;
    const steering = drive.stick || ['w', 'a', 's', 'd'].some((k) => drive.keys.has(k));
    if (steering && !sim.dragging) sim.startChase();   // the view drops in behind the robot while it is being driven (not for the arm alone)
  } else {
    acc = 0;
    if (world.physics) world.physics.idleStep(Math.min(dt, 0.05));
    // between programs in a match: the clock keeps running and the referee keeps watching pieces settle
    if (scoring.match.launched && !scoring.match.ended) { scoring.update(dt); matchTick(dt); }
    else if (dropSettle > 0) { scoring.update(dt); dropSettle -= dt; }
  }
  hub.update(now);
  updateCalReadout();
  updateMatchBar();
  updateStartInfo();
  // once the field has drawn, the robot builder's parts box loads in the background, part by part
  if (!partsPrefetch && (performance.now() > 30000 || (world.matReady && world.obstacles.every((o) => !o.model || o.hasModel)))) {
    partsPrefetch = true;
    setTimeout(() => loadLego().then((D) => partTemplates(D)).catch(() => {}), 1500);
  }
  sim.handsFree = !replay.active && !inMatchNow();
  sim.lostModels = world.season ? scoring.lostGuards() : null;
  if (!equipmentShown && world.season && world.matReady && world.physics && !runtime.running && !replay.active) { equipmentShown = true; placeEquipment(true); }      // M10's habitats glow red while knocked out of place
  if (!replay.active && !document.body.classList.contains('lego-building')) { sim.update(dt); sim.render(); }   // a replay draws nothing until it is back where it should be; the attachment builder covers the table
  frameBusy = false;
  requestAnimationFrame(frame);
}

// ---------- start ----------
if (store.current && store.projects[store.current]) loadProject(store.current);
else createProject(SAMPLE_NAME, SAMPLE_STATE, normalizeBuild({ ...PRESETS['training-camp'], preset: 'training-camp' }));   // LEGO's Training Camp lesson uses the Driving Base
// First visit: start from FIRST's official Guided Mission program (Mission 11) with the robot it was written for.
// First visit: open FIRST's published Guided Mission for Mission 11 with the robot it was written for.
// Hosts that cannot serve a .llsp3 archive (the artifact copy) get the same file base64-encoded as text.
const fromText = (res) => res.text().then((t) => Uint8Array.from(atob(t.replace(/\s+/g, '')), (ch) => ch.charCodeAt(0)).buffer);
const fetchSample = (path) => fetch(path, { cache: 'no-cache' })
  .then((res) => (res.ok ? res.arrayBuffer() : fetch(path.replace('.llsp3', '.b64.txt'), { cache: 'no-cache' }).then((r1) => (r1.ok ? fromText(r1) : fetch('https://mrubens.github.io/fll-practice/' + path).then((r2) => (r2.ok ? r2.arrayBuffer() : null))))))
  .catch(() => null);
// version 2: the turns use the standard steering blocks instead of the More Movement extension
if (store.guidedVersion !== 3) {
  fetchSample('samples/guided-mission-bioglow-11.llsp3').then(async (buf) => {
    if (!buf) return;
    const { state } = await importLlsp3(buf);
    store.guidedLoaded = true; store.guidedVersion = 3;
    createProject('Guided Mission (M11)', state, normalizeBuild({ ...PRESETS['guided-mission'], preset: 'guided-mission' }));
    toast('Loaded the official FIRST Guided Mission for Mission 11. Press Launch to watch it run.');
  });
}
requestAnimationFrame(frame);
window.addEventListener('resize', () => B.svgResize(workspace));

/** Test hook: run the current program from the robot's pose flat out with no drawing; resolves with the score when it ends. */
async function fastRun(maxSeconds = 600) {
  if (runtime.running || replay.active) runtime.stop();
  startRun();
  if (!runtime.running) return null;
  replay.active = true; updateRunState();
  const limit = 200 * maxSeconds;
  let steps = 0;
  await drain();
  while (runtime.running && steps < limit) { simStep(); steps++; await drain(); }
  if (runtime.running) runtime.stop();
  replay.active = false; sim.render(); updateRunState();
  return { steps, seconds: +(steps / 200).toFixed(1), score: scoring.score, met: Object.entries(scoring.state).filter(([, v]) => v.met).map(([k]) => k) };
}
window.spikeApp = { workspace, robot, world, runtime, sim, hub, store, scoring, modelCard, fastRun, compilePython: () => compilePython(workspace, { ...robot.config, calibration: robot.geom.calibration, hub: robot.build.hub }), exportLlsp3: (name) => exportLlsp3(workspace, name || currentProject().name, { build: programBuild(), slot: hubSlot(), launch: currentProject().launch, id: name ? undefined : currentProject().id }), importLlsp3, loadProject, createProject };

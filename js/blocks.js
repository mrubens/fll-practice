// Blockly setup: SPIKE-style blocks (Zelos renderer), custom fields, theme, toolbox and dialogs.
import { BLOCKS, SELECTORS, CATEGORIES, iconFor, KIND_SHADOW } from './spec.js';
import { defineMyBlocks, registerMyBlocksCategory, makeBlockDialog } from './myblocks.js';

const B = window.Blockly;

// ---------- custom fields ----------

/** Steering value (-100..100) displayed as "left: 30" / "straight" / "right: 30", edited with a SPIKE-style dial. */
class FieldSteering extends B.FieldNumber {
  constructor(value, validator) {
    super(value ?? 0, -100, 100, 1, validator);
  }
  static fromJson(options) {
    return new FieldSteering(options.value);
  }
  getText() {
    const v = Number(this.getValue()) || 0;
    if (v > 0) return `right: ${v}`;
    if (v < 0) return `left: ${v}`;
    return 'straight';
  }
  /** Dial dropdown: drag the knob around the wheel (100 = half a turn, like the SPIKE app) or nudge with - / +. */
  showEditor_() {
    const NS = 'http://www.w3.org/2000/svg';
    const el = (tag, attrs, parent) => {
      const n = document.createElementNS(NS, tag);
      for (const k in attrs) n.setAttribute(k, attrs[k]);
      if (parent) parent.appendChild(n);
      return n;
    };
    const div = B.DropDownDiv.getContentDiv();
    div.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'spike-steer-editor';
    // Laid out like the SPIKE app's dial: a magenta disc with ticks just inside its rim, a translucent wedge from
    // twelve o'clock to the knob, a white steering wheel that turns with the value, and a white knob on the rim.
    const SIZE = 260, C = SIZE / 2, R = 100, WHEEL_R = 46, KNOB_R = 19, DEG = Math.PI / 180, SWEEP = 1.45;
    const svg = el('svg', { viewBox: `0 0 ${SIZE} ${SIZE}`, width: SIZE, height: SIZE, class: 'dial' });
    el('circle', { cx: C, cy: C, r: R, class: 'bg' }, svg);
    const wedge = el('path', { class: 'wedge' }, svg);
    for (let i = 0; i < 36; i++) {
      const a = i * 10 * DEG, r0 = R - 22, r1 = R - 10;
      el('line', { x1: C + Math.sin(a) * r0, y1: C - Math.cos(a) * r0, x2: C + Math.sin(a) * r1, y2: C - Math.cos(a) * r1, class: 'tick' }, svg);
    }
    el('line', { x1: C, y1: C - WHEEL_R, x2: C, y2: C - R, class: 'ref' }, svg);     // twelve o'clock reference
    const pointer = el('line', { class: 'pointer' }, svg);
    const wheel = el('g', { class: 'wheel' }, svg);
    el('circle', { cx: C, cy: C, r: WHEEL_R, class: 'wheel-face' }, wheel);
    // three windows between swept spokes (centers at 12, 4 and 8 o'clock), so the spokes sit at 6, 10 and 2
    const P = (r, deg) => `${(C + Math.sin(deg * DEG) * r).toFixed(2)} ${(C - Math.cos(deg * DEG) * r).toFixed(2)}`;
    for (const base of [0, 120, 240]) {
      const ro = 38, ri = 15, half = 44, hub = 24, sweep = 14;
      const d = `M${P(ro, base - half)} A${ro} ${ro} 0 0 1 ${P(ro, base + half)} Q${P((ro + ri) / 2, base + half - sweep)} ${P(ri, base + hub)} A${ri} ${ri} 0 0 0 ${P(ri, base - hub)} Q${P((ro + ri) / 2, base - half + sweep)} ${P(ro, base - half)} Z`;
      el('path', { d, class: 'window' }, wheel);
    }
    el('circle', { cx: C, cy: C, r: 10, class: 'hub' }, wheel);
    const knob = el('g', { class: 'knob' }, svg);
    el('circle', { cx: 0, cy: 0, r: KNOB_R + 8, class: 'halo' }, knob);
    el('circle', { cx: 0, cy: 0, r: KNOB_R }, knob);
    el('path', { d: 'M0 7 L0 -7 M-5.5 -1.5 L0 -7 L5.5 -1.5', class: 'arrow' }, knob);
    const label = document.createElement('div');
    label.className = 'readout';
    const mkBtn = (txt, d) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = txt;
      b.addEventListener('pointerdown', (e) => { e.preventDefault(); set(Number(this.getValue()) + d); });
      return b;
    };
    const paint = () => {
      // SPIKE maps ±100 to ±145 degrees, so the knob never points straight down; its arrow shows the heading
      const v = Number(this.getValue()) || 0, a = v * SWEEP * DEG;
      const kx = C + Math.sin(a) * R, ky = C - Math.cos(a) * R;
      knob.setAttribute('transform', `translate(${kx} ${ky}) rotate(${v * 0.9})`);
      pointer.setAttribute('x1', C + Math.sin(a) * WHEEL_R); pointer.setAttribute('y1', C - Math.cos(a) * WHEEL_R);
      pointer.setAttribute('x2', kx); pointer.setAttribute('y2', ky);
      wheel.setAttribute('transform', `rotate(${v * SWEEP} ${C} ${C})`);
      const ex = C + Math.sin(a) * R, ey = C - Math.cos(a) * R;
      wedge.setAttribute('d', v === 0 ? '' : `M${C} ${C} L${C} ${C - R} A${R} ${R} 0 ${Math.abs(v) * SWEEP > 180 ? 1 : 0} ${v > 0 ? 1 : 0} ${ex} ${ey} Z`);
      label.textContent = this.getText();
    };
    const start = this.getValue();
    const silent = (v) => { B.Events.disable(); try { this.setValue(v); } finally { B.Events.enable(); } };
    const set = (v) => {
      silent(Math.max(-100, Math.min(100, Math.round(v))));
      paint();
    };
    // Like the SPIKE dial: left of the top is left, right is right, and the wheel stops at the bottom (±100).
    // A drag that would cross the bottom to the other side holds at the end instead of wrapping around.
    const fromPointer = (e) => {
      const r = svg.getBoundingClientRect();
      const dx = (e.clientX - r.left) * (SIZE / r.width) - C;
      const dy = (e.clientY - r.top) * (SIZE / r.height) - C;
      let v = Math.atan2(dx, -dy) / DEG / SWEEP;
      const cur = Number(this.getValue()) || 0;
      if (Math.abs(v) > 100) v = Math.sign(cur || v) * 100;                       // the dead zone at the bottom
      else if (Math.abs(cur) > 50 && Math.abs(v) > 50 && Math.sign(v) !== Math.sign(cur)) v = Math.sign(cur) * 100;
      set(v);
    };
    let dragging = false;
    svg.addEventListener('pointerdown', (e) => { e.preventDefault(); dragging = true; svg.setPointerCapture(e.pointerId); fromPointer(e); });
    svg.addEventListener('pointermove', (e) => { if (dragging) fromPointer(e); });
    svg.addEventListener('pointerup', () => { dragging = false; });
    svg.addEventListener('pointercancel', () => { dragging = false; });
    const row = document.createElement('div');
    row.className = 'row';
    row.appendChild(mkBtn('−', -1));
    row.appendChild(label);
    row.appendChild(mkBtn('+', 1));
    wrap.appendChild(svg);
    wrap.appendChild(row);
    div.appendChild(wrap);
    paint();
    B.DropDownDiv.setColour('#A6257C', '#A6257C');   // the SPIKE dial's deep magenta panel
    B.DropDownDiv.showPositionedByField(this, () => {   // closing commits the whole drag as a single undo step
      const final = this.getValue();
      if (final !== start) { silent(start); this.setValue(final); }
    });
  }
}
B.fieldRegistry.register('field_steering', FieldSteering);

/** 5x5 LED image stored as a 25-character brightness string ("9" = on, "0" = off), as the SPIKE app stores it. */
class FieldMatrix extends B.Field {
  static CELL = 7;
  static GAP = 1.5;
  static PAD = 4;
  constructor(value, validator) {
    super(value ?? '0'.repeat(25), validator);
    this.SERIALIZABLE = true;
    this.CURSOR = 'pointer';
    this.cells_ = [];
  }
  static fromJson(options) {
    return new FieldMatrix(options.value);
  }
  doClassValidation_(v) {
    if (v === null || v === undefined) return null;
    let s = String(v).replace(/[^0-9]/g, '');
    return s.padEnd(25, '0').slice(0, 25);
  }
  initView() {
    this.createBorderRect_();
    const { CELL, GAP, PAD } = FieldMatrix;
    for (let i = 0; i < 25; i++) {
      const r = Math.floor(i / 5), c = i % 5;
      const rect = B.utils.dom.createSvgElement(B.utils.Svg.RECT, {
        x: PAD + c * (CELL + GAP), y: PAD + r * (CELL + GAP), width: CELL, height: CELL, rx: 1.5, ry: 1.5,
      }, this.fieldGroup_);
      this.cells_.push(rect);
    }
    this.updateCells_();
  }
  updateSize_() {
    const { CELL, GAP, PAD } = FieldMatrix;
    const w = PAD * 2 + 5 * CELL + 4 * GAP;
    this.size_.width = w;
    this.size_.height = w;
    if (this.borderRect_) {
      this.borderRect_.setAttribute('width', String(w));
      this.borderRect_.setAttribute('height', String(w));
    }
  }
  render_() {
    this.updateCells_();
    this.updateSize_();
  }
  updateCells_() {
    const v = this.getValue() || '';
    this.cells_.forEach((rect, i) => {
      const b = Number(v[i] || 0);
      rect.setAttribute('fill', b ? `rgba(255,255,255,${(0.4 + 0.6 * b / 9).toFixed(2)})` : 'rgba(0,0,0,0.28)');
    });
  }
  getText() {
    return 'image';
  }
  showEditor_() {
    const div = B.DropDownDiv.getContentDiv();
    div.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'spike-matrix-editor';
    const grid = document.createElement('div');
    grid.className = 'grid';
    const v = (this.getValue() || '0'.repeat(25)).split('');
    const start = this.getValue();
    const silent = (val) => { B.Events.disable(); try { this.setValue(val); } finally { B.Events.enable(); } };
    const cells = [];
    const paint = () => cells.forEach((cell, i) => cell.classList.toggle('on', v[i] !== '0'));
    for (let i = 0; i < 25; i++) {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = 'cell';
      cell.setAttribute('aria-label', `pixel ${i + 1}`);
      cell.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        v[i] = v[i] !== '0' ? '0' : '9';
        paint();
        silent(v.join(''));
      });
      cells.push(cell);
      grid.appendChild(cell);
    }
    paint();
    const tools = document.createElement('div');
    tools.className = 'tools';
    const mk = (label, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('pointerdown', (e) => { e.preventDefault(); fn(); paint(); silent(v.join('')); });
      tools.appendChild(b);
    };
    mk('Clear', () => v.fill('0'));
    mk('Fill', () => v.fill('9'));
    mk('Smile', () => '9909999099000009000909990'.split('').forEach((c, i) => (v[i] = c)));
    mk('Heart', () => '0909099999999990999000900'.split('').forEach((c, i) => (v[i] = c)));
    wrap.appendChild(grid);
    wrap.appendChild(tools);
    div.appendChild(wrap);
    const block = this.getSourceBlock();
    B.DropDownDiv.setColour(block.getColour(), block.getColourTertiary ? block.getColourTertiary() : block.getColour());
    B.DropDownDiv.showPositionedByField(this, () => {   // one undo step per editing session
      const final = this.getValue();
      if (final !== start) { silent(start); this.setValue(final); }
    });
  }
}
B.fieldRegistry.register('field_matrix', FieldMatrix);

// ---------- block definitions ----------

function argDef(arg) {
  switch (arg.k) {
    case 'num': case 'posnum': case 'whole': case 'text': case 'sel':
      return { type: 'input_value', name: arg.n };
    case 'bool':
      return { type: 'input_value', name: arg.n, check: 'Boolean' };
    case 'field':
      return { type: 'field_dropdown', name: arg.n, options: arg.options };
    case 'var':
      return { type: 'field_variable', name: arg.n, variable: 'my variable', variableTypes: [''], defaultType: '' };
    default:
      throw new Error('unknown arg kind ' + arg.k);
  }
}

function blockDef(spec) {
  const cat = CATEGORIES[spec.cat];
  const def = { type: spec.op, inputsInline: true, style: `${spec.cat}_blocks`, tooltip: spec.msg.replace(/%(\w+)/g, '…') };
  const messages = [];
  let msg = [], args = [];
  const flush = () => { if (msg.length || args.length) messages.push({ msg: msg.join(' '), args }); msg = []; args = []; };
  const badge = spec.icon || cat.icon;
  if (badge && spec.kind !== 'reporter' && spec.kind !== 'boolean') {
    args.push({ type: 'field_image', src: iconFor(badge, cat.tertiary), width: 24, height: 24, alt: '' });
    msg.push('%1');
  }
  for (const token of spec.msg.split(' ')) {
    if (token.startsWith('%') && token !== '%%') {
      const arg = spec.args.find((a) => a.n === token.slice(1));
      if (!arg) throw new Error(`missing arg ${token} in ${spec.op}`);
      if (arg.k === 'stack') {
        flush();
        messages.push({ msg: '%1', args: [{ type: 'input_statement', name: arg.n }] });
      } else {
        args.push(argDef(arg));
        msg.push('%' + args.length);
      }
    } else {
      msg.push(token);
    }
  }
  flush();
  messages.forEach((m, i) => { def['message' + i] = m.msg; def['args' + i] = m.args; });
  switch (spec.kind) {
    case 'stack': def.previousStatement = null; def.nextStatement = null; break;
    case 'cap': def.previousStatement = null; break;
    case 'hat': def.nextStatement = null; def.hat = 'cap'; break;
    case 'reporter': def.output = null; break;
    case 'boolean': def.output = 'Boolean'; break;
  }
  return def;
}

function selectorDef(type, s) {
  const field = 'field_' + type;
  let arg;
  if (s.field === 'steering') arg = { type: 'field_steering', name: field, value: 0 };
  else if (s.field === 'matrix') arg = { type: 'field_matrix', name: field, value: '0'.repeat(25) };
  else if (s.field === 'number') arg = { type: 'field_number', name: field, value: s.min ?? 0, min: s.min, max: s.max, precision: s.precision };
  else arg = { type: 'field_dropdown', name: field, options: s.options };
  return { type, message0: '%1', args0: [arg], output: 'String', style: `${s.cat}_blocks` };
}

export function defineBlocks() {
  const defs = [];
  for (const spec of BLOCKS) defs.push(blockDef(spec));
  for (const [type, s] of Object.entries(SELECTORS)) defs.push(selectorDef(type, s));
  // Scratch-style numeric shadows used by wait / repeat.
  defs.push({ type: 'math_positive_number', message0: '%1', args0: [{ type: 'field_number', name: 'NUM', value: 1, min: 0 }], output: 'Number', style: 'math_blocks' });
  defs.push({ type: 'math_whole_number', message0: '%1', args0: [{ type: 'field_number', name: 'NUM', value: 10, min: 0, precision: 1 }], output: 'Number', style: 'math_blocks' });
  B.defineBlocksWithJsonArray(defs);
  defineMyBlocks();
}

// ---------- theme ----------

export function defineTheme() {
  const blockStyles = {}, categoryStyles = {};
  for (const [key, c] of Object.entries(CATEGORIES)) {
    blockStyles[`${key}_blocks`] = { colourPrimary: c.colour, colourSecondary: c.secondary, colourTertiary: c.tertiary };
    categoryStyles[`${key}_category`] = { colour: c.colour };
  }
  blockStyles.math_blocks = { colourPrimary: '#FFFFFF', colourSecondary: '#FFFFFF', colourTertiary: '#C8CDD6' };
  blockStyles.text_blocks = { colourPrimary: '#FFFFFF', colourSecondary: '#FFFFFF', colourTertiary: '#C8CDD6' };
  return B.Theme.defineTheme('spike', {
    base: B.Themes.Zelos,
    blockStyles,
    categoryStyles,
    componentStyles: {
      workspaceBackgroundColour: '#F6F7FA',
      toolboxBackgroundColour: '#FFFFFF',
      toolboxForegroundColour: '#424A57',
      flyoutBackgroundColour: '#EEF1F6',
      flyoutForegroundColour: '#424A57',
      flyoutOpacity: 1,
      scrollbarColour: '#AEB5C2',
      scrollbarOpacity: 0.6,
      insertionMarkerColour: '#1E2430',
      insertionMarkerOpacity: 0.25,
      cursorColour: '#1E2430',
    },
    fontStyle: { family: '"Nunito", "Helvetica Neue", Arial, sans-serif', weight: '700', size: 12 },
    startHats: true,
  });
}

// ---------- toolbox ----------

// The port a new sensor block starts on: the robot's first sensor of that kind (set from the robot's build), else A.
let sensorDefaults = {};
/** Set the ports new sensor blocks start on ({ color: 'B', distance: 'F' }); true when they changed. */
export function setSensorDefaults(map) {
  const next = { ...map };
  if (JSON.stringify(next) === JSON.stringify(sensorDefaults)) return false;
  sensorDefaults = next;
  return true;
}

/** Rebuild the palette with the current sensor ports (the flyout would otherwise reuse its old blocks as they were). */
export function refreshPalette(ws) {
  ws.updateToolbox(buildToolbox());
  const tbx = ws.getToolbox(), fl = tbx && tbx.getFlyout && tbx.getFlyout();
  if (!fl || !tbx.getInitialFlyoutContents_) return;
  const visible = fl.isVisible();
  if (fl.setRecyclingEnabled) fl.setRecyclingEnabled(false);
  fl.show(tbx.getInitialFlyoutContents_());
  if (fl.setRecyclingEnabled) fl.setRecyclingEnabled(true);
  if (!visible) { fl.setVisible(false); ws.resize(); }
}

function shadowFor(arg) {
  if (arg.k === 'sel') {
    const s = SELECTORS[arg.sel];
    const kind = (/[-_](color|distance|force)-sensor-selector$/.exec(arg.sel) || [])[1];
    const d = kind && sensorDefaults[kind] ? sensorDefaults[kind] : arg.d;
    const value = s.field === 'number' || s.field === 'steering' ? Number(d) : String(d);
    return { type: arg.sel, fields: { ['field_' + arg.sel]: value } };
  }
  const type = KIND_SHADOW[arg.k];
  if (!type) return null;
  const fieldName = type === 'text' ? 'TEXT' : 'NUM';
  const value = type === 'text' ? String(arg.d ?? '') : (arg.d === '' ? 0 : Number(arg.d));
  return { type, fields: { [fieldName]: value } };
}

export function toolboxBlock(spec, overrides = {}) {
  const entry = { kind: 'block', type: spec.op, inputs: {}, fields: {} };
  for (const arg of spec.args) {
    if (arg.k === 'field') entry.fields[arg.n] = overrides.fields?.[arg.n] ?? arg.d;
    const shadow = shadowFor(arg);
    if (shadow) entry.inputs[arg.n] = { shadow };
  }
  Object.assign(entry.inputs, overrides.inputs || {});
  return entry;
}

const CATEGORY_ORDER = ['movement', 'motors', 'light', 'sound', 'events', 'control', 'sensors', 'operators', 'variables', 'myblocks'];

export function buildToolbox() {
  const contents = [];
  for (const key of CATEGORY_ORDER) {
    const cat = CATEGORIES[key];
    const category = { kind: 'category', name: cat.name, categorystyle: `${key}_category` };
    if (key === 'variables') {
      category.custom = 'SPIKE_VARIABLES';
    } else if (key === 'myblocks') {
      category.custom = 'SPIKE_MYBLOCKS';
    } else {
      category.contents = BLOCKS.filter((b) => b.cat === key).map((b) => toolboxBlock(b));
    }
    contents.push(category);
  }
  return { kind: 'categoryToolbox', contents };
}

/** Toolbox category rendered as a colored dot with a label, like the SPIKE palette. */
class SpikeCategory extends B.ToolboxCategory {
  createIconDom_() {
    const dot = document.createElement('span');
    dot.className = 'spikeCatDot';
    return dot;
  }
  addColourBorder_(colour) {
    this.rowDiv_.style.borderLeft = 'none';
    const dot = this.rowDiv_.querySelector('.spikeCatDot');
    if (dot) dot.style.backgroundColor = colour;
  }
  setSelected(isSelected) {
    this.rowDiv_.classList.toggle('spikeSelected', !!isSelected);
    B.utils.aria.setState(this.htmlDiv_, B.utils.aria.State.SELECTED, !!isSelected);
  }
}
B.registry.register(B.registry.Type.TOOLBOX_ITEM, B.ToolboxCategory.registrationName, SpikeCategory, true);

function variableState(v) {
  return { id: v.getId(), name: typeof v.getName === 'function' ? v.getName() : v.name, type: '' };
}

function registerVariablesCategory(ws) {
  ws.registerToolboxCategoryCallback('SPIKE_VARIABLES', (workspace) => {
    const items = [{ kind: 'button', text: 'Make a Variable', callbackkey: 'SPIKE_CREATE_VARIABLE' }];
    const vars = workspace.getVariablesOfType('').map(variableState).sort((a, b) => a.name.localeCompare(b.name));
    for (const v of vars) items.push({ kind: 'block', type: 'data_variable', fields: { VARIABLE: v } });
    if (vars.length) {
      const v = vars[0];
      items.push({ kind: 'block', type: 'data_setvariableto', fields: { VARIABLE: v }, inputs: { VALUE: { shadow: { type: 'text', fields: { TEXT: '0' } } } } });
      items.push({ kind: 'block', type: 'data_changevariableby', fields: { VARIABLE: v }, inputs: { VALUE: { shadow: { type: 'math_number', fields: { NUM: 1 } } } } });
    }
    return items;
  });
  ws.registerButtonCallback('SPIKE_CREATE_VARIABLE', (button) => {
    B.Variables.createVariableButtonHandler(button.getTargetWorkspace(), undefined, '');
  });
}

// ---------- dialogs (Blockly prompt/confirm/alert replaced with an in-page modal) ----------

export function installDialogs() {
  const modal = (opts) => new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'spike-modal-back';
    back.innerHTML = `<div class="spike-modal" role="dialog" aria-modal="true">
      <p class="msg"></p>
      ${opts.input ? '<input class="in" type="text" autocomplete="off" maxlength="60">' : ''}
      ${opts.hint ? '<p class="hint"></p>' : ''}
      ${opts.check ? '<label class="check"><input type="checkbox"> <span></span></label>' : ''}
      <div class="btns">${opts.buttons ? opts.buttons.map((b, i) => `<button type="button" class="${b.primary ? 'ok' : 'cancel'}" data-i="${i}"></button>`).join('')
        : `${opts.cancel ? '<button type="button" class="cancel">Cancel</button>' : ''}<button type="button" class="ok">OK</button>`}</div>
    </div>`;
    if (opts.okLabel) back.querySelector('.ok').textContent = opts.okLabel;
    back.querySelector('.msg').textContent = opts.message;
    if (opts.hint) back.querySelector('.hint').textContent = opts.hint;
    if (opts.check) back.querySelector('.check span').textContent = opts.check;
    const input = back.querySelector('.in');
    if (input) input.value = opts.defaultValue ?? '';
    const done = (v) => { back.remove(); resolve(v); };
    if (opts.buttons) {
      // several choices: resolves the chosen one's value, with whether the box was ticked if there is one
      const box = back.querySelector('.check input');
      const pick = (v) => done(opts.check ? { value: v, all: box.checked } : v);
      back.querySelectorAll('.btns button').forEach((el) => {
        const b = opts.buttons[+el.dataset.i];
        el.textContent = b.label;
        el.addEventListener('click', () => pick(b.value));
      });
      back.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') pick(opts.escape);
        else if (e.key === 'Enter' && e.target.tagName !== 'BUTTON' && e.target.type !== 'checkbox') pick(opts.buttons.find((b) => b.primary)?.value);
      });
      document.body.appendChild(back);
      back.querySelector('.btns .ok')?.focus();
      return;
    }
    back.querySelector('.ok').addEventListener('click', () => done(input ? input.value : true));
    back.querySelector('.cancel')?.addEventListener('click', () => done(input ? null : false));
    back.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.target.closest('.cancel')) done(input ? input.value : true);   // on Cancel, Enter presses Cancel
      if (e.key === 'Escape') done(input ? null : false);
    });
    document.body.appendChild(back);
    (input || back.querySelector(opts.careful ? '.cancel' : '.ok')).focus();
    if (input) input.select();
  });
  B.dialog.setPrompt((message, defaultValue, callback) => modal({ message, defaultValue, input: true, cancel: true }).then(callback));
  B.dialog.setConfirm((message, callback) => modal({ message, cancel: true }).then(callback));
  B.dialog.setAlert((message, callback) => modal({ message }).then(() => callback && callback()));
  return modal;
}

// ---------- workspace ----------

export function createWorkspace(div, options = {}) {
  defineBlocks();
  const theme = defineTheme();
  // One continuous palette like the SPIKE app: every category's blocks in a single scrolling flyout with a
  // header per category; clicking a category scrolls to its header, and scrolling highlights the category.
  const CT = window.ContinuousToolbox ? window : null;
  class SpikePalette extends (CT ? CT.ContinuousToolbox : B.Toolbox) {
    init() {
      registerVariablesCategory(this.workspace_);
      registerMyBlocksCategory(this.workspace_, (w) => makeBlockDialog(w));
      super.init();
    }
    /** Clicking the selected category folds the palette away; clicking any category opens it again. */
    setSelectedItem(item) {
      const flyout = this.getFlyout();
      if (item && item === this.selectedItem_ && flyout.isVisible()) {
        flyout.setVisible(false);
        super.setSelectedItem(null);
        this.workspace_.resize();
        return;
      }
      if (item && !flyout.isVisible()) {
        flyout.setVisible(true);
        this.workspace_.resize();
        flyout.position();
        flyout.getWorkspace().resizeContents();
        flyout.recordScrollPositions && flyout.recordScrollPositions();
        setTimeout(() => super.setSelectedItem(item), 0);   // scroll once the flyout has its size back
        return;
      }
      super.setSelectedItem(item);
    }
  }
  // A folded-away palette gives its width back to the workspace.
  const SpikeMetrics = CT ? class extends CT.ContinuousMetrics {
    getFlyoutMetrics(own) {
      const flyout = this.workspace_.getFlyout(own);
      if (flyout && !flyout.isVisible()) return { width: 0, height: 0, position: this.workspace_.toolboxPosition };
      return super.getFlyoutMetrics(own);
    }
  } : null;
  // Slots light up (and a block snaps in) from further away than Blockly's default 28, closer to how Scratch and the
  // SPIKE App feel: kids aim with the pointer, not the block's left end. Once lit, a slot stays lit a little further out.
  B.config.snapRadius = 48;
  B.config.connectingSnapRadius = 68;
  const ws = B.inject(div, {
    toolbox: buildToolbox(),
    renderer: 'zelos',
    theme,
    media: options.media ?? 'media/',
    zoom: { controls: false, wheel: true, pinch: true, startScale: 0.7, maxScale: 1.4, minScale: 0.35, scaleSpeed: 1.15 },
    grid: { spacing: 28, length: 2, colour: '#DCE1EA', snap: false },
    trashcan: false,
    sounds: false,
    move: { scrollbars: { horizontal: true, vertical: true }, drag: true, wheel: false },
    plugins: CT ? { toolbox: SpikePalette, flyoutsVerticalToolbox: CT.ContinuousFlyout, metricsManager: SpikeMetrics } : { toolbox: SpikePalette },
  });
  // A GitHub link at the foot of the category column.
  const toolboxDiv = div.querySelector('.blocklyToolboxDiv');
  if (toolboxDiv) {
    const a = document.createElement('a');
    a.className = 'toolbox-gh'; a.href = 'https://github.com/mrubens/fll-practice'; a.target = '_blank'; a.rel = 'noopener';
    a.title = 'Source code on GitHub'; a.setAttribute('aria-label', 'GitHub');
    a.innerHTML = '<svg viewBox="0 0 16 16" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>';
    toolboxDiv.appendChild(a);
  }

  return ws;
}

export { FieldSteering, FieldMatrix };

// Number Mahjong rules engine — pure, deterministic, serializable.
// No rendering, no DOM, no Date.now(): every command carries its own
// authoritative elapsed time so replays reproduce exactly.

import { makeStream, hashString } from './rng.js';

export const RULES_VERSION = 1;
export const WILD_NUMBER = 0;

export const TERMINAL = {
  CLEARED: 'cleared',       // every tile removed — victory
  NO_MOVES: 'no-moves',     // no legal pair and no reshuffles left
  OUT_OF_MOVES: 'out-of-moves',
  TIME_UP: 'time-up',
  ABANDONED: 'abandoned',
};

export const REJECT = {
  NOT_ACTIVE: 'round is not active',
  UNKNOWN_TILE: 'unknown tile',
  NOT_EXPOSED: 'tile is covered or blocked',
  SAME_TILE: 'cannot pair a tile with itself',
  RULE_MISMATCH: 'values do not satisfy the round rule',
  LINE_BLOCKED: 'Connect the tiles along a clear line or across a row break.',
  NO_SELECTION: 'no tile selected',
  NO_HINTS: 'no hints remaining',
  NO_RESHUFFLES: 'no reshuffles remaining',
  NO_LIFTS: 'no lifts remaining',
  NOT_BURIED: 'choose a buried tile in a free stack',
  NO_EXTRA_ROWS: 'no row copies remaining',
  CAN_STILL_PAIR: 'there is still a legal pair',
  NO_UNDO: 'nothing to undo',
  UNDO_DISABLED: 'undo is not permitted in this mode',
  HINT_DISABLED: 'hints are not permitted in this mode',
  RESHUFFLE_DISABLED: 'reshuffle is not permitted in this mode',
  NO_LEGAL_PAIR: 'no legal pair exists to reshuffle into', // internal guard
  BAD_COMMAND: 'malformed command',
};

// ---------------------------------------------------------------------------
// construction
// ---------------------------------------------------------------------------

// boardSpec: { cells: [{x,y}], heights: [h,...], values: [v per cell per level] }
// values[stackIndex] is an array bottom→top.
export function createGame(content, boardSpec) {
  const stacks = [];
  const tiles = {};
  let id = 0;
  for (let s = 0; s < boardSpec.cells.length; s++) {
    const col = [];
    for (let level = 0; level < boardSpec.heights[s]; level++) {
      const tile = { id: id++, value: boardSpec.values[s][level], stack: s, level };
      tiles[tile.id] = tile;
      col.push(tile.id);
    }
    stacks.push(col);
  }
  const rng = makeStream((typeof content.seed === 'string' ? hashString(content.seed) : content.seed >>> 0) ^ 0x51ed);
  // For dynamic targets, prefer the sequence the board was generated with so
  // the shown target always matches the values on the remaining tiles.
  const targetSequence = content.__fixedTargetSequence
    ? content.__fixedTargetSequence.slice()
    : buildTargetSequence(content, rng);
  const state = {
    version: RULES_VERSION,
    contentId: content.id,
    contentVersion: content.contentVersion || 1,
    seed: content.seed,
    ruleset: { ...content.ruleset },
    layout: { cells: boardSpec.cells.map(c => ({ x: c.x, y: c.y })) },
    stacks,
    tiles,
    selected: null,
    hintedPair: null,
    tick: 0,
    elapsedMs: 0,
    lastPairAtMs: 0,
    movesUsed: 0,
    hintsUsed: 0,
    invalidCount: 0,
    undoCount: 0,
    reshufflesUsed: 0,
    chain: 0,
    bestChain: 0,
    scoreParts: { pairs: 0, speed: 0, chain: 0, clear: 0, time: 0 },
    totalPairs: id / 2,
    pairsCleared: 0,
    tools: {
      hints: content.tools?.hints ?? 0,
      reshuffles: content.tools?.reshuffles ?? 0,
      undo: content.tools?.undo ?? false,
      ...(content.tools?.lifts ? { lifts: content.tools.lifts } : {}),
      ...(content.tools?.copyRows ? { copyRows: content.tools.copyRows } : {}),
    },
    limits: { moves: content.limits?.moves ?? null, timeMs: content.limits?.timeMs ?? null },
    targetSequence,         // null unless dynamic targets
    targetIndex: 0,
    status: 'active',
    reason: null,
    rngState: rng.state,    // rules stream state (reshuffles / dynamic targets)
    history: [],
  };
  return state;
}

function buildTargetSequence(content, rng) {
  if (!content.ruleset.dynamic) return null;
  const pairs = content.__pairCount || 32; // filled by content generator
  const seq = [];
  const { valueMin, valueMax, targetMin, targetMax } = content.ruleset;
  for (let i = 0; i < pairs; i++) {
    seq.push(rng.range(targetMin ?? valueMin * 2, targetMax ?? valueMax * 2));
  }
  return seq;
}

// ---------------------------------------------------------------------------
// queries
// ---------------------------------------------------------------------------

export function currentTarget(state) {
  if (state.targetSequence) return state.targetSequence[Math.min(state.targetIndex, state.targetSequence.length - 1)];
  return state.ruleset.target ?? null;
}

export function remainingTiles(state) {
  let n = 0;
  for (const s of state.stacks) n += s.length;
  return n;
}

function cellIndexAt(state, x, y) {
  const cells = state.layout.cells;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i].x === x && cells[i].y === y) return i;
  }
  return -1;
}

export function isExposed(state, tileId) {
  const tile = state.tiles[tileId];
  if (!tile) return false;
  const col = state.stacks[tile.stack];
  if (!col.length || col[col.length - 1] !== tileId) return false; // top of stack only
  if (state.ruleset.sideLock) {
    // classic exposure: blocked only when BOTH horizontal neighbours reach
    // this tile's level; a single open side is enough
    const cell = state.layout.cells[tile.stack];
    let leftCovered = false, rightCovered = false;
    for (const dx of [-1, 1]) {
      const ni = cellIndexAt(state, cell.x + dx, cell.y);
      const covered = ni >= 0 && state.stacks[ni].length > tile.level;
      if (dx < 0) leftCovered = covered; else rightCovered = covered;
    }
    if (leftCovered && rightCovered) return false;
  }
  return true;
}

export function exposedTiles(state) {
  const out = [];
  for (let s = 0; s < state.stacks.length; s++) {
    const col = state.stacks[s];
    if (col.length && isExposed(state, col[col.length - 1])) out.push(col[col.length - 1]);
  }
  return out;
}

export function liftableTiles(state) {
  if (state.status !== 'active' || !(state.tools.lifts > 0)) return [];
  return state.stacks.flatMap(stack => stack.length > 1 && isExposed(state, stack.at(-1))
    ? stack.slice(0, -1) : []);
}

export function pairSatisfies(state, valueA, valueB) {
  const r = state.ruleset;
  if (r.wildNumbers && (valueA === WILD_NUMBER || valueB === WILD_NUMBER)) return valueA !== valueB;
  switch (r.rule) {
    case 'sum': return valueA + valueB === currentTarget(state);
    case 'match': return valueA === valueB;
    case 'diff': return Math.abs(valueA - valueB) === r.diff;
    default: return false;
  }
}

function readingOrder(a, b) {
  return a.y - b.y || a.x - b.x;
}

function hasClearLine(state, stackA, stackB) {
  const start = state.layout.cells[stackA], end = state.layout.cells[stackB];
  const dx = end.x - start.x, dy = end.y - start.y;
  const horizontal = dy === 0, vertical = dx === 0;
  const straight = horizontal || vertical || Math.abs(dx) === Math.abs(dy);
  const [first, last] = readingOrder(start, end) < 0 ? [start, end] : [end, start];
  let lineBlocked = false, wrapBlocked = false;
  for (let i = 0; i < state.stacks.length; i++) {
    if (!state.stacks[i].length || i === stackA || i === stackB) continue;
    const cell = state.layout.cells[i];
    const x = cell.x - start.x, y = cell.y - start.y;
    if (straight && x * dy === y * dx && x * (x - dx) + y * (y - dy) < 0) lineBlocked = true;
    if (readingOrder(first, cell) < 0 && readingOrder(cell, last) < 0) wrapBlocked = true;
  }
  return (straight && !lineBlocked) || (!horizontal && !wrapBlocked);
}

// The single legal-action API used by play, hints, and tutorials alike.
export function legalPairs(state) {
  if (state.status !== 'active') return [];
  const exposed = exposedTiles(state);
  const out = [];
  for (let i = 0; i < exposed.length; i++) {
    for (let j = i + 1; j < exposed.length; j++) {
      const a = state.tiles[exposed[i]], b = state.tiles[exposed[j]];
      if (pairSatisfies(state, a.value, b.value)
          && (!state.ruleset.linePairs || hasClearLine(state, a.stack, b.stack))) out.push([a.id, b.id]);
    }
  }
  return out;
}

export function isTerminal(state) { return state.status === 'won' || state.status === 'lost'; }
export function terminalReason(state) { return state.reason; }

export function score(state) {
  const p = state.scoreParts;
  const total = p.pairs + p.speed + p.chain + p.clear + p.time + (p.rows ?? 0) + (p.reach ?? 0);
  return { ...p, total };
}

// ---------------------------------------------------------------------------
// command validation + application
// ---------------------------------------------------------------------------

// JSON cannot represent Infinity (unlimited tool counts); tag it on the way
// out and restore it on the way back so clones, undo snapshots, and saved
// sessions keep unlimited tools unlimited.
function jsonReplacer(key, value) { return value === Infinity ? { __infinity: 1 } : value; }
function jsonReviver(key, value) {
  return value && typeof value === 'object' && value.__infinity === 1 ? Infinity : value;
}

function cloneState(state) {
  const copy = JSON.parse(JSON.stringify({ ...state, history: [] }, jsonReplacer), jsonReviver);
  copy.history = state.history;
  return copy;
}

function snapshotForUndo(state) {
  return JSON.stringify({ ...state, history: [] }, jsonReplacer);
}

export function validateCommand(state, cmd) {
  if (!cmd || typeof cmd.type !== 'string') return { ok: false, reason: REJECT.BAD_COMMAND };
  const tools = state.tools;
  switch (cmd.type) {
    case 'select': {
      if (state.status !== 'active') return { ok: false, reason: REJECT.NOT_ACTIVE };
      const tile = state.tiles[cmd.tileId];
      if (!tile) return { ok: false, reason: REJECT.UNKNOWN_TILE };
      if (!isExposed(state, tile.id)) return { ok: false, reason: REJECT.NOT_EXPOSED };
      return { ok: true };
    }
    case 'pair': {
      if (state.status !== 'active') return { ok: false, reason: REJECT.NOT_ACTIVE };
      const a = state.tiles[cmd.tileA], b = state.tiles[cmd.tileB];
      if (!a || !b) return { ok: false, reason: REJECT.UNKNOWN_TILE };
      if (a.id === b.id) return { ok: false, reason: REJECT.SAME_TILE };
      if (!isExposed(state, a.id) || !isExposed(state, b.id)) return { ok: false, reason: REJECT.NOT_EXPOSED };
      if (!pairSatisfies(state, a.value, b.value)) return { ok: false, reason: REJECT.RULE_MISMATCH };
      if (state.ruleset.linePairs && !hasClearLine(state, a.stack, b.stack)) return { ok: false, reason: REJECT.LINE_BLOCKED };
      return { ok: true };
    }
    case 'hint': {
      if (state.status !== 'active') return { ok: false, reason: REJECT.NOT_ACTIVE };
      if (!(tools.hints > 0)) return { ok: false, reason: REJECT.NO_HINTS }; // Infinity passes
      if (!legalPairs(state).length) return { ok: false, reason: REJECT.NO_LEGAL_PAIR };
      return { ok: true };
    }
    case 'reshuffle': {
      if (state.status !== 'active') return { ok: false, reason: REJECT.NOT_ACTIVE };
      if (tools.reshuffles <= 0) return { ok: false, reason: REJECT.NO_RESHUFFLES };
      return { ok: true };
    }
    case 'lift': {
      if (state.status !== 'active') return { ok: false, reason: REJECT.NOT_ACTIVE };
      if (!(tools.lifts > 0)) return { ok: false, reason: REJECT.NO_LIFTS };
      if (!liftableTiles(state).includes(cmd.tileId)) return { ok: false, reason: REJECT.NOT_BURIED };
      return { ok: true };
    }
    case 'copy-rows': {
      if (state.status !== 'active') return { ok: false, reason: REJECT.NOT_ACTIVE };
      if (!(tools.copyRows > 0) || remainingTiles(state) < 2) return { ok: false, reason: REJECT.NO_EXTRA_ROWS };
      if (legalPairs(state).length) return { ok: false, reason: REJECT.CAN_STILL_PAIR };
      return { ok: true };
    }
    case 'undo': {
      if (!tools.undo) return { ok: false, reason: REJECT.UNDO_DISABLED };
      if (!state.history.length) return { ok: false, reason: REJECT.NO_UNDO };
      return { ok: true };
    }
    case 'quit':
    case 'timeout':
      return { ok: true };
    default:
      return { ok: false, reason: REJECT.BAD_COMMAND };
  }
}

// Apply a validated command. Invalid commands are rejected (state unchanged,
// returned with `rejected` reason) — no exceptions, no partial mutation.
export function applyCommand(state, cmd) {
  const v = validateCommand(state, cmd);
  if (!v.ok) {
    if (cmd && cmd.type === 'pair' && (v.reason === REJECT.RULE_MISMATCH || v.reason === REJECT.LINE_BLOCKED)) {
      // Wrong-rule attempts are feedback, not errors: counted as a statistic
      // used only for tie-breaks. Score is never reduced.
      const next = cloneState(state);
      next.history = [...state.history];
      next.invalidCount++;
      next.chain = 0;
      next.selected = cmd.tileB;
      next.hintedPair = null;
      next.tick++;
      next.elapsedMs = Math.max(next.elapsedMs, cmd.atMs ?? next.elapsedMs);
      next.lastInvalid = { tileA: cmd.tileA, tileB: cmd.tileB, reason: v.reason };
      return { state: next, events: [{ type: 'invalid', reason: v.reason, tileA: cmd.tileA, tileB: cmd.tileB }] };
    }
    if (cmd && cmd.type === 'select' && v.reason === REJECT.NOT_EXPOSED) {
      const next = cloneState(state);
      next.history = [...state.history];
      next.invalidCount++;
      next.tick++;
      next.elapsedMs = Math.max(next.elapsedMs, cmd.atMs ?? next.elapsedMs);
      next.lastInvalid = { tileA: cmd.tileId, reason: v.reason };
      return { state: next, events: [{ type: 'invalid', reason: v.reason, tileA: cmd.tileId }] };
    }
    return { state, events: [{ type: 'rejected', reason: v.reason }] };
  }

  // Check timer before mutating: a command arriving after the limit ends the round.
  if (state.limits.timeMs != null && (cmd.atMs ?? 0) > state.limits.timeMs && cmd.type !== 'quit') {
    const next = cloneState(state);
    next.history = [...state.history];
    next.status = 'lost';
    next.reason = TERMINAL.TIME_UP;
    next.tick++;
    next.elapsedMs = cmd.atMs ?? next.elapsedMs;
    finalizeClearBonus(next);
    return { state: next, events: [{ type: 'terminal', reason: next.reason }] };
  }

  const prev = snapshotForUndo(state);
  const next = cloneState(state);
  next.history = [...state.history, prev];
  next.tick++;
  next.elapsedMs = Math.max(next.elapsedMs, cmd.atMs ?? next.elapsedMs);
  next.lastInvalid = null;
  const events = [];

  switch (cmd.type) {
    case 'select': {
      if (!next.hintedPair?.includes(cmd.tileId)) next.hintedPair = null;
      if (next.selected === cmd.tileId) {
        next.selected = null;
        events.push({ type: 'deselect', tile: cmd.tileId });
      } else {
        next.selected = cmd.tileId;
        events.push({ type: 'select', tile: cmd.tileId });
      }
      break;
    }
    case 'pair': {
      const a = next.tiles[cmd.tileA], b = next.tiles[cmd.tileB];
      removeTile(next, a.id);
      removeTile(next, b.id);
      const boardBonus = next.ruleset.fallingRows ? scoreFallingPair(next, a.stack, b.stack) : 0;
      next.movesUsed++;
      next.pairsCleared++;
      next.chain++;
      next.bestChain = Math.max(next.bestChain, next.chain);
      // scoring: base + speed + chain (all integers)
      const base = 100;
      const dt = next.pairsCleared === 1 ? 0 : next.elapsedMs - next.lastPairAtMs;
      const speed = next.ruleset.speedBonus !== false && dt > 0 && dt <= 4000 ? Math.round(50 * (1 - dt / 4000)) : 0;
      const chainBonus = Math.min(25 * (next.chain - 1), 150);
      next.scoreParts.pairs += base;
      next.scoreParts.speed += speed;
      next.scoreParts.chain += chainBonus;
      next.lastPairAtMs = next.elapsedMs;
      next.selected = null;
      next.hintedPair = null;
      events.push({ type: 'pair', tileA: a.id, tileB: b.id, values: [a.value, b.value], chain: next.chain, gained: base + speed + chainBonus + boardBonus });
      if (next.targetSequence) next.targetIndex++;
      checkTerminal(next, events);
      break;
    }
    case 'hint': {
      const pairs = legalPairs(next);
      const pair = pairs[0];
      next.hintedPair = pair;
      if (Number.isFinite(next.tools.hints)) next.tools.hints--;
      next.hintsUsed++;
      next.chain = 0;
      next.selected = null;
      events.push({ type: 'hint', tileA: pair[0], tileB: pair[1] });
      break;
    }
    case 'reshuffle': {
      next.tools.reshuffles--;
      next.reshufflesUsed++;
      next.chain = 0;
      next.selected = null;
      next.hintedPair = null;
      const rng = makeStream(next.rngState);
      reshuffleRemaining(next, rng);
      next.rngState = rng.state;
      events.push({ type: 'reshuffle' });
      // A reshuffle must always restore at least one legal pair.
      checkTerminal(next, events);
      break;
    }
    case 'lift': {
      const tile = next.tiles[cmd.tileId];
      const stack = next.stacks[tile.stack];
      stack.splice(stack.indexOf(tile.id), 1);
      stack.push(tile.id);
      stack.forEach((id, level) => { next.tiles[id].level = level; });
      next.tools.lifts--;
      next.selected = null;
      next.hintedPair = null;
      next.chain = 0;
      events.push({ type: 'lift', tile: tile.id });
      checkTerminal(next, events);
      break;
    }
    case 'copy-rows': {
      const count = appendRemaining(next);
      next.tools.copyRows--;
      next.selected = null;
      next.hintedPair = null;
      next.chain = 0;
      events.push({ type: 'copy-rows', count });
      checkTerminal(next, events);
      break;
    }
    case 'undo': {
      const restored = JSON.parse(state.history[state.history.length - 1], jsonReviver);
      restored.history = state.history.slice(0, -1);
      restored.undoCount = state.undoCount + 1;
      restored.chain = 0;
      restored.tick = state.tick; // tick is monotonic: undo does not rewind it
      restored.elapsedMs = state.elapsedMs; // authoritative clock never rewinds
      events.push({ type: 'undo' });
      return { state: restored, events };
    }
    case 'timeout': {
      next.status = 'lost';
      next.reason = TERMINAL.TIME_UP;
      finalizeClearBonus(next);
      events.push({ type: 'terminal', reason: next.reason });
      break;
    }
    case 'quit': {
      next.status = 'lost';
      next.reason = TERMINAL.ABANDONED;
      finalizeClearBonus(next);
      events.push({ type: 'terminal', reason: next.reason });
      break;
    }
  }
  return { state: next, events };
}

function removeTile(state, tileId) {
  const col = state.stacks[state.tiles[tileId].stack];
  const i = col.indexOf(tileId);
  if (i >= 0) col.splice(i, 1);
}

// Falling Lines is flat. Copy surviving values in reading order, laying out
// new full-width rows. If that order still has no legal pair, place one verified
// complementary pair next to each other in the first of the new rows.
function appendRemaining(state) {
  const cells = state.layout.cells;
  const values = cells.map((cell, index) => ({ cell, index }))
    .sort((a, b) => readingOrder(a.cell, b.cell))
    .flatMap(({ index }) => state.stacks[index].map(id => state.tiles[id].value));
  const minX = Math.min(...cells.map(cell => cell.x));
  const width = Math.max(...cells.map(cell => cell.x)) - minX + 1;
  const startY = Math.max(...cells.map(cell => cell.y)) + 1;
  const firstAdded = Object.keys(state.tiles).length;
  const rows = Math.ceil(values.length / width);
  for (let i = 0; i < rows * width; i++) {
    const stack = cells.length;
    cells.push({ x: minX + i % width, y: startY + Math.floor(i / width) });
    const id = firstAdded + i;
    if (i < values.length) {
      state.tiles[id] = { id, value: values[i], stack, level: 0 };
      state.stacks.push([id]);
    } else state.stacks.push([]);
  }
  if (!legalPairs(state).length) {
    const start = values.findIndex((value, i) => values.slice(i + 1).some(other => pairSatisfies(state, value, other)));
    if (start >= 0) {
      const end = values.findIndex((value, i) => i > start && pairSatisfies(state, values[start], value));
      const first = state.tiles[firstAdded], second = state.tiles[firstAdded + 1];
      const a = state.tiles[firstAdded + start], b = state.tiles[firstAdded + end];
      [first.value, a.value] = [a.value, first.value];
      [second.value, b.value] = [b.value, second.value];
    }
  }
  state.totalPairs += values.length / 2;
  return values.length;
}

function scoreFallingPair(state, stackA, stackB) {
  const first = state.layout.cells[stackA], second = state.layout.cells[stackB];
  const rows = collapseRows(state, first.y, second.y);
  if (rows) {
    state.stacks.forEach((stack, index) => {
      for (const id of stack) state.tiles[id].stack = index;
    });
  }
  const reach = 2 * Math.max(0, Math.abs(first.x - second.x) + Math.abs(first.y - second.y) - 1);
  const rowBonus = rows * 10;
  state.scoreParts.rows = (state.scoreParts.rows ?? 0) + rowBonus;
  state.scoreParts.reach = (state.scoreParts.reach ?? 0) + reach;
  return rowBonus + reach;
}

// Falling boards use a full rectangular grid. Only the rows the pair touched
// can have just emptied. Rows retain their horizontal gaps when they drop.
function collapseRows(state, yA, yB) {
  const cells = state.layout.cells;
  const cleared = [...new Set([yA, yB])].filter(y =>
    !state.stacks.some((stack, i) => cells[i].y === y && stack.length));
  if (!cleared.length) return 0;
  const settled = cells.map(() => []);
  state.stacks.forEach((stack, index) => {
    if (!stack.length) return;
    const { x, y } = cells[index];
    const drop = cleared.filter(clearedY => y < clearedY).length;
    settled[cellIndexAt(state, x, y + drop)] = stack;
  });
  state.stacks = settled;
  return cleared.length;
}

function checkTerminal(state, events) {
  if (remainingTiles(state) === 0) {
    state.status = 'won';
    state.reason = TERMINAL.CLEARED;
    finalizeClearBonus(state);
    events.push({ type: 'terminal', reason: state.reason });
    return;
  }
  if (state.limits.moves != null && state.movesUsed >= state.limits.moves) {
    state.status = 'lost';
    state.reason = TERMINAL.OUT_OF_MOVES;
    finalizeClearBonus(state);
    events.push({ type: 'terminal', reason: state.reason });
    return;
  }
  if (!legalPairs(state).length && state.tools.reshuffles <= 0 && !(state.tools.copyRows > 0) && !liftableTiles(state).length) {
    state.status = 'lost';
    state.reason = TERMINAL.NO_MOVES;
    finalizeClearBonus(state);
    events.push({ type: 'terminal', reason: state.reason });
  }
}

function finalizeClearBonus(state) {
  if (state.status === 'won') {
    state.scoreParts.clear = 500;
    if (state.limits.timeMs != null) {
      const remaining = Math.max(0, state.limits.timeMs - state.elapsedMs);
      state.scoreParts.time = Math.round(300 * remaining / state.limits.timeMs);
    }
  }
}

// Redistribute the values of all remaining tiles so the round is solvable
// again. Deterministic: driven entirely by the rules rng stream.
function reshuffleRemaining(state, rng) {
  // Collect remaining values, then re-lay them using the same guaranteed-
  // solvable assignment used at generation time (simulated removals).
  const remaining = [];
  for (const col of state.stacks) for (const id of col) remaining.push(id);
  if (remaining.length < 2) return;
  const order = planRemovalOrder(state, rng);
  if (!order) return; // extremely defensive: leave board untouched
  const target = currentTarget(state);
  const r = state.ruleset;
  for (const [idA, idB] of order) {
    const [va, vb] = makePairValues(r, target, rng);
    if (!r.wildNumbers || state.tiles[idA].value !== WILD_NUMBER) state.tiles[idA].value = va;
    if (!r.wildNumbers || state.tiles[idB].value !== WILD_NUMBER) state.tiles[idB].value = vb;
  }
}

// Simulate removals over the *current* stacks, choosing exposed positions,
// returning the removal order as pairs of tile ids. null if it dead-ends.
export function planRemovalOrder(state, rng) {
  const sim = {
    stacks: state.stacks.map(c => c.slice()),
    layout: state.layout,
    ruleset: state.ruleset,
    tiles: state.tiles,
  };
  const order = [];
  for (let guard = 0; guard < 4096; guard++) {
    const exposed = [];
    for (let s = 0; s < sim.stacks.length; s++) {
      const col = sim.stacks[s];
      if (!col.length) continue;
      const topId = col[col.length - 1];
      if (exposedInSim(sim, s, topId)) exposed.push(s);
    }
    if (exposed.length === 0) return order.length ? null : [];
    if (exposed.length === 1) {
      // dead end: one exposed stack but tiles remain elsewhere
      return null;
    }
    let sA, sB;
    if (state.ruleset.linePairs) {
      // In flat Line Pairs, consecutive occupied cells in reading order
      // always connect. Any even remainder therefore has a removal order.
      const connected = [];
      for (let i = 0; i < exposed.length; i++) {
        for (let j = i + 1; j < exposed.length; j++) {
          const a = exposed[i], b = exposed[j];
          if (hasClearLine(sim, a, b)) connected.push([a, b]);
        }
      }
      if (!connected.length) return null;
      [sA, sB] = connected[rng.int(connected.length)];
    } else {
      const iA = rng.int(exposed.length);
      let iB = rng.int(exposed.length - 1);
      if (iB >= iA) iB++;
      sA = exposed[iA];
      sB = exposed[iB];
    }
    order.push([sim.stacks[sA][sim.stacks[sA].length - 1], sim.stacks[sB][sim.stacks[sB].length - 1]]);
    sim.stacks[sA].pop();
    sim.stacks[sB].pop();
    if (sim.ruleset.fallingRows) {
      collapseRows(sim, sim.layout.cells[sA].y, sim.layout.cells[sB].y);
    }
    if (sim.stacks.every(c => c.length === 0)) return order;
  }
  return null;
}

function exposedInSim(sim, stackIndex, topId) {
  const tile = sim.tiles[topId];
  if (!sim.ruleset.sideLock) return true;
  const cell = sim.layout.cells[stackIndex];
  let leftCovered = false, rightCovered = false;
  for (const dx of [-1, 1]) {
    for (let ni = 0; ni < sim.layout.cells.length; ni++) {
      const c = sim.layout.cells[ni];
      if (c.x === cell.x + dx && c.y === cell.y && sim.stacks[ni].length > tile.level) {
        if (dx < 0) leftCovered = true; else rightCovered = true;
      }
    }
  }
  return !(leftCovered && rightCovered);
}

export function makePairValues(ruleset, target, rng) {
  const lo = ruleset.valueMin, hi = ruleset.valueMax;
  switch (ruleset.rule) {
    case 'sum': {
      const aLo = Math.max(lo, target - hi), aHi = Math.min(hi, target - lo);
      const a = rng.range(aLo, aHi);
      return [a, target - a];
    }
    case 'match': {
      const v = rng.range(lo, hi);
      return [v, v];
    }
    case 'diff': {
      const aLo = lo, aHi = hi - ruleset.diff;
      const a = rng.range(aLo, aHi);
      const b = a + ruleset.diff;
      return rng.int(2) ? [a, b] : [b, a];
    }
    default:
      return [rng.range(lo, hi), rng.range(lo, hi)];
  }
}

// ---------------------------------------------------------------------------
// serialization (versioned) + stable hashing for replay checkpoints
// ---------------------------------------------------------------------------

export function serialize(state) {
  return JSON.stringify({ ...state, history: state.history }, jsonReplacer);
}

export function migrate(data) {
  if (!data || typeof data !== 'object') throw new Error('corrupt state');
  if (data.version == null) data.version = 1;
  if (data.version > RULES_VERSION) throw new Error(`unsupported state version ${data.version}`);
  // v1 is current; future migrations chain here.
  return data;
}

export function deserialize(json) {
  const data = typeof json === 'string' ? JSON.parse(json, jsonReviver) : json;
  return migrate(data);
}

export function stateHash(state) {
  const view = {
    stacks: state.stacks,
    values: Object.keys(state.tiles).map(k => state.tiles[k].value),
    sel: state.selected,
    tick: state.tick,
    moves: state.movesUsed,
    score: state.scoreParts,
    chain: state.chain,
    status: state.status,
    reason: state.reason,
    hints: state.hintsUsed,
    inv: state.invalidCount,
    undos: state.undoCount,
    resh: state.reshufflesUsed,
    ti: state.targetIndex,
    rng: state.rngState,
    ...(state.tools.lifts == null ? {} : { lifts: state.tools.lifts }),
    ...(state.tools.copyRows == null ? {} : { copyRows: state.tools.copyRows, cells: state.layout.cells }),
  };
  return hashString(JSON.stringify(view)).toString(16).padStart(8, '0');
}

// Tie-break ordering: completion, fewer invalid actions, lower elapsed, session id.
export function compareResults(a, b) {
  if (a.completed !== b.completed) return a.completed ? -1 : 1;
  if (a.score !== b.score) return b.score - a.score;
  if (a.invalidCount !== b.invalidCount) return a.invalidCount - b.invalidCount;
  if (a.elapsedMs !== b.elapsedMs) return a.elapsedMs - b.elapsedMs;
  return String(a.sessionId).localeCompare(String(b.sessionId));
}

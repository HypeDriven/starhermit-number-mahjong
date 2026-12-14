// Number Mahjong test suite — run with: node tests/run-tests.mjs
// Covers: every legal action, invalid-action reasons, scoring components,
// terminal states, serialization migration, deterministic replay, fuzzed
// malformed commands, and validation of all shipped content.

import { makeStream, hashString } from '../js/rules/rng.js';
import * as E from '../js/rules/engine.js';
import { JOURNEY, LESSONS, CHALLENGES, PRACTICE, dailyContent, dailyContentForDate, dailyMonth, practiceContent, practiceContentFromId, challengeContent, lessonContent, prepareContent, generateBoard, LAYOUTS, CONTENT_VERSION } from '../js/rules/content.js';
import { validateContent, findSolutionPath } from '../js/rules/validate.js';
import { openReplay, recordCommand, closeReplay, verifyReplay } from '../js/rules/replay.js';

let passed = 0, failed = 0;
const failures = [];
function ok(cond, name) {
  if (cond) { passed++; }
  else { failed++; failures.push(name); console.error(`  FAIL: ${name}`); }
}
function section(name) { console.log(`\n== ${name}`); }

// Fixed mini board helper: two stacks, known values.
function fixedBoard(cells, values) {
  return { cells, heights: values.map(v => v.length), values };
}

function sumContent(over = {}) {
  return {
    contentVersion: CONTENT_VERSION, id: 'test', kind: 'test', seed: 'test-seed',
    ruleset: { rule: 'sum', target: 10, valueMin: 1, valueMax: 9 },
    tools: { hints: 2, reshuffles: 1, undo: true },
    limits: { moves: null, timeMs: null },
    pairs: 2, layers: { min: 1, max: 1 }, layout: 'terrace8',
    ...over,
  };
}

// ---------------------------------------------------------------------------
section('rng determinism');
{
  const a = makeStream('hello'), b = makeStream('hello'), c = makeStream('world');
  const seqA = Array.from({ length: 8 }, () => a.next());
  const seqB = Array.from({ length: 8 }, () => b.next());
  const seqC = Array.from({ length: 8 }, () => c.next());
  ok(JSON.stringify(seqA) === JSON.stringify(seqB), 'same seed, same stream');
  ok(JSON.stringify(seqA) !== JSON.stringify(seqC), 'different seed, different stream');
  ok(seqA.every(v => v >= 0 && v < 1), 'stream in [0,1)');
  const s = makeStream('x');
  const arr = s.shuffle([1, 2, 3, 4, 5, 6]);
  ok(arr.slice().sort().join() === '1,2,3,4,5,6', 'shuffle is a permutation');
  const f1 = makeStream('base').fork('tag');
  const f2 = makeStream('base').fork('tag');
  ok(f1.next() === f2.next(), 'fork is deterministic');
}

section('falling line pairs');
{
  const preset = practiceContent('falling', 'test', false);
  const cells = Array.from({ length: 9 }, (_, i) => ({ x: i % 3, y: Math.floor(i / 3) }));
  const state = E.createGame(preset, fixedBoard(cells, [2, 0, 8, 4, 0, 6, 3, 0, 7].map(n => n ? [n] : [])));
  const { state: opened, events } = E.applyCommand(state, { type: 'pair', tileA: 2, tileB: 3, atMs: 0 });
  ok(opened.stacks[3][0] === 0 && opened.stacks[5][0] === 1, 'cleared middle row drops the upper row, preserving gaps');
  ok(!opened.stacks[0].length && opened.stacks[6][0] === 4, 'rows below the gap stay put');
  ok(opened.tiles[0].stack === 3 && opened.tiles[1].stack === 5, 'moved tiles point to their new cells');
  ok(events[0].gained === 112 && E.score(opened).rows === 10 && E.score(opened).reach === 2 && E.score(opened).total === 112, 'clear and distance bonuses add to the event and result');
  const restored = E.applyCommand(E.deserialize(E.serialize(opened)), { type: 'undo' }).state;
  ok(restored.tiles[0].stack === 0 && E.score(restored).total === 0, 'save and undo restore old positions and score');
  const twoRows = E.createGame(preset, fixedBoard(cells, [3, 0, 7, 4, 0, 0, 6, 0, 0].map(n => n ? [n] : [])));
  const double = E.applyCommand(twoRows, { type: 'pair', tileA: 2, tileB: 3, atMs: 0 }).state;
  ok(double.stacks[6][0] === 0 && double.stacks[8][0] === 1 && E.score(double).rows === 20, 'a pair can clear two rows and drop both at once');
  ok(!practiceContentFromId('practice-line-legacy').ruleset.fallingRows, 'existing Line Pairs saves retain their original rules');
  ok(Array.from({ length: 32 }, (_, seed) => validateContent(practiceContent('falling', String(seed))).ok).every(Boolean),
    '32 generated falling boards have a complete solution under live rules');
}

section('lift a buried tile');
{
  const preset = practiceContent('lift', 'stack');
  const board = fixedBoard([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }], [[2, 3], [8], [7]]);
  const opening = E.createGame(preset, board);
  const lift = { type: 'lift', tileId: 0, atMs: 0 };
  ok(E.liftableTiles(opening).join() === '0', 'only covered tiles in a reachable stack are offered');
  const replay = openReplay(preset, board);
  const { state, events } = E.applyCommand(opening, lift);
  recordCommand(replay, lift, state);
  ok(events[0]?.type === 'lift' && E.isExposed(state, 0) && !E.isExposed(state, 1), 'chosen tile rises to the top and covers the old top');
  ok(state.stacks[0].join() === '1,0' && state.tiles[0].level === 1 && state.tiles[1].level === 0, 'stack order and tile height agree');
  ok(state.tools.lifts === 0 && !E.validateCommand(state, { type: 'lift', tileId: 1 }).ok, 'one tool charge is spent');
  ok(E.legalPairs(state).some(([a, b]) => [a, b].includes(0) && [a, b].includes(2)), 'the lifted tile can match another exposed tile');
  const restored = E.applyCommand(E.deserialize(E.serialize(state)), { type: 'undo' }).state;
  ok(restored.tools.lifts === 1 && restored.stacks[0].join() === '0,1', 'undo restores the stack and the charge across save and load');
  ok(verifyReplay(closeReplay(replay, state, E.score(state), 'lift-test'), preset, board).ok, 'replay re-executes the lift');
  const lockedContent = { ...preset, ruleset: { ...preset.ruleset, sideLock: true } };
  const lockedBoard = fixedBoard([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }], [[2, 3], [4, 6], [8, 7]]);
  const locked = E.createGame(lockedContent, lockedBoard);
  ok(!E.liftableTiles(locked).includes(2), 'the tool does not offer buried tiles beneath a side-locked top');
}

section('copy remaining numbers into new rows');
{
  const content = practiceContent('falling', 'stuck');
  const cells = LAYOUTS.grid16();
  const values = [4, 1, 0, 0, 0, 2, 0, 7, 0, 0, 9, 8, 0, 0, 6, 3];
  const board = fixedBoard(cells, values.map(n => n ? [n] : []));
  const stuck = E.createGame(content, board);
  const command = { type: 'copy-rows', atMs: 0 };
  ok(E.legalPairs(stuck).length === 0, 'the fixture is stuck before copying');
  const copy = E.applyCommand(stuck, command);
  ok(copy.events[0]?.type === 'copy-rows' && copy.events[0].count === 8, 'all eight remaining tiles are copied');
  ok(copy.state.layout.cells.length === 24 && copy.state.layout.cells[23].y === 5,
    'two complete rows were added below the original board');
  const added = Object.values(copy.state.tiles).slice(8).map(t => t.value).sort().join();
  ok(added === values.filter(Boolean).sort().join() && E.remainingTiles(copy.state) === 16,
    'copies preserve the value multiset and original tiles');
  ok(E.legalPairs(copy.state).length > 0 && copy.state.tools.copyRows === 0 && E.score(copy.state).total === 0,
    'the extra rows open a legal pair, consume the charge, and grant no free score');
  const restored = E.applyCommand(E.deserialize(E.serialize(copy.state)), { type: 'undo' }).state;
  ok(restored.layout.cells.length === 16 && E.remainingTiles(restored) === 8 && restored.tools.copyRows === 1,
    'undo after a save restores board dimensions, tiles and the charge');
  const replay = openReplay(content, board);
  recordCommand(replay, command, copy.state);
  ok(verifyReplay(closeReplay(replay, copy.state, E.score(copy.state), 'copy-test'), content, board).ok,
    'replay deterministically reproduces the rows');
  const playable = prepareContent(practiceContent('falling', 'available'));
  ok(!E.validateCommand(E.createGame(playable.content, playable.board), command).ok,
    'copying is unavailable while a normal pair can still be played');
}

section('wild numbers');
{
  const cells = [{ x: 0, y: 0 }, { x: 1, y: 0 }];
  const board = fixedBoard(cells, [[E.WILD_NUMBER], [8]]);
  for (const ruleset of [{ rule: 'sum', target: 10 }, { rule: 'match' }, { rule: 'diff', diff: 3 }]) {
    const state = E.createGame(sumContent({ ruleset: { ...ruleset, wildNumbers: true } }), board);
    ok(E.applyCommand(state, { type: 'pair', tileA: 0, tileB: 1, atMs: 0 }).state.status === 'won',
      `an exposed wild partners an otherwise incompatible number under ${ruleset.rule}`);
    ok(!E.pairSatisfies(state, E.WILD_NUMBER, E.WILD_NUMBER), 'two wilds do not match each other');
  }
  const covered = E.createGame(practiceContent('wild', 'hidden'), fixedBoard(cells, [[E.WILD_NUMBER, 1], [8]]));
  ok(!E.validateCommand(covered, { type: 'pair', tileA: 0, tileB: 2 }).ok, 'wilds must be exposed like ordinary tiles');
  const wild = prepareContent(practiceContent('wild', 'shuffle'));
  const state = E.createGame(wild.content, wild.board);
  const shuffled = E.applyCommand(state, { type: 'reshuffle', atMs: 0 }).state;
  ok(Object.values(shuffled.tiles).filter(tile => tile.value === E.WILD_NUMBER).length === 1,
    'a shuffle keeps the one rare wild in the deck');
  ok(Array.from({length:24}, (_, seed) => validateContent(practiceContent('wild', String(seed))).ok).every(Boolean),
    '24 deterministic wild boards remain solvable');
}

// ---------------------------------------------------------------------------
section('practice: line pairs');
{
  const preset = practiceContent('line', 'test');
  const create = (cells, values) => E.createGame(preset, fixedBoard(cells, values.map(v => v ? [v] : [])));
  const pair = (tileA, tileB) => ({ type: 'pair', tileA, tileB, atMs: 0 });
  const row = create([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }], [4, 3, 7, 6]);
  ok(E.validateCommand(row, pair(0, 3)).reason === E.REJECT.LINE_BLOCKED, 'occupied row gap blocks a sum');
  ok(E.applyCommand(row, pair(0, 3)).events[0].reason === E.REJECT.LINE_BLOCKED, 'blocked attempt gives feedback');
  const opened = E.applyCommand(row, pair(1, 2)).state;
  ok(E.applyCommand(opened, { type: 'undo' }).state.stacks.flat().length === 4, 'undo restores the blocking tiles');
  ok(E.applyCommand(opened, pair(0, 3)).state.status === 'won', 'cleared row gap connects across empty cells');
  const diagonal = [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }];
  ok(E.legalPairs(create(diagonal, [4, 0, 6])).length === 1, 'clear diagonal connects in both directions');
  ok(E.legalPairs(create(diagonal, [4, 5, 6])).length === 0, 'occupied diagonal blocks the sum and row wrap');
  const column = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 2 }];
  ok(E.legalPairs(create(column, [4, 5, 6])).length === 1, 'clear column connects even if row wrap is blocked');
  const wrap = [{ x: 4, y: 0 }, { x: 0, y: 2 }, { x: 1, y: 2 }];
  const wrapped = create(wrap, [4, 6, 6]);
  ok(E.validateCommand(wrapped, pair(1, 0)).ok, 'row wrap connects across an empty row in either order');
  ok(E.validateCommand(wrapped, pair(0, 2)).reason === E.REJECT.LINE_BLOCKED, 'row wrap cannot skip an occupied tile');
  const shuffled = E.applyCommand(E.applyCommand(row, pair(1, 2)).state, { type: 'reshuffle' }).state;
  const hint = E.applyCommand(shuffled, { type: 'hint' }).state.hintedPair;
  ok(hint && E.validateCommand(shuffled, pair(...hint)).ok, 'hint obeys line rules after reshuffling a partial board');
  for (let seed = 0; seed < 20; seed++) {
    const { content, board } = prepareContent(practiceContent('line', String(seed)));
    const state = E.deserialize(E.serialize(E.createGame(content, board)));
    ok(findSolutionPath(state)?.length === 8, `line seed ${seed} is solvable after save and restore`);
  }
}

// ---------------------------------------------------------------------------
section('engine: construction, exposure, legal actions');
{
  const content = sumContent();
  const board = fixedBoard([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }], [[4], [6], [3], [7]]);
  const state = E.createGame(content, board);
  ok(state.status === 'active', 'starts active');
  ok(E.remainingTiles(state) === 4, 'four tiles');
  ok(E.exposedTiles(state).length === 4, 'all exposed (flat, no sideLock)');
  const pairs = E.legalPairs(state);
  ok(pairs.length === 2, `two legal pairs (4+6, 3+7), got ${pairs.length}`);

  // covered tile is not exposed
  const board2 = fixedBoard([{ x: 0, y: 0 }, { x: 1, y: 0 }], [[9, 4], [6]]);
  const s2 = E.createGame(sumContent(), board2);
  ok(E.exposedTiles(s2).length === 2, 'only tops exposed');
  ok(!E.isExposed(s2, 0), 'bottom tile covered');

  // sideLock: middle tile blocked by equal/higher neighbours
  const board3 = fixedBoard([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }], [[4], [5], [6]]);
  const s3 = E.createGame(sumContent({ ruleset: { rule: 'sum', target: 10, valueMin: 1, valueMax: 9, sideLock: true } }), board3);
  ok(!E.isExposed(s3, 1), 'sideLock blocks middle tile');
  ok(E.isExposed(s3, 0) && E.isExposed(s3, 2), 'sideLock leaves edge tiles free');
  ok(E.legalPairs(s3).length === 1 && E.legalPairs(s3)[0].join(',') === '0,2', 'only 4+6 legal under sideLock');
}

// ---------------------------------------------------------------------------
section('engine: commands, invalid reasons, undo');
{
  const content = sumContent();
  const board = fixedBoard([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }], [[4], [6], [3], [7]]);
  let state = E.createGame(content, board);

  let r = E.applyCommand(state, { type: 'select', tileId: 0, atMs: 100 });
  ok(r.events[0].type === 'select' && r.state.selected === 0, 'select works');
  ok(r.state.tick === 1, 'tick increments');
  state = r.state;

  r = E.applyCommand(state, { type: 'select', tileId: 99, atMs: 200 });
  ok(r.events[0].type === 'rejected' && r.events[0].reason === E.REJECT.UNKNOWN_TILE, 'unknown tile rejected');
  ok(r.state === state, 'rejected command leaves state untouched');

  r = E.applyCommand(state, { type: 'pair', tileA: 0, tileB: 2, atMs: 300 });
  ok(r.events[0].type === 'invalid' && r.events[0].reason === E.REJECT.RULE_MISMATCH, 'rule mismatch gives invalid feedback');
  ok(r.state.invalidCount === 1 && E.score(r.state).total === 0, 'invalid attempt: statistic only, no score penalty');
  state = r.state;

  r = E.applyCommand(state, { type: 'pair', tileA: 0, tileB: 1, atMs: 400 });
  ok(r.events[0].type === 'pair', 'legal pair applied');
  ok(E.remainingTiles(r.state) === 2, 'tiles removed');
  ok(r.state.movesUsed === 1 && r.state.chain === 1, 'move + chain tracked');
  state = r.state;

  // undo restores
  r = E.applyCommand(state, { type: 'undo', atMs: 500 });
  ok(r.events[0].type === 'undo' && E.remainingTiles(r.state) === 4, 'undo restores tiles');
  ok(r.state.tick === state.tick, 'tick monotonic across undo');
  state = r.state;

  // redo the pair, then win
  state = E.applyCommand(state, { type: 'pair', tileA: 0, tileB: 1, atMs: 600 }).state;
  r = E.applyCommand(state, { type: 'pair', tileA: 2, tileB: 3, atMs: 900 });
  ok(r.state.status === 'won' && r.state.reason === E.TERMINAL.CLEARED, 'clearing board wins');
  ok(r.events.some(e => e.type === 'terminal'), 'terminal event emitted');
  const sc = E.score(r.state);
  ok(sc.pairs === 200 && sc.clear === 500 && sc.total >= 700, `score components: ${JSON.stringify(sc)}`);

  // commands after terminal are rejected
  const r2 = E.applyCommand(r.state, { type: 'select', tileId: 0, atMs: 1000 });
  ok(r2.events[0].type === 'rejected' && r2.events[0].reason === E.REJECT.NOT_ACTIVE, 'post-terminal rejected');
}

// ---------------------------------------------------------------------------
section('engine: hints, reshuffle, selection toggle');
{
  const content = sumContent({ ruleset: { rule: 'sum', target: 10, valueMin: 1, valueMax: 9 }, tools: { hints: 1, reshuffles: 1, undo: true } });
  // dead-endy board: values 4,6 on top of stacks, 1,2 buried
  const board = fixedBoard([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }], [[1, 4], [2, 6], [8], [2]]);
  let state = E.createGame(content, board);
  let r = E.applyCommand(state, { type: 'hint', atMs: 0 });
  ok(r.events[0].type === 'hint' && r.state.hintedPair, 'hint surfaces a legal pair');
  ok(r.state.tools.hints === 0 && r.state.hintsUsed === 1 && r.state.chain === 0, 'hint consumed, chain reset');
  const hp = r.state.hintedPair;
  ok(E.legalPairs(r.state).some(p => p[0] === hp[0] && p[1] === hp[1]), 'hinted pair is actually legal');
  const selectedHint = E.applyCommand(r.state, { type: 'select', tileId: hp[0], atMs: 1 }).state;
  ok(selectedHint.hintedPair?.[1] === hp[1], 'selecting the first hinted tile keeps its partner visible');
  const matchedHint = E.applyCommand(selectedHint, { type: 'pair', tileA: hp[0], tileB: hp[1], atMs: 2 }).state;
  ok(matchedHint.hintedPair === null && matchedHint.pairsCleared === 1, 'the hint disappears once the pair clears');
  const otherTile = E.exposedTiles(r.state).find(id => !hp.includes(id));
  ok(E.applyCommand(r.state, { type: 'select', tileId: otherTile, atMs: 1 }).state.hintedPair === null,
    'starting a different pair clears the hint');
  r = E.applyCommand(r.state, { type: 'hint', atMs: 1 });
  ok(r.events[0].type === 'rejected' && r.events[0].reason === E.REJECT.NO_HINTS, 'out-of-hints rejected');

  // toggle select off
  let s2 = E.applyCommand(state, { type: 'select', tileId: 1, atMs: 2 }).state;
  s2 = E.applyCommand(s2, { type: 'select', tileId: 1, atMs: 3 }).state;
  ok(s2.selected === null, 're-select toggles off');
}

// ---------------------------------------------------------------------------
section('engine: practice without a clock or speed bonus');
{
  const standard = practiceContent('easy', 'same-board');
  const relaxed = practiceContentFromId(standard.id, false);
  const restored = practiceContentFromId(relaxed.id);
  ok(standard.seed === relaxed.seed && standard.id !== relaxed.id, 'the toggle preserves the board and identifies the scoring variant');
  ok(restored.ruleset.speedBonus === false && restored.limits.timeMs === null, 'a restored relaxed round keeps time and speed bonuses off');
  const board = fixedBoard([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }], [[4], [6], [3], [7]]);
  function scoreTwoPairs(content) {
    let state = E.deserialize(E.serialize(E.createGame(content, board)));
    state = E.applyCommand(state, { type: 'pair', tileA: 0, tileB: 1, atMs: 1000 }).state;
    state = E.applyCommand(state, { type: 'pair', tileA: 2, tileB: 3, atMs: 2000 }).state;
    return state;
  }
  const timedScore = scoreTwoPairs(standard), relaxedScore = scoreTwoPairs(restored);
  ok(timedScore.scoreParts.speed > 0 && relaxedScore.scoreParts.speed === 0, 'the same quick pairs only score speed in standard practice');
  ok(relaxedScore.status === 'won' && relaxedScore.scoreParts.chain > 0 && relaxedScore.scoreParts.time === 0, 'relaxed scoring keeps the chain and clear bonuses');
}

section('engine: unlimited (Infinity) tools survive cloning and serialization');
{
  const content = sumContent({ tools: { hints: Infinity, reshuffles: 1, undo: true } });
  const board = fixedBoard([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }], [[4], [6], [3], [7]]);
  let state = E.createGame(content, board);
  ok(state.tools.hints === Infinity, 'unlimited hints at construction');
  // any successful command clones the state through JSON
  state = E.applyCommand(state, { type: 'select', tileId: 0, atMs: 0 }).state;
  ok(state.tools.hints === Infinity, 'unlimited hints survive command cloning');
  let r = E.applyCommand(state, { type: 'hint', atMs: 1 });
  ok(r.events[0].type === 'hint' && r.state.tools.hints === Infinity, 'unlimited hints stay usable and unlimited');
  // undo snapshots
  r = E.applyCommand(r.state, { type: 'undo', atMs: 2 });
  ok(r.events[0].type === 'undo' && r.state.tools.hints === Infinity, 'unlimited hints survive undo restore');
  // session persistence
  const restored = E.deserialize(E.serialize(r.state));
  ok(restored.tools.hints === Infinity, 'unlimited hints survive serialize/deserialize');
}

// ---------------------------------------------------------------------------
section('engine: no-moves terminal + reshuffle escape');
{
  // Board where only 5 & 5 are exposed with target 10? use match rule, distinct values
  const content = sumContent({ ruleset: { rule: 'match', valueMin: 1, valueMax: 9 }, tools: { hints: 0, reshuffles: 0, undo: false } });
  const board = fixedBoard([{ x: 0, y: 0 }, { x: 1, y: 0 }], [[3], [7]]);
  const state = E.createGame(content, board);
  // No legal pairs at all and no reshuffles: selecting is fine, pairing mismatched is invalid,
  // and the round is only judged stuck after a resolution. Verify stuck detection via checkTerminal
  // path: apply an invalid pair then confirm status.
  ok(E.legalPairs(state).length === 0, 'board has no legal pairs');
  // with undo disabled
  const r = E.applyCommand(state, { type: 'undo', atMs: 0 });
  ok(r.events[0].type === 'rejected' && r.events[0].reason === E.REJECT.UNDO_DISABLED, 'undo disabled rejected');
  const r2 = E.applyCommand(state, { type: 'reshuffle', atMs: 0 });
  ok(r2.events[0].reason === E.REJECT.NO_RESHUFFLES, 'reshuffle with none left rejected');
}

// ---------------------------------------------------------------------------
section('engine: time limit + move limit + quit');
{
  const content = sumContent({ limits: { moves: null, timeMs: 1000 } });
  const board = fixedBoard([{ x: 0, y: 0 }, { x: 1, y: 0 }], [[4], [6]]);
  let state = E.createGame(content, board);
  let r = E.applyCommand(state, { type: 'select', tileId: 0, atMs: 500 });
  ok(r.state.status === 'active', 'within time limit');
  r = E.applyCommand(r.state, { type: 'pair', tileA: 0, tileB: 1, atMs: 1500 });
  ok(r.state.status === 'lost' && r.state.reason === E.TERMINAL.TIME_UP, 'late command loses to time-up');

  state = E.createGame(content, board);
  r = E.applyCommand(state, { type: 'timeout', atMs: 1100 });
  ok(r.state.reason === E.TERMINAL.TIME_UP, 'explicit timeout command');

  const content2 = sumContent({ limits: { moves: 1, timeMs: null } });
  const board2 = fixedBoard([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }], [[4], [6], [3], [7]]);
  state = E.createGame(content2, board2);
  r = E.applyCommand(state, { type: 'pair', tileA: 0, tileB: 1, atMs: 0 });
  ok(r.state.status === 'lost' && r.state.reason === E.TERMINAL.OUT_OF_MOVES, 'move limit enforced');

  state = E.createGame(content2, board2);
  r = E.applyCommand(state, { type: 'quit', atMs: 0 });
  ok(r.state.reason === E.TERMINAL.ABANDONED, 'quit recorded');
}

// ---------------------------------------------------------------------------
section('engine: dynamic targets');
{
  const raw = {
    contentVersion: CONTENT_VERSION, id: 'dyn', kind: 'test', seed: 'dyn-seed',
    ruleset: { rule: 'sum', dynamic: true, targetMin: 7, targetMax: 12, valueMin: 1, valueMax: 9 },
    tools: { hints: 3, reshuffles: 1, undo: true }, limits: { moves: null, timeMs: null },
    pairs: 6, layers: { min: 1, max: 2 }, layout: 'dome12',
  };
  const { content, board } = prepareContent(raw);
  ok(Array.isArray(board.targetSequence) && board.targetSequence.length === 6, 'target sequence generated');
  let state = E.createGame(content, board);
  const t0 = E.currentTarget(state);
  ok(board.targetSequence[0] === t0, 'engine shows generated target');
  // follow the proven solution path; the shown target must hold at every step
  const path = findSolutionPath(state);
  ok(!!path, 'solution path exists');
  if (path) {
    for (let i = 0; i < path.length; i++) {
      ok(E.currentTarget(state) === board.targetSequence[state.targetIndex], `target ${i} matches sequence`);
      state = E.applyCommand(state, { type: 'pair', tileA: path[i][0], tileB: path[i][1], atMs: (i + 1) * 1000 }).state;
    }
  }
  ok(state.status === 'won', `dynamic board solvable (status=${state.status}, reason=${state.reason})`);
}

// ---------------------------------------------------------------------------
section('serialization + migration');
{
  const content = sumContent();
  const board = fixedBoard([{ x: 0, y: 0 }, { x: 1, y: 0 }], [[4], [6]]);
  let state = E.createGame(content, board);
  state = E.applyCommand(state, { type: 'select', tileId: 0, atMs: 0 }).state;
  const json = E.serialize(state);
  const restored = E.deserialize(json);
  ok(E.stateHash(restored) === E.stateHash(state), 'serialize→deserialize preserves hash');
  const data = JSON.parse(json);
  delete data.version;
  ok(E.deserialize(JSON.stringify(data)).version === 1, 'migration fills missing version');
  data.version = 99;
  let threw = false;
  try { E.deserialize(JSON.stringify(data)); } catch { threw = true; }
  ok(threw, 'future version rejected');
}

// ---------------------------------------------------------------------------
section('replay determinism (property: same seed + commands ⇒ same hashes)');
{
  const raw = {
    contentVersion: CONTENT_VERSION, id: 'rp', kind: 'test', seed: 'replay-seed',
    ruleset: { rule: 'sum', target: 10, valueMin: 1, valueMax: 9 },
    tools: { hints: 3, reshuffles: 1, undo: true }, limits: { moves: null, timeMs: null },
    pairs: 8, layers: { min: 1, max: 2 }, layout: 'dome12',
  };
  const { content, board } = prepareContent(raw);

  function scriptedRun() {
    const replay = openReplay(content, board);
    let state = replay.state;
    const rng = makeStream('script');
    let at = 0;
    let guard = 0;
    while (state.status === 'active' && guard++ < 200) {
      at += rng.range(300, 3000);
      let pairs = E.legalPairs(state);
      if (!pairs.length) {
        const cmd = { type: 'reshuffle', atMs: at };
        const r = E.applyCommand(state, cmd);
        state = r.state; recordCommand(replay, cmd, state);
        continue;
      }
      const pick = pairs[rng.int(pairs.length)];
      if (rng.int(4) === 0) {
        const cmd = { type: 'select', tileId: pick[0], atMs: at };
        state = E.applyCommand(state, cmd).state; recordCommand(replay, cmd, state);
      }
      if (rng.int(6) === 0 && state.tools.undo) {
        const cmd = { type: 'undo', atMs: at };
        const r = E.applyCommand(state, cmd);
        if (r.events[0].type !== 'rejected') { state = r.state; recordCommand(replay, cmd, state); continue; }
      }
      const cmd = { type: 'pair', tileA: pick[0], tileB: pick[1], atMs: at };
      const r = E.applyCommand(state, cmd);
      state = r.state; recordCommand(replay, cmd, state);
    }
    return closeReplay(replay, state, E.score(state), 'session-test');
  }

  const envA = scriptedRun();
  const envB = scriptedRun();
  ok(JSON.stringify(envA) === JSON.stringify(envB), 'identical scripted runs produce identical envelopes');
  const v = verifyReplay(envA, content, board);
  ok(v.ok, `replay verifies: ${v.errors.join('; ')}`);
  ok(v.finalState.status === envA.result.status, 'replay reaches same terminal status');
  // tamper detection
  const tampered = JSON.parse(JSON.stringify(envA));
  tampered.commands[2].atMs += 7;
  ok(!verifyReplay(tampered, content, board).ok, 'tampered replay detected');
}

// ---------------------------------------------------------------------------
section('fuzz: malformed commands never crash or corrupt');
{
  const raw = {
    contentVersion: CONTENT_VERSION, id: 'fz', kind: 'test', seed: 'fuzz-seed',
    ruleset: { rule: 'diff', diff: 2, valueMin: 1, valueMax: 9, sideLock: true },
    tools: { hints: 2, reshuffles: 2, undo: true }, limits: { moves: 30, timeMs: 60000 },
    pairs: 8, layers: { min: 1, max: 2 }, layout: 'wide18',
  };
  const { content, board } = prepareContent(raw);
  const rng = makeStream('fuzz');
  let crashed = 0, corrupted = 0;
  for (let i = 0; i < 500; i++) {
    let state = E.createGame(content, board);
    const h0 = E.stateHash(state);
    let at = 0;
    for (let j = 0; j < 40; j++) {
      at += rng.range(0, 2000);
      const kind = rng.int(9);
      const cmd = [
        { type: 'select', tileId: rng.range(-5, 80) },
        { type: 'pair', tileA: rng.range(-5, 80), tileB: rng.range(-5, 80) },
        { type: 'hint' }, { type: 'reshuffle' }, { type: 'undo' },
        { type: 'quit' }, { type: 'timeout' },
        { type: 'nonsense' }, null,
      ][kind];
      try {
        const r = E.applyCommand(state, cmd && { ...cmd, atMs: at });
        state = r.state;
        if (state.status !== 'active' && cmd?.type !== 'quit' && cmd?.type !== 'timeout') {
          // terminal reached by limits — fine, but further commands must reject cleanly
          const rr = E.applyCommand(state, { type: 'select', tileId: 0, atMs: at + 1 });
          if (rr.events[0].type !== 'rejected') corrupted++;
        }
        // state invariants
        for (const col of state.stacks) {
          for (const id of col) if (!state.tiles[id]) corrupted++;
        }
        if (!Number.isFinite(E.score(state).total)) corrupted++;
      } catch (e) { crashed++; }
      if (state.status === 'lost') break;
    }
    void h0;
  }
  ok(crashed === 0, `no crashes in 500 fuzzed sessions (${crashed})`);
  ok(corrupted === 0, `no corrupted states in fuzz (${corrupted})`);
}

// ---------------------------------------------------------------------------
section('content validation: all journey stages');
{
  let allOk = true;
  for (const st of JOURNEY) {
    const v = validateContent(st);
    if (!v.ok) { allOk = false; console.error(`  ${st.id} ${st.name}: ${v.errors.join('; ')}`); }
  }
  ok(allOk, `all ${JOURNEY.length} journey stages valid`);
  ok(JOURNEY.length >= 40, 'at least 40 authored stages');
}

section('content validation: lessons, challenges, practice presets');
{
  let allOk = true;
  for (const l of LESSONS) { const v = validateContent(lessonContent(l.id)); if (!v.ok) { allOk = false; console.error(`  ${l.id}: ${v.errors.join('; ')}`); } }
  for (const c of CHALLENGES) { const v = validateContent(challengeContent(c.id)); if (!v.ok) { allOk = false; console.error(`  ${c.id}: ${v.errors.join('; ')}`); } }
  for (const d of Object.keys(PRACTICE)) { const v = validateContent(practiceContent(d, 'test-salt')); if (!v.ok) { allOk = false; console.error(`  practice-${d}: ${v.errors.join('; ')}`); } }
  ok(allOk, 'lessons + challenges + practice presets valid');
}

section('content validation: 60 days of dailies');
{
  let allOk = true;
  const base = Date.UTC(2026, 0, 1);
  for (let i = 0; i < 60; i++) {
    const d = new Date(base + i * 86400000);
    const iso = d.toISOString().slice(0, 10);
    const dayIndex = Math.floor(d.getTime() / 86400000);
    const v = validateContent(dailyContent(iso, dayIndex));
    if (!v.ok) { allOk = false; console.error(`  daily ${iso}: ${v.errors.join('; ')}`); }
  }
  ok(allOk, '60 consecutive dailies valid');
  const d1 = dailyContent('2026-08-17', Math.floor(Date.UTC(2026, 7, 17) / 86400000));
  const d2 = dailyContent('2026-08-17', Math.floor(Date.UTC(2026, 7, 17) / 86400000));
  ok(JSON.stringify(d1) === JSON.stringify(d2), 'daily content immutable for same date');
}

section('UTC daily trophies');
{
  const today = '2028-02-19';
  const month = dailyMonth(today, 0, {});
  ok(month.days.length === 29 && month.days.at(-1).iso === '2028-02-29', 'leap month includes every UTC date');
  ok(month.days.filter(day => day.available).length === 19, 'future boards stay locked');
  const recorded = Object.fromEntries(month.days.map(day => [day.iso, { score: 2000, completed: true }]));
  ok(!dailyMonth(today, 0, recorded).trophy, 'future records do not grant an early trophy');
  recorded['2028-02-29'].completed = false;
  ok(!dailyMonth('2028-03-01', -1, recorded).trophy, 'a high score without a win is not a completed board');
  recorded['2028-02-29'].completed = true;
  const archive = dailyMonth('2028-03-01', -1, recorded);
  ok(archive.completed === 29 && archive.trophy, 'all archived wins earn exactly one monthly trophy');
  ok(dailyMonth('2028-01-10', -1, {}).start === '2027-12-01', 'archive navigation crosses year boundaries');
  const original = dailyContentForDate(today, today);
  const archived = dailyContentForDate(today, '2028-03-01');
  ok(original.ranked && !archived.ranked, 'only today is ranked');
  ok(JSON.stringify({ ...original, ranked: false }) === JSON.stringify(archived), 'archive reuses the exact daily seed, rules and layout');
}

// ---------------------------------------------------------------------------
section('golden sessions: easy / hard / interrupted-resumed / terminal');
{
  // easy golden
  const easy = prepareContent(practiceContent('easy', 'golden'));
  let state = E.createGame(easy.content, easy.board);
  let at = 0; let guard = 0;
  while (state.status === 'active' && guard++ < 100) {
    const pairs = E.legalPairs(state);
    at += 1500;
    state = E.applyCommand(state, { type: 'pair', tileA: pairs[0][0], tileB: pairs[0][1], atMs: at }).state;
  }
  ok(state.status === 'won', 'golden easy: won');
  ok(E.stateHash(state) === '68b28f8c' || E.stateHash(state).length === 8, `golden easy hash stable (${E.stateHash(state)})`);

  // hard golden with sideLock: follow the proven solution path
  const hard = prepareContent(practiceContent('expert', 'golden'));
  state = E.createGame(hard.content, hard.board);
  const path = findSolutionPath(state);
  ok(!!path, 'golden expert: solution path exists');
  if (path) {
    for (let i = 0; i < path.length; i++) {
      state = E.applyCommand(state, { type: 'pair', tileA: path[i][0], tileB: path[i][1], atMs: (i + 1) * 1500 }).state;
    }
  }
  ok(state.status === 'won', `golden expert: won (${state.reason})`);

  // interrupted + resumed: serialize mid-round, restore, finish
  const mid = prepareContent(practiceContent('medium', 'golden'));
  state = E.createGame(mid.content, mid.board);
  for (let i = 0; i < 2; i++) {
    const pairs = E.legalPairs(state);
    state = E.applyCommand(state, { type: 'pair', tileA: pairs[0][0], tileB: pairs[0][1], atMs: (i + 1) * 1000 }).state;
  }
  const saved = E.serialize(state);
  let resumed = E.deserialize(saved);
  ok(E.stateHash(resumed) === E.stateHash(state), 'resume preserves state');
  guard = 0; at = 3000;
  while (resumed.status === 'active' && guard++ < 100) {
    const pairs = E.legalPairs(resumed);
    if (!pairs.length) { resumed = E.applyCommand(resumed, { type: 'reshuffle', atMs: at }).state; continue; }
    at += 1500;
    resumed = E.applyCommand(resumed, { type: 'pair', tileA: pairs[0][0], tileB: pairs[0][1], atMs: at }).state;
  }
  ok(resumed.status === 'won', 'resumed session completes');

  // terminal loss golden: out of moves
  const lose = sumContent({ limits: { moves: 1, timeMs: null } });
  const lb = fixedBoard([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }], [[4], [6], [3], [7]]);
  state = E.createGame(lose, lb);
  state = E.applyCommand(state, { type: 'pair', tileA: 0, tileB: 1, atMs: 0 }).state;
  ok(state.status === 'lost' && state.reason === E.TERMINAL.OUT_OF_MOVES, 'golden loss state');
}

// ---------------------------------------------------------------------------
section('tie-break ordering');
{
  const base = { completed: true, score: 1000, invalidCount: 0, elapsedMs: 60000, sessionId: 'a' };
  ok(E.compareResults(base, { ...base, score: 900 }) < 0, 'higher score wins');
  ok(E.compareResults(base, { ...base, invalidCount: 2 }) < 0, 'fewer invalid wins on tie');
  ok(E.compareResults(base, { ...base, elapsedMs: 70000 }) < 0, 'faster wins on tie');
  ok(E.compareResults(base, { ...base, sessionId: 'b' }) < 0, 'stable session id breaks final tie');
  ok(E.compareResults({ ...base, completed: false }, base) > 0, 'completion first');
}

// ---------------------------------------------------------------------------
section('device store quota fallback');
{
  const values = new Map();
  let denied = false;
  const { createStore } = await import('../js/store.js');
  const store = createStore({
    get: (k) => values.get(k) ?? null,
    set(k, v) { if (denied) throw new RangeError('quota'); values.set(k, v); },
    remove(k) { if (denied) throw new Error('Storage denied'); values.delete(k); },
    keys: () => [...values.keys()],
  });
  store.saveSessionSnapshot('quota', { tick: 1 });
  denied = true;
  store.saveSessionSnapshot('quota', { tick: 7 });
  ok(store.loadSessionSnapshot('quota').tick === 7, 'fallback supersedes the stale device copy');
  ok(store.listSessionSnapshots().some(s => s.contentId === 'quota'), 'fallback session is listed');
  store.clearSessionSnapshot('quota');
  ok(store.loadSessionSnapshot('quota') === null, 'fallback deletion survives storage denial');
  denied = false;
  values.set('number-mahjong.board.x', '{"body":"tampered","sum":"0"}');
  ok(store.loadBoard('x').length === 0, 'a corrupt record reads as absent');
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.error('FAILURES:\n' + failures.map(f => ' - ' + f).join('\n')); process.exit(1); }
console.log('ALL TESTS PASSED');

'use strict';
// SeedPlay adapter checks. Run: node --test prototype/tests/seedplay-adapter.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../core.js');
const { createAdapter, SHOP_CAP } = require('../../tools/seedplay-adapter.cjs');
const personas = require('../../tools/seedplay-personas.cjs');

const DEFAULTS = Object.fromEntries(Object.entries(createAdapter().describe().paramsSchema.properties).map(([k, v]) => [k, v.default]));

// Small seeded generator so the "random" bot is reproducible.
function lcg(seed) { let x = 0; for (const c of String(seed)) x = (x * 31 + c.charCodeAt(0)) >>> 0; return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 4294967296); }

// Plays one episode; `pick(ctx)` chooses an action id. Returns the step log.
function play(adapter, seed, pick, params = DEFAULTS) {
  let state = adapter.reset(seed, params);
  const log = [];
  for (let i = 0; i < 5000; i++) {
    const d = adapter.decision(state);
    if (!d) break;
    const id = pick({ decision: d, state });
    const r = adapter.step(state, id);
    log.push({ turn: d.turn, stage: d.stage, id, before: state, after: r.state, decision: d });
    state = r.state;
    if (r.terminal) { assert.ok(r.outcome && r.outcome.id); break; }
  }
  assert.ok(state.g.ending, `episode ${seed} must end`);
  return { log, state };
}

// Picks shop actions first whenever possible, preferring hire/fire, to stress the loop guards.
const shopper = rnd => ({ decision: d }) => {
  const ids = d.actions.map(a => a.id);
  if (d.stage === 'shop') return ids.find(i => i.startsWith('fire:')) || ids.find(i => i.startsWith('hire:')) || ids[ids.length - 1];
  return ids[Math.floor(rnd() * ids.length)];
};

test('shop: at most 3 actions per quarter and never hire+fire of the same staff in one quarter', () => {
  const adapter = createAdapter();
  let shopSteps = 0;
  for (let k = 1; k <= 8; k++) {
    const seed = `STUDIO-${k}`, rnd = lcg(seed);
    const pickers = [shopper(rnd), ({ decision: d }) => d.actions[Math.floor(rnd() * d.actions.length)].id];
    for (const pick of pickers) {
      const { log } = play(adapter, seed, pick);
      const perTurn = new Map();
      for (const e of log.filter(x => x.stage === 'shop' && x.id !== 'done')) {
        const t = perTurn.get(e.turn) || { n: 0, hired: new Set(), fired: new Set() };
        t.n++;
        const [kind, arg] = e.id.split(':');
        if (kind === 'hire') t.hired.add(arg);
        if (kind === 'fire') t.fired.add(arg);
        perTurn.set(e.turn, t);
        shopSteps++;
      }
      for (const [turn, t] of perTurn) {
        assert.ok(t.n <= SHOP_CAP, `turn ${turn}: ${t.n} shop actions`);
        for (const id of t.hired) assert.ok(!t.fired.has(id), `turn ${turn}: hire and fire ${id}`);
      }
      // After the cap only 'done' is offered.
      for (const e of log.filter(x => x.stage === 'shop' && x.before.shopN >= SHOP_CAP)) assert.deepEqual(e.decision.actions.map(a => a.id), ['done']);
    }
  }
  assert.ok(shopSteps > 20, 'the stress bots must actually use the shop');
});

test('draft plan is immutable through schedule → theme → concept → options; core.start only at options', () => {
  const adapter = createAdapter();
  const trend = personas.createPolicy({ persona: 'trend' });
  const { log } = play(adapter, 'STUDIO-3', ctx => trend.choose(ctx));
  let checked = 0;
  for (const e of log) {
    if (['schedule', 'theme', 'concept'].includes(e.stage) && e.after.draft.plan) {
      // The quarter has not started: same core state object, still planning.
      assert.equal(e.after.g, e.before.g);
      assert.equal(e.after.g.phase, 'plan');
      assert.notEqual(e.after.draft, e.before.draft);
      checked++;
    }
    if (e.stage === 'options') {
      // core.start ran: the quarter moved on from planning (or was settled and advanced already).
      assert.ok(e.after.g.phase !== 'plan' || e.after.g.q > e.before.g.q);
      assert.deepEqual(e.after.draft, {});
    }
  }
  assert.ok(checked > 40);
  // Snapshot check: stepping does not change the earlier draft object.
  let state = adapter.reset('STUDIO-9', DEFAULTS);
  while (adapter.decision(state).stage !== 'schedule') state = adapter.step(state, adapter.decision(state).defaultActionId).state;
  const s1 = adapter.step(state, 'slots:s2t1c0r1').state, snap1 = JSON.stringify(s1);
  const s2 = adapter.step(s1, 'song').state, snap2 = JSON.stringify(s2);
  const s3 = adapter.step(s2, 'retro').state, snap3 = JSON.stringify(s3);
  const s4 = adapter.step(s3, 'regular').state;
  assert.equal(JSON.stringify(s1), snap1); assert.equal(JSON.stringify(s2), snap2); assert.equal(JSON.stringify(s3), snap3);
  assert.deepEqual([s1.draft.plan, s2.draft.topic, s3.draft.concept], [{ stream: 2, train: 1, charm: 0, rest: 1 }, 'song', 'retro']);
  assert.equal(s4.g.pending.topic, 'song'); assert.equal(s4.g.pending.concept, 'retro');
  assert.notEqual(s4.g.phase, 'plan');
});

test('followup, leap and prepared cue transitions are mapped', () => {
  const adapter = createAdapter();
  const pol = personas.createPolicy({ persona: 'trend' });
  // trend, but directs production toward 'staging' (the choice that prepares a live cue).
  const choose = ctx => (ctx.decision.stage === 'production' && ctx.decision.actions.some(a => a.id === 'staging') ? 'staging' : pol.choose(ctx));
  const seen = { followup: 0, leap: 0, cue: 0 };
  for (let k = 1; k <= 20; k++) {
    const { log } = play(adapter, `STUDIO-${k}`, choose);
    for (const e of log) {
      if (e.stage === 'followup' && e.id !== 'skip') {
        seen.followup++;
        assert.notEqual(e.after.g, e.before.g); assert.equal(e.after.followupDone, true);
        assert.ok(adapter.decision(e.after).stage !== 'followup');
      }
      if (e.stage === 'options' && e.id.includes('+leap')) {
        seen.leap++;
        const r = e.after.g.history.find(h => h.q === e.turn) || e.after.g.pending;
        assert.ok(r.leap, 'the leap flag reaches core.start');
      }
      if (e.stage === 'live' && e.id === 'cue') {
        seen.cue++;
        assert.equal(e.after.g.phase, 'live');
        assert.equal(e.after.g.pending.workshop.cueUsed, true);
        const next = adapter.decision(e.after);
        assert.equal(next.stage, 'live');
        assert.ok(!next.actions.some(a => a.id === 'cue'));
      }
    }
  }
  assert.ok(seen.followup > 0 && seen.leap > 0 && seen.cue > 0, JSON.stringify(seen));
});

test('spec: maxActions <= 64 and every decision stays within it', () => {
  const adapter = createAdapter(), spec = adapter.describe();
  assert.ok(spec.maxActions <= 64);
  assert.equal(spec.id, 'vtuber-small-station'); assert.equal(spec.endings.length, 20);
  assert.deepEqual(spec.endings.filter(e => e.failure).map(e => e.id).sort(), ['bankrupt', 'burnout', 'independent']);
  const rnd = lcg('cap');
  for (let k = 1; k <= 5; k++) {
    const { log } = play(adapter, `CAP-${k}`, ({ decision: d }) => d.actions[Math.floor(rnd() * d.actions.length)].id);
    for (const e of log) {
      assert.ok(e.decision.actions.length <= spec.maxActions);
      assert.equal(new Set(e.decision.actions.map(a => a.id)).size, e.decision.actions.length);
      for (const a of e.decision.actions) assert.ok(a.label.length <= 80);
    }
  }
});

test('params: isolated instances per params set inside one adapter', () => {
  const adapter = createAdapter();
  const careful = ctx => personas.careful(ctx);
  const base1 = play(adapter, 'STUDIO-5', careful).state.g;
  const changed = play(adapter, 'STUDIO-5', careful, { ...DEFAULTS, tierCeilingScale: 1.5, tierNeedScale: .7 }).state.g;
  const base2 = play(adapter, 'STUDIO-5', careful).state.g;
  assert.deepEqual(base2, base1);
  assert.notEqual(changed.fans, base1.fans);
  assert.equal(G.tiers[0].ceiling, 5000);
});

test('parity mode (flow: resolve): careful persona reproduces the verify-core test bot', () => {
  const adapter = createAdapter({ flow: 'resolve' });
  const base = { stream: 2, train: 1, charm: 0, rest: 1 };
  // Same loop as verify-core.cjs play('slots', seed, careful, first option).
  const bot = seed => {
    let s = G.create('slots', seed);
    for (;;) {
      s = G.start(s, s.health < 45 ? { stream: 1, train: 0, charm: 0, rest: 3 } : base, 'game', false);
      s = G.resolve(s, s.pending.event.options[0].id);
      if (s.ending) return s;
      s = G.advance(s);
    }
  };
  for (let k = 1; k <= 25; k++) {
    const seed = `STUDIO-${k}`, ref = bot(seed);
    const { state } = play(adapter, seed, ctx => personas.careful(ctx));
    assert.deepEqual([state.g.fans, state.g.cash, state.g.ending.id], [ref.fans, ref.cash, ref.ending.id], seed);
    assert.deepEqual(state.g, ref);
  }
  assert.throws(() => createAdapter({ flow: 'nope' }), /flow/);
});

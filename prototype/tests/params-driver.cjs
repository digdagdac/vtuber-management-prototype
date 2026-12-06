'use strict';
// Deterministic bots that drive every rule path of core.js (goals, follow-ups, gear, staff, projects,
// leap stages, production workshop, live minigames, prepared cue, resolve). Used to prove that the
// params-injection refactor leaves default behaviour byte-identical: tests/fixtures/params-golden.json
// holds the hashes these bots produced with the pre-refactor core (commit 2b71213).
const crypto = require('node:crypto');

const BANDS = [0.3, 0.6, 0.9];
const PLANS = [
  { stream: 2, train: 1, charm: 0, rest: 1 },
  { stream: 3, train: 0, charm: 0, rest: 1 },
  { stream: 1, train: 1, charm: 1, rest: 1 },
  { stream: 0, train: 2, charm: 1, rest: 1 }
];
const RECOVER = { stream: 1, train: 0, charm: 0, rest: 3 };

function liveInput(live, f) {
  const n = k => Math.round(f * k);
  if (live.kind === 'assist') return { hits: n(live.cues.length), wrong: 0 };
  if (live.kind === 'sing') { const m = live.notes.length; return { perfect: n(m * 0.6), good: n(m * 0.4), extra: 0 }; }
  if (Array.isArray(live.rounds)) { const rs = live.rounds.filter(r => live.kind !== 'aim' || r.answer === 'enemy'); return { hits: rs.slice(0, n(rs.length)).map(r => r.id), wrong: 0 }; }
  const toxic = live.chat.filter(c => c.kind === 'toxic'), good = live.chat.filter(c => c.kind === 'good');
  return { blocked: toxic.slice(0, n(toxic.length)).map(c => c.id), mentioned: good.slice(0, n(Math.min(3, good.length))).map(c => c.id) };
}

// variant 0: the verify-core test bot (resolve, no shop). 1: investor with production flow. 2: rotating explorer.
function drive(G, seed, variant) {
  let s = G.create('slots', seed);
  const topics = Object.keys(G.topics), concepts = Object.keys(G.concepts), staffIds = Object.keys(G.staff);
  for (let guard = 0; guard < 4000 && !s.ending; guard++) {
    if (s.phase === 'plan') {
      if (variant > 0 && G.goalOpen(s)) { const ids = G.yearGoals(s); s = G.setGoal(s, ids[(s.q + variant) % ids.length]); }
      const fu = variant > 0 && G.followup(s);
      if (fu) { const o = fu.options.find(x => !(x.cost > 0 && s.cash < x.cost)); if (o) s = G.respondFollowup(s, o.id); }
      if (variant > 0) {
        if (s.gear < G.gearCap(s) && s.cash >= G.gearPrice(s) + 80) s = G.upgrade(s);
        const slots = G.tiers[s.tier].slots;
        const want = staffIds[(s.q * variant) % staffIds.length];
        if (variant === 2 && s.q % 7 === 0 && Object.keys(s.staff).length) s = G.fire(s, Object.keys(s.staff)[0]);
        else if (!s.staff[want] && Object.keys(s.staff).length < slots && s.cash > 250) s = G.hire(s, want);
        for (const [id, pj] of Object.entries(G.projects)) if (!s.projects[id] && s.tier >= pj.tier && s.cash >= pj.price + 150) { s = G.buyProject(s, id); break; }
      }
      const plan = s.health < 45 ? RECOVER : variant === 0 ? PLANS[0] : PLANS[(s.q + variant) % PLANS.length];
      const topic = variant === 0 ? 'game' : variant === 1 ? G.market(s).key : topics[s.q % 3];
      const concept = variant === 0 ? 'cozy' : concepts.slice().sort((a, b) => G.fitOf(topic, b) - G.fitOf(topic, a))[variant === 1 ? 0 : s.q % concepts.length];
      const li = G.leapInfo(s), leap = variant > 0 && plan.stream > 0 && li.open && s.cash >= li.cost;
      let program = 'regular';
      if (variant === 2 && plan.stream > 0) for (const id of Object.keys(G.programs)) { try { G.programInfo(s, topic, id); program = id; break; } catch { /* locked */ } }
      s = G.start(s, plan, topic, variant === 2 && s.q % 3 === 0, leap, concept, program);
    } else if (s.phase === 'event') {
      const opts = s.pending.event.options, id = opts[(s.q + variant) % opts.length].id;
      if (variant === 0) s = G.resolve(s, opts[0].id);
      else if (s.pending.plan.stream > 0) s = G.beginProduction(s, id, variant === 2 && G.archiveTarget(s) ? 'archive' : 'next');
      else s = G.goLive(s, id);
    } else if (s.phase === 'production') {
      const ws = s.pending.workshop;
      if (ws.step === 3 && !ws.choice) {
        const ids = Object.entries(G.workChoices).filter(([, c]) => !(c.cost > 0 && s.cash < c.cost)).map(([k]) => k);
        s = G.chooseProduction(s, ids[(s.q + variant) % ids.length]);
      } else s = ws.step < 6 ? G.productionTick(s) : G.launchProduction(s);
    } else if (s.phase === 'live') {
      const ws = s.pending.workshop;
      if (ws && ws.cue && !ws.cueUsed) { s = G.usePreparedCue(s); continue; }
      const k = s.q % 4;
      s = G.finishLive(s, k === 3 ? (G.staffFor(s, s.pending.live.kind) ? { auto: true } : null) : liveInput(s.pending.live, BANDS[k]));
    } else if (s.phase === 'result') s = G.advance(s);
    else throw new Error('unexpected phase ' + s.phase);
  }
  return s;
}

const hash = v => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const SEEDS = Array.from({ length: 12 }, (_, i) => `STUDIO-${i + 1}`);
const VARIANTS = [0, 1, 2];
function fingerprints(G) {
  const out = {};
  for (const v of VARIANTS) for (const seed of SEEDS) {
    const s = drive(G, seed, v);
    out[`${v}:${seed}`] = { hash: hash(s), q: s.q, fans: s.fans, cash: s.cash, ending: s.ending && s.ending.id };
  }
  return out;
}

module.exports = { drive, fingerprints, hash, liveInput };

if (require.main === module) {
  // node prototype/tests/params-driver.cjs > prototype/tests/fixtures/params-golden.json
  process.stdout.write(JSON.stringify(fingerprints(require('../core.js')), null, 1) + '\n');
}

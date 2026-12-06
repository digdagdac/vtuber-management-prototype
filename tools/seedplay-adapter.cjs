'use strict';
// SeedPlay adapter (protocol seedplay/v0) for "작은 방송국".
// Contract: SeedPlay docs/adapter-vtuber-plan.md (milestone 4). Ported from SeedPlay's read-only
// probe adapter; params now come from real injection (core.withParams), so every params set gets
// its own isolated rule instance and nothing module-level is ever mutated.
//
// Stage mapping per quarter (one quarter = one turn = g.q):
//   goal? → followup? → shop* (≤ 3 actions) → schedule → theme → concept → options → [core.start]
//   → event → production? → live? → [settle + advance, inside the same step]
// The in-progress plan lives in an immutable `draft` inside the wrapper until core.start().
//
// adapterOptions.flow: "full" (default) plays the production workshop and live minigames.
// "resolve" is parity mode: the event settles with core.resolve() (mini-game skipped, no
// production) and the goal stage is not offered, exactly like the verify-core.cjs test bot.
const Core = require('../prototype/core.js');

const SHOP_CAP = 3;
const BANDS = { low: 0.3, mid: 0.6, high: 0.9 };
const FAILURE_ENDINGS = ['bankrupt', 'burnout', 'independent'];
const label = (s, max = 80) => { const t = String(s).replace(/\s+/g, ' ').trim(); return t.length > max ? t.slice(0, max - 1) + '…' : t; };
const prompt = s => label(s, 300);

function slotPlans() {
  const out = [];
  for (let a = 4; a >= 0; a--) for (let b = 4 - a; b >= 0; b--) for (let c = 4 - a - b; c >= 0; c--) out.push({ stream: a, train: b, charm: c, rest: 4 - a - b - c });
  return out;
}
const SLOT_PLANS = slotPlans(); // 35
const planKey = p => `s${p.stream}t${p.train}c${p.charm}r${p.rest}`;

const PARAM_INFO = {
  tierCeilingScale: [0.25, 4, 'Scales TIERS[*].ceiling (fan growth room per career stage)'],
  tierNeedScale: [0.25, 4, 'Scales TIERS[*].need (fans needed for the leap stage)'],
  leapCostScale: [0, 4, 'Scales TIERS[*].leapCost (leap stage entry fee)'],
  tierRentScale: [0, 4, 'Scales TIERS[*].rent (office rent per quarter)'],
  liveFans: [0, 1, 'LIVE.fans: per-broadcast fan bonus from the live minigame'],
  liveChance: [0, 1, 'LIVE.chance: broadcast success chance bonus from the live minigame'],
  autoScore: [0, 1, 'AUTO.score: staff-delegated minigame score'],
  autoVeteran: [0, 1, 'AUTO.veteran: delegated minigame score after 8 quarters together'],
  staffSalaryScale: [0, 4, 'Scales STAFF[*].salary'],
  projectPriceScale: [0, 4, 'Scales PROJECTS[*].price'],
  upkeepBase: [0, 100, 'Fixed upkeep per quarter (만원)'],
  upkeepPerGear: [0, 30, 'Upkeep per gear level per quarter (만원)'],
  trainGain: [0, 30, 'Skill gained per training slot before diminishing returns']
};
const paramsSchema = {
  type: 'object', additionalProperties: false,
  properties: Object.fromEntries(Object.entries(PARAM_INFO).map(([k, [minimum, maximum, description]]) => [k, { type: 'number', minimum, maximum, default: Core.paramDefaults[k], description }]))
};

const spec = {
  protocol: 'seedplay/v0', id: 'vtuber-small-station', name: '작은 방송국', version: 'core-v4-params1',
  maxActions: 64, maxTurns: Core.MAX_Q, maxDecisionsPerTurn: 20,
  stages: [
    { id: 'goal', label: 'Year goal' }, { id: 'followup', label: 'Follow-up offer' }, { id: 'shop', label: 'Gear / staff / projects (max 3)' },
    { id: 'schedule', label: '4 slots: presets (macro) or 35 combos', perTurn: true, maxActions: 41 },
    { id: 'theme', label: 'Broadcast topic', perTurn: true }, { id: 'concept', label: 'Broadcast concept', perTurn: true },
    { id: 'options', label: 'Ambitious × program × leap', maxActions: 8 }, { id: 'event', label: 'Event choice' },
    { id: 'production', label: 'Mid-production direction' }, { id: 'live', label: 'Live minigame (skill band model)' }
  ],
  stats: [{ id: 'fans', primary: true }, { id: 'cash' }, { id: 'health' }, { id: 'trust' }, { id: 'tier' }, { id: 'charm' }, { id: 'talk' }, { id: 'game' }, { id: 'song' }, { id: 'gear' }],
  endings: Core.endings.map(e => ({ id: e.id, label: label(e.title), failure: FAILURE_ENDINGS.includes(e.id) })),
  paramsSchema,
  metrics: { primary: 'fans', score: 'fans', stagnantDelta: 0.02, changeStages: ['schedule', 'theme', 'concept'], window: 4 },
  greedy: { objective: { fans: 1, cash: 1, trust: 5, health: 3 }, tagPriority: ['macro', 'stream', 'trend', 'fit'], maxBranch: 16 }
};

// Live minigame input for a skill band f (0.3 / 0.6 / 0.9). Deterministic; no Math.random.
function bandInput(live, f) {
  const n = k => Math.round(f * k);
  if (live.kind === 'assist') return { hits: n(live.cues.length), wrong: 0 };
  if (live.kind === 'sing') { const m = live.notes.length; return { perfect: n(m * 0.6), good: n(m * 0.4), extra: 0 }; }
  if (Array.isArray(live.rounds)) { const rs = live.rounds.filter(r => live.kind !== 'aim' || r.answer === 'enemy'); return { hits: rs.slice(0, n(rs.length)).map(r => r.id), wrong: 0 }; }
  const toxic = live.chat.filter(c => c.kind === 'toxic'), good = live.chat.filter(c => c.kind === 'good');
  return { blocked: toxic.slice(0, n(toxic.length)).map(c => c.id), mentioned: good.slice(0, n(Math.min(3, good.length))).map(c => c.id) };
}

function createAdapter(options = {}) {
  const flow = options.flow === undefined ? 'full' : options.flow;
  if (flow !== 'full' && flow !== 'resolve') throw new Error(`adapterOptions.flow must be "full" or "resolve", got ${JSON.stringify(flow)}`);
  const parity = flow === 'resolve';

  // One isolated rule instance per params set, cached by a canonical key stored in the state.
  const instances = new Map();
  const keyOf = params => {
    const p = {};
    for (const k of Object.keys(Core.paramDefaults)) if (params && params[k] !== undefined) p[k] = params[k];
    return JSON.stringify(p);
  };
  const rules = pk => {
    let G = instances.get(pk);
    if (!G) { G = Core.withParams(JSON.parse(pk)); instances.set(pk, G); }
    return G;
  };

  // Wrapper state: { pk, g, draft, shopN, hired, fired, followupDone }. Never mutated.
  const fresh = (pk, g) => ({ pk, g, draft: {}, shopN: 0, hired: [], fired: [], followupDone: false });

  // Advance through phases that need no decision (production ticks/launch, result → advance).
  function settleForward(w) {
    const G = rules(w.pk);
    let g = w.g, changed = false;
    for (let guard = 0; guard < 20; guard++) {
      if (g.ending) break;
      if (g.phase === 'production') {
        const ws = g.pending.workshop;
        if (ws.step === 3 && !ws.choice) break;
        g = ws.step < 6 ? G.productionTick(g) : G.launchProduction(g);
        changed = true; continue;
      }
      if (g.phase === 'result') return fresh(w.pk, G.advance(g));
      break;
    }
    return changed ? { ...w, g } : w;
  }

  function shopActions(G, w) {
    const g = w.g, acts = [{ id: 'done', label: '쇼핑 끝', tags: ['done'] }];
    if (w.shopN >= SHOP_CAP) return acts;
    if (g.gear < G.gearCap(g) && g.cash >= G.gearPrice(g)) acts.push({ id: 'buy_gear', label: `장비 업그레이드 (${G.gearPrice(g)})`, tags: ['invest'] });
    const slots = G.tiers[g.tier].slots;
    for (const id of Object.keys(G.staff)) {
      if (!g.staff[id] && Object.keys(g.staff).length < slots && !w.fired.includes(id)) acts.push({ id: `hire:${id}`, label: label(`고용: ${G.staff[id].name}`), tags: ['staff'] });
      if (g.staff[id] && !w.hired.includes(id)) acts.push({ id: `fire:${id}`, label: label(`해고: ${G.staff[id].name}`), tags: ['staff'] });
    }
    for (const [id, pj] of Object.entries(G.projects)) if (!g.projects[id] && g.tier >= pj.tier && g.cash >= pj.price) acts.push({ id: `buy_project:${id}`, label: label(`프로젝트: ${pj.name} (${pj.price})`), tags: ['invest'] });
    return acts;
  }

  const programOk = (G, g, topic, id) => { try { G.programInfo(g, topic, id); return true; } catch { return false; } };

  function decision(w) {
    const G = rules(w.pk), g = w.g, turn = g.q;
    if (g.ending) return null;
    if (g.phase === 'plan') {
      if (!parity && G.goalOpen(g)) { const ids = G.yearGoals(g); return { stage: 'goal', turn, actions: ids.map(id => ({ id, label: label(G.goals[id].name) })), defaultActionId: ids[0] }; }
      const fu = !w.followupDone && G.followup(g);
      if (fu) {
        const acts = fu.options.filter(o => !(o.cost > 0 && g.cash < o.cost)).map(o => ({ id: o.id, label: label(o.label) }));
        return { stage: 'followup', turn, prompt: prompt(fu.title), actions: [...acts, { id: 'skip', label: '나중에' }], defaultActionId: 'skip' };
      }
      if (!w.draft.shopDone) { const acts = shopActions(G, w); if (acts.length > 1) return { stage: 'shop', turn, actions: acts, defaultActionId: 'done' }; }
      const d = w.draft;
      if (!d.plan) {
        const macros = Object.entries(G.policies).map(([k, p]) => ({ id: `preset:${k}`, label: label(`운영 방침: ${p.name}`), macro: true, tags: p.plan.stream ? ['stream'] : ['rest'] }));
        return { stage: 'schedule', turn, actions: [...macros, ...SLOT_PLANS.map(p => ({ id: `slots:${planKey(p)}`, label: `방송${p.stream} 훈련${p.train} 관리${p.charm} 휴식${p.rest}`, tags: p.stream ? ['stream'] : [] }))], defaultActionId: 'preset:balance' };
      }
      if (!d.topic) {
        const trend = G.market(g).key;
        return { stage: 'theme', turn, actions: Object.keys(G.topics).map(t => ({ id: t, label: G.topics[t] + (t === trend ? ' (유행)' : ''), tags: t === trend ? ['trend'] : [] })), defaultActionId: trend };
      }
      if (!d.concept) {
        return { stage: 'concept', turn, actions: Object.keys(G.concepts).map(c => ({ id: c, label: G.concepts[c], tags: G.fitOf(d.topic, c) >= 4 ? ['fit'] : [] })), defaultActionId: 'cozy' };
      }
      const progs = ['regular', ...Object.keys(G.programs).filter(id => programOk(G, g, d.topic, id))];
      const li = G.leapInfo(g), leapOk = !parity && li.open && g.cash >= li.cost;
      const acts = [];
      for (const prog of progs) for (const amb of [false, true]) for (const leap of leapOk ? [false, true] : [false]) {
        acts.push({ id: `${prog}${amb ? '+amb' : ''}${leap ? '+leap' : ''}`, label: label(`${prog === 'regular' ? '자유 기획' : G.programs[prog].name}${amb ? ' · 큰 기획' : ''}${leap ? ' · 도약 무대' : ''}`) });
      }
      return { stage: 'options', turn, actions: acts, defaultActionId: 'regular' };
    }
    if (g.phase === 'event') {
      const e = g.pending.event, stream = g.pending.plan.stream > 0, archive = !parity && stream && !!G.archiveTarget(g);
      const acts = e.options.flatMap(o => [{ id: o.id, label: label(o.label) }, ...(archive ? [{ id: `${o.id}@archive`, label: label(`${o.label} · 지난 방송 편집`) }] : [])]);
      return { stage: 'event', turn, prompt: prompt(e.title), actions: acts, defaultActionId: e.options[0].id };
    }
    if (g.phase === 'production') {
      const acts = Object.entries(G.workChoices).filter(([, c]) => !(c.cost > 0 && g.cash < c.cost)).map(([id, c]) => ({ id, label: label(c.name) }));
      return { stage: 'production', turn, actions: acts, defaultActionId: 'delegate' };
    }
    if (g.phase === 'live') {
      const kind = g.pending.live.kind, ws = g.pending.workshop;
      const acts = Object.keys(BANDS).map(b => ({ id: `perform:${b}`, label: `직접 진행 (${b})` }));
      if (G.staffFor(g, kind)) acts.unshift({ id: 'delegate', label: '스태프에게 맡김' });
      if (ws && ws.cue && !ws.cueUsed) acts.push({ id: 'cue', label: '준비한 애드리브 사용' });
      acts.push({ id: 'skip', label: '미니게임 건너뛰기' });
      return { stage: 'live', turn, actions: acts, defaultActionId: 'perform:mid' };
    }
    throw new Error(`unexpected phase ${g.phase}`);
  }

  // The only place core.start() is called: the draft is complete (or the plan has no broadcast).
  function start(G, w, d) {
    const stream = d.plan.stream > 0;
    const g = G.start(w.g, d.plan, stream ? d.topic : 'talk', !!d.ambitious, !!d.leap, stream ? d.concept : 'cozy', stream ? d.program : 'regular');
    return { state: settleForward({ ...w, g, draft: {} }), events: [{ id: `event:${g.pending.event.id}`, kind: 'event' }] };
  }

  function finish(w) {
    const s = settleForward(w);
    if (s.g.ending) return { state: s, terminal: true, outcome: outcomeOf(s) };
    return { state: s };
  }

  function step(w, id) {
    const d = decision(w);
    if (!d || !d.actions.some(a => a.id === id)) throw new Error(`illegal action ${id} at ${d && d.stage}`);
    const G = rules(w.pk), g = w.g;
    switch (d.stage) {
      case 'goal': return { state: { ...w, g: G.setGoal(g, id) } };
      // skip only marks the offer as seen; core defers it when the quarter starts.
      case 'followup': return id === 'skip' ? { state: { ...w, followupDone: true } } : { state: { ...w, g: G.respondFollowup(g, id), followupDone: true } };
      case 'shop': {
        if (id === 'done') return { state: { ...w, draft: { ...w.draft, shopDone: true } } };
        const [kind, arg] = id.split(':');
        const n = kind === 'buy_gear' ? G.upgrade(g) : kind === 'hire' ? G.hire(g, arg) : kind === 'fire' ? G.fire(g, arg) : G.buyProject(g, arg);
        return { state: { ...w, g: n, shopN: w.shopN + 1, hired: kind === 'hire' ? [...w.hired, arg] : w.hired, fired: kind === 'fire' ? [...w.fired, arg] : w.fired } };
      }
      case 'schedule': {
        const plan = id.startsWith('preset:') ? { ...G.policies[id.slice(7)].plan } : { ...SLOT_PLANS.find(p => `slots:${planKey(p)}` === id) };
        const draft = { ...w.draft, plan };
        return plan.stream > 0 ? { state: { ...w, draft } } : start(G, w, draft);
      }
      case 'theme': return { state: { ...w, draft: { ...w.draft, topic: id } } };
      case 'concept': return { state: { ...w, draft: { ...w.draft, concept: id } } };
      case 'options': {
        const [program, ...flags] = id.split('+');
        return start(G, w, { ...w.draft, program, ambitious: flags.includes('amb'), leap: flags.includes('leap') });
      }
      case 'event': {
        if (parity) return finish({ ...w, g: G.resolve(g, id) });
        const [choice, effort] = id.split('@');
        const n = g.pending.plan.stream > 0 ? G.beginProduction(g, choice, effort || 'next') : G.goLive(g, choice);
        return finish({ ...w, g: n });
      }
      case 'production': return finish({ ...w, g: G.chooseProduction(g, id) });
      case 'live': {
        if (id === 'cue') return { state: { ...w, g: G.usePreparedCue(g) } };
        const input = id === 'delegate' ? { auto: true } : id === 'skip' ? null : bandInput(g.pending.live, BANDS[id.split(':')[1]]);
        return finish({ ...w, g: G.finishLive(g, input) });
      }
    }
    throw new Error(`unhandled stage ${d.stage}`);
  }

  function outcomeOf(w) {
    const e = w.g.ending;
    if (!e) return null;
    return { id: e.id, failed: !!e.cause, ...(e.cause ? { cause: e.cause } : {}), score: w.g.fans };
  }

  function observe(w) {
    const g = w.g;
    return { stats: { fans: g.fans, cash: g.cash, health: g.health, trust: g.trust, tier: g.tier, charm: g.charm, talk: g.skills.talk, game: g.skills.game, song: g.skills.song, gear: g.gear }, tags: [g.phase] };
  }

  return {
    describe: () => JSON.parse(JSON.stringify(spec)),
    reset(seed, params) {
      const pk = keyOf(params);
      return fresh(pk, rules(pk).create('slots', String(seed)));
    },
    decision,
    step,
    observe,
    outcome: outcomeOf
  };
}

module.exports = { createAdapter, bandInput, SHOP_CAP };

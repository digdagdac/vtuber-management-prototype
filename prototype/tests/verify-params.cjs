'use strict';
// Params-injection checks. Run: node prototype/tests/verify-params.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const G = require('../core.js');
const { fingerprints } = require('./params-driver.cjs');

let passed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { console.error(`not ok - ${name}\n${e.stack}`); process.exitCode = 1; }
}

// Literal copies of the constants as they were before params injection (commit 2b71213).
const TODAY = {
  tiers: [
    { name: '개인 방송', ceiling: 5000, rent: 0, gearMax: 2, slots: 1, leapCost: 80, pay: 1, need: 3000 },
    { name: '기획사 확장', ceiling: 25000, rent: 30, gearMax: 4, slots: 2, leapCost: 300, pay: 1.6, need: 15000 },
    { name: '전성기', ceiling: 100000, rent: 90, gearMax: 5, slots: 3, leapCost: 1500, pay: 2.5, need: 95000 },
    { name: '레전드', ceiling: 400000, rent: 180, gearMax: 5, slots: 4, leapCost: 0, pay: 3.5, need: 0 }
  ],
  staff: {
    chat: { name: '채팅 매니저', salary: 10, auto: 'chat', desc: '채팅 관리를 대신 맡는다' },
    gamecoach: { name: '게임 코치', salary: 16, auto: 'assist', desc: '게임 도와주기를 대신 맡는다' },
    vocal: { name: '보컬 트레이너', salary: 16, auto: 'sing', desc: '노래 박자를 대신 맡는다' },
    trainer: { name: '트레이너', salary: 24, desc: '훈련 효율 +25%, 실력 한계 75 → 100' },
    editor: { name: '편집자', salary: 20, desc: '클립 흥행 +6%p, 팬 +8% · 지난 방송 반응·제안 발견 지원' },
    sales: { name: '영업 담당', salary: 26, desc: '방송 수입 +20%' }
  },
  projects: {
    model3d: { name: '3D 모델', tier: 1, price: 300, desc: '방송 품질 +8' },
    song: { name: '오리지널 곡', tier: 1, price: 220, desc: '팬 +12% · 노래 +6' },
    goods: { name: '굿즈', tier: 2, price: 700, desc: '방송 수입 +15%' },
    concert: { name: '단독 콘서트', tier: 2, price: 1500, desc: '팬 +25%' },
    studio: { name: '개인 스튜디오', tier: 3, price: 3000, desc: '방송 품질 +10 · 수입 +10%' },
    worldtour: { name: '월드 투어', tier: 3, price: 4000, desc: '팬 +20% · 노래 +5' }
  },
  live: { chance: .04, fans: .05, review: 1.2 },
  auto: { score: .5, veteran: .65, veteranAfter: 8 }
};
const consts = api => ({ tiers: api.tiers, staff: api.staff, projects: api.projects, live: api.live, auto: api.auto });
const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'params-golden.json'), 'utf8'));

check('기본 인스턴스와 withParams({})의 경제 상수는 주입 전 상수와 같다', () => {
  assert.deepEqual(consts(G), TODAY);
  assert.deepEqual(consts(G.withParams({})), TODAY);
  assert.deepEqual(consts(G.withParams()), TODAY);
  const s = G.create();
  assert.equal(G.upkeep(s), 14);
  assert.equal(G.upkeep({ ...s, gear: 2, tier: 1, staff: { sales: 1, editor: 1 } }), 14 + 6 + 30 + (26 + 20) * 1.6);
});

check('같은 시드는 기본 params에서 주입 전 코어와 바이트 단위로 같은 결과를 낸다 (golden)', () => {
  assert.deepEqual(fingerprints(G), golden);
  assert.deepEqual(fingerprints(G.withParams({})), golden);
});

check('다른 params 인스턴스는 기본 인스턴스와 서로를 바꾸지 않는다', () => {
  const before = JSON.stringify(consts(G));
  const a = G.withParams({ tierCeilingScale: 1.5, tierNeedScale: .7, liveFans: .2, autoScore: .9, staffSalaryScale: 2, projectPriceScale: .5, upkeepBase: 20, trainGain: 12 });
  const b = G.withParams({ tierCeilingScale: .5 });
  assert.equal(a.tiers[0].ceiling, 7500); assert.equal(a.tiers[0].need, 2100); assert.equal(b.tiers[0].ceiling, 2500);
  assert.equal(a.live.fans, .2); assert.equal(a.auto.score, .9); assert.equal(a.staff.sales.salary, 52); assert.equal(a.projects.model3d.price, 150);
  assert.equal(a.upkeep(a.create()), 20);
  assert.equal(JSON.stringify(consts(G)), before);
  assert.equal(b.live.fans, .05);
  assert.notEqual(a.tiers, G.tiers);
  // A run on a modified instance diverges while the default instance keeps its golden trace.
  const changed = fingerprints(a);
  assert.notDeepEqual(changed, golden);
  assert.deepEqual(fingerprints(G), golden);
});

check('알 수 없는 params와 잘못된 값은 거부된다', () => {
  assert.throws(() => G.withParams({ nope: 1 }), /unknown param/);
  assert.throws(() => G.withParams({ liveFans: Number.NaN }), /finite/);
  assert.throws(() => G.withParams({ liveFans: -1 }), /finite/);
  assert.throws(() => G.withParams({ liveFans: '0.1' }), /finite/);
  assert.ok(Object.isFrozen(G.params));
});

console.log(`${passed} params checks passed`);

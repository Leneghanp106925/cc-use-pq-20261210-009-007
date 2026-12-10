import assert from 'node:assert/strict';
import { test } from 'node:test';
import { counter, drive, firstJam, operator, purchase, stock } from './help.js';

const grain = { lines: [{ sku: 'T01', quantity: 1 }, { sku: 'S01', quantity: 1 }] };

function offered(t, input = {}) {
  const ledger = counter(t);
  const id = purchase(ledger, 'offer-base', grain);
  firstJam(ledger, id);
  operator(ledger, id, 'take', { memo: '核对托盘与货架' });
  operator(ledger, id, 'manual', { kind: 'hand', unit: 'T01-1', memo: '当面交付苏打' });
  operator(ledger, id, 'manual', { kind: 'short', unit: 'S01-1', memo: '确认米饼缺货' });
  const proposed = operator(ledger, id, 'offer', { unit: 'S01-1', sku: 'S02', cents: 450,
    memo: '米饼缺货改谷物棒', ...input });
  return { ledger, id, proposed };
}

test('缺货后才可提出一次替代，原件与已交付金额保持不变', t => {
  const ledger = counter(t);
  const id = purchase(ledger, 'offer-early', grain);
  firstJam(ledger, id);
  operator(ledger, id, 'take');
  assert.throws(() => operator(ledger, id, 'offer', { unit: 'S01-1', sku: 'S02', cents: 450 }),
    { code: 'offer_open_units' });
  operator(ledger, id, 'manual', { kind: 'hand', unit: 'T01-1' });
  operator(ledger, id, 'manual', { kind: 'short', unit: 'S01-1' });
  const proposed = operator(ledger, id, 'offer', { unit: 'S01-1', sku: 'S02', cents: 450 });
  assert.equal(proposed.reply.status, 'partial');
  assert.equal(proposed.customer.offer.state, 'pending');
  assert.equal(proposed.customer.offer.acceptable, true);
  assert.equal(proposed.customer.offer.cents, 450);
  assert.equal(proposed.customer.offer.originalCents, 490);
  assert.equal(proposed.customer.offer.substituteUnit, null);
  assert.equal(proposed.customer.totals.settled, 650);
  assert.equal(proposed.customer.totals.unpaid, 490);
  assert.equal(stock(ledger, 'S02').available, 8);
  assert.equal(ledger.get(id).units.find(unit => unit.sku === 'S01').state, 'short');
});

test('受理占用替代库存，交付后才结算，金额不超过原件价', t => {
  const { ledger, id } = offered(t);
  assert.equal(stock(ledger, 'S02').available, 8);
  const accepted = operator(ledger, id, 'accept', { memo: '顾客在原链接受理' });
  assert.equal(accepted.reply.status, 'manual');
  assert.equal(accepted.customer.offer.state, 'accepted');
  assert.equal(accepted.customer.offer.substituteState, 'held');
  assert.equal(accepted.customer.totals.settled, 650);
  assert.equal(accepted.customer.totals.unpaid, 0);
  assert.equal(accepted.customer.totals.open, 450);
  const substitute = ledger.get(id).units.find(unit => unit.substitute);
  assert.equal(substitute.cents, 450);
  assert.equal(substitute.listCents, 750);
  assert.equal(stock(ledger, 'S02').available, 7);
  assert.equal(stock(ledger, 'S02').reserved, 1);
  assert.throws(() => operator(ledger, id, 'accept'), { code: 'offer_state' });
  assert.throws(() => operator(ledger, id, 'manual',
    { kind: 'short', unit: 'S01-1' }), { code: 'unit_state' });
  operator(ledger, id, 'manual', { kind: 'stage', unit: substitute.id, memo: '放入替代谷物棒' });
  assert.equal(ledger.customer(id).offer.state, 'accepted');
  assert.equal(ledger.customer(id).offer.substituteState, 'tray');
  assert.equal(ledger.customer(id).totals.settled, 650);
  assert.equal(ledger.customer(id).totals.tray, 1);
  const handed = operator(ledger, id, 'manual', { kind: 'hand', unit: substitute.id, memo: '当面交付谷物棒' });
  assert.equal(handed.customer.offer.state, 'delivered');
  assert.equal(handed.customer.offer.substituteState, 'delivered');
  assert.equal(handed.customer.totals.settled, 1100);
  assert.equal(handed.customer.totals.ordered, 1140);
  assert.equal(handed.customer.totals.unpaid, 0);
  assert.equal(handed.reply.status, 'partial');
  assert.equal(stock(ledger, 'S02').delivered, 1);
  const lines = handed.customer.lines.find(line => line.sku === 'S02');
  assert.equal(lines.substitute, true);
  assert.equal(lines.agreedCents, 450);
  assert.deepEqual(handed.customer.lines.find(line => line.sku === 'S01').counts, { short: 1 });
  const row = handed.customer.lines.find(line => line.sku === 'S01');
  assert.equal(row.substitute, undefined);
});

test('未受理的提议在库存被买走后失效，不能再受理也不占库存', t => {
  const { ledger, id } = offered(t);
  purchase(ledger, 'buyer-a', { lines: [{ sku: 'S02', quantity: 6 }] });
  purchase(ledger, 'buyer-b', { lines: [{ sku: 'S02', quantity: 2 }] });
  assert.equal(stock(ledger, 'S02').available, 0);
  const view = ledger.customer(id).offer;
  assert.equal(view.state, 'expired');
  assert.equal(view.acceptable, false);
  assert.equal(view.available, 0);
  assert.throws(() => operator(ledger, id, 'accept'), { code: 'offer_stock' });
  assert.equal(stock(ledger, 'S02').reserved, 8);
  assert.equal(ledger.customer(id).totals.settled, 650);
  // 提议事实保留为待接受，失效只由实时库存派生，不会篡改原据。
  assert.equal(ledger.get(id).offer.state, 'pending');
  assert.equal(ledger.customer(id).offer.substituteUnit, null);
});

test('两单争抢同一件替代时只有受理方能占用并交给对应顾客', t => {
  const { ledger, id } = offered(t);
  // 竞争方把最后一件取走，替代提议保持失效而非虚报可办理。
  const rival = purchase(ledger, 'rival', { lines: [{ sku: 'S02', quantity: 6 }] });
  purchase(ledger, 'last-pair', { lines: [{ sku: 'S02', quantity: 2 }] });
  assert.throws(() => purchase(ledger, 'too-late', { lines: [{ sku: 'S02', quantity: 1 }] }),
    { code: 'stock' });
  assert.throws(() => operator(ledger, id, 'accept'), { code: 'offer_stock' });
  assert.equal(ledger.customer(id).offer.acceptable, false);
  assert.equal(ledger.customer(id).offer.state, 'expired');
  assert.equal(stock(ledger, 'S02').available, 0);
  assert.equal(ledger.get(id).units.some(unit => unit.substitute), false);
  assert.equal(ledger.get(rival).units[0].sku, 'S02');
  // 撤回未动用的竞争单后才释放库存，此时提议重新可以受理。
  operator(ledger, rival, 'cancel');
  assert.equal(stock(ledger, 'S02').available, 6);
  assert.equal(ledger.customer(id).offer.acceptable, true);
  const taken = operator(ledger, id, 'accept');
  assert.equal(taken.customer.offer.state, 'accepted');
  assert.equal(stock(ledger, 'S02').reserved, 3);
});

test('替代议定金额只能是正整数且不超过原件价，提议后不再重复提出', t => {
  const ledger = counter(t);
  const id = purchase(ledger, 'amounts', grain);
  firstJam(ledger, id);
  operator(ledger, id, 'take');
  operator(ledger, id, 'manual', { kind: 'hand', unit: 'T01-1' });
  operator(ledger, id, 'manual', { kind: 'short', unit: 'S01-1' });
  for (const cents of [0, 491, -1, 1.5]) {
    assert.throws(() => operator(ledger, id, 'offer', { unit: 'S01-1', sku: 'S02', cents }),
      { code: 'number' });
  }
  assert.throws(() => operator(ledger, id, 'offer', { unit: 'S01-1', sku: 'S01', cents: 100 }),
    { code: 'sku' });
  const okay = operator(ledger, id, 'offer', { unit: 'S01-1', sku: 'S02', cents: 490 });
  assert.equal(okay.customer.offer.cents, 490);
  assert.throws(() => operator(ledger, id, 'offer', { unit: 'S01-1', sku: 'S03', cents: 100 }),
    { code: 'offer_exists' });
  operator(ledger, id, 'accept');
  assert.equal(ledger.customer(id).offer.cents, 490);
  assert.equal(ledger.customer(id).offer.originalCents, 490);
});

test('未接管或还有未办结商品时不能提出替代', t => {
  const ledger = counter(t);
  const id = purchase(ledger, 'open', grain);
  firstJam(ledger, id);
  assert.throws(() => operator(ledger, id, 'offer', { unit: 'S01-1', sku: 'S02', cents: 450 }),
    { code: 'offer_authority' });
  operator(ledger, id, 'take');
  operator(ledger, id, 'manual', { kind: 'short', unit: 'S01-1' });
  assert.throws(() => operator(ledger, id, 'offer', { unit: 'S01-1', sku: 'S02', cents: 450 }),
    { code: 'offer_open_units' });
  assert.throws(() => drive(ledger, id, 'arm', 'T01-1'), { code: 'authority' });
  assert.equal(ledger.get(id).status, 'manual');
});

test('受理后可继续实体交付，且不会把刚受理当成已交付', t => {
  const { ledger, id } = offered(t);
  operator(ledger, id, 'accept');
  const view = ledger.customer(id);
  assert.equal(view.offer.state, 'accepted');
  assert.equal(view.totals.settled, 650);
  assert.equal(view.offer.substituteState, 'held');
  assert.equal(view.status, 'manual');
  assert.equal(view.totals.unpaid, 0);
  const substitute = view.offer.substituteUnit;
  assert.throws(() => operator(ledger, id, 'manual', { kind: 'hand', unit: substitute }),
    { code: 'unit_state' });
  operator(ledger, id, 'manual', { kind: 'stage', unit: substitute });
  assert.equal(ledger.customer(id).offer.state, 'accepted');
  operator(ledger, id, 'manual', { kind: 'hand', unit: substitute });
  assert.equal(ledger.customer(id).status, 'partial');
  assert.equal(ledger.customer(id).offer.state, 'delivered');
  assert.equal(ledger.customer(id).totals.settled, 1100);
});

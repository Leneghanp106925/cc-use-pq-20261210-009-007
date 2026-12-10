import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startingCatalog } from '../fulfillment/catalog.js';
import { createLedger } from '../fulfillment/ledger.js';
import { csv } from '../fulfillment/readout.js';
import { counter, purchase, settleRice, stock, offerSubstitution, acceptSubstitution,
  withdrawSubstitution, operator } from './help.js';

function catalogWith(overrides) {
  const catalog = startingCatalog();
  for (const [sku, patch] of Object.entries(overrides)) {
    Object.assign(catalog.find(item => item.sku === sku), patch);
  }
  return catalog;
}

test('替代报价保留米饼缺货事实与苏打金额，报价不锁定谷物棒库存', t => {
  const ledger = counter(t);
  const id = purchase(ledger);
  const settled = settleRice(ledger, id);
  assert.equal(settled.reply.status, 'partial');
  assert.deepEqual(ledger.customer(id).totals, {
    ordered: 1140, settled: 650, unpaid: 490, open: 0, tray: 0, collected: 1,
  });
  const offered = offerSubstitution(ledger, id, { cents: 450, memo: '谷物棒替代，优惠价' });
  assert.equal(offered.reply.revision, 9);
  const card = ledger.customer(id);
  assert.equal(card.status, 'partial');
  assert.equal(card.offer.phase, 'pending');
  assert.equal(card.offer.canAccept, true);
  assert.equal(card.offer.cents, 450);
  assert.equal(card.offer.originalCents, 490);
  assert.equal(card.offer.available, 8);
  // 报价阶段不动库存：S02 仍可售 8，米饼仍记缺失 1。
  assert.equal(stock(ledger, 'S02').available, 8);
  assert.equal(stock(ledger, 'S01').missing, 1);
  const ticket = ledger.get(id);
  assert.equal(ticket.units.find(unit => unit.id === 'S01-1').state, 'short');
  assert.equal(ticket.units.find(unit => unit.id === 'T01-1').state, 'delivered');
  assert.equal(ticket.substitution.status, 'offered');
  assert.equal(ticket.substitution.cents, 450);
  // 客户投影不含货位与现场凭据。
  assert.doesNotMatch(JSON.stringify(card), /货架 B2|谷物棒替代，优惠价/);
  const trace = ledger.trace(id, 0, 20).rows;
  assert.equal(trace.at(-1).type, 'offer');
  assert.equal(trace.at(-1).quote, 450);
  assert.match(ledger.trace(id, 0, 20).rows.map(row => row.type).join(','), /offer/);
});

test('受理即锁定一件替代库存并冻结约定金额，实际交付后才计入结算且不超过原件价', async t => {
  const ledger = counter(t);
  const id = purchase(ledger);
  settleRice(ledger, id);
  offerSubstitution(ledger, id, { cents: 490 });
  const accepted = acceptSubstitution(ledger, id);
  assert.equal(accepted.reply.status, 'substituted');
  assert.equal(accepted.reply.substitution, 'accepted');
  const ticket = ledger.get(id);
  const replacement = ticket.units.find(unit => unit.id === 'S02-R1');
  assert.ok(replacement);
  assert.equal(replacement.state, 'held');
  assert.equal(replacement.cents, 490); // 约定金额，而非目录价 750
  assert.equal(ticket.substitution.unitId, 'S02-R1');
  assert.equal(stock(ledger, 'S02').reserved, 1);
  assert.equal(stock(ledger, 'S02').available, 7);
  let card = ledger.customer(id);
  assert.equal(card.offer.phase, 'accepted');
  assert.equal(card.totals.settled, 650); // 尚未交付，替代件不计费
  assert.equal(card.totals.open, 490);
  // 同一替代只能受理一次。
  assert.throws(() => acceptSubstitution(ledger, id), { code: 'sub_accepted' });
  // 店员按实物流程放入托盘并交付。
  operator(ledger, id, 'manual', { kind: 'stage', unit: 'S02-R1', memo: '谷物棒放入托盘' });
  const handed = operator(ledger, id, 'manual', { kind: 'hand', unit: 'S02-R1', memo: '当面交给顾客谷物棒' });
  assert.equal(handed.reply.status, 'partial');
  card = ledger.customer(id);
  assert.equal(card.offer.phase, 'delivered');
  assert.deepEqual(card.totals, {
    ordered: 1630, settled: 1140, unpaid: 490, open: 0, tray: 0, collected: 2,
  });
  assert.equal(stock(ledger, 'S02').delivered, 1);
  assert.equal(stock(ledger, 'S02').available, 7);
  // 当初同意的金额可在持久化提议、单位金额与轨迹中核对。
  assert.equal(ledger.get(id).substitution.cents, 490);
  const acceptRow = ledger.trace(id, 0, 30).rows.find(row => row.type === 'accept');
  assert.equal(acceptRow.quote, 490);
  const evidence = csv(id, ledger.trace(id, 0, 100).rows);
  assert.match(evidence, /替代约定金额（分）/);
  assert.match(evidence, /提出替代报价/);
  assert.match(evidence, /顾客受理替代/);
  assert.match(evidence, /"650","490"\r\n/);
});

test('优惠报价低于原件价时按约定价结算，顾客支付不超过原件价', t => {
  const ledger = counter(t);
  const id = purchase(ledger);
  settleRice(ledger, id);
  offerSubstitution(ledger, id, { cents: 399 });
  acceptSubstitution(ledger, id);
  operator(ledger, id, 'manual', { kind: 'stage', unit: 'S02-R1' });
  const handed = operator(ledger, id, 'manual', { kind: 'hand', unit: 'S02-R1' });
  assert.equal(handed.customer.totals.settled, 650 + 399);
  assert.equal(handed.customer.offer.cents, 399);
});

test('竞争顺序一：另一顾客先买走最后一根谷物棒，原单受理被拒且提议投影为不可办理', t => {
  const ledger = counter(t, ':memory:', { catalog: catalogWith({ S02: { stock: 1 } }) });
  const id = purchase(ledger);
  settleRice(ledger, id);
  offerSubstitution(ledger, id);
  assert.equal(ledger.customer(id).offer.available, 1);
  // 另一位顾客的选购先成交。
  const other = purchase(ledger, 'competitor-one', { lines: [{ sku: 'S02', quantity: 1 }] });
  assert.ok(other);
  assert.equal(stock(ledger, 'S02').available, 0);
  const stale = ledger.customer(id);
  assert.equal(stale.offer.phase, 'unavailable');
  assert.equal(stale.offer.canAccept, false);
  assert.equal(stale.offer.available, 0);
  // 顾客点击受理得到硬性拒绝，库存与原单金额均不被改变。
  assert.throws(() => acceptSubstitution(ledger, id), { code: 'sub_stock', status: 409 });
  const after = ledger.get(id);
  assert.equal(after.substitution.status, 'offered');
  assert.equal(after.units.some(unit => unit.sku === 'S02'), false);
  assert.equal(after.status, 'partial');
  assert.equal(ledger.customer(id).totals.settled, 650);
  assert.equal(ledger.customer(id).totals.unpaid, 490);
  assert.equal(stock(ledger, 'S02').reserved, 1);
  assert.equal(ledger.customer(other).totals.open, 750);
});

test('竞争顺序二：原单先受理锁定最后一根，另一笔选购被拒，盘点与结清一致', t => {
  const ledger = counter(t, ':memory:', { catalog: catalogWith({ S02: { stock: 1 } }) });
  const id = purchase(ledger);
  settleRice(ledger, id);
  offerSubstitution(ledger, id);
  const accepted = acceptSubstitution(ledger, id);
  assert.equal(accepted.reply.revision, 10);
  assert.equal(stock(ledger, 'S02').available, 0);
  assert.throws(() => purchase(ledger, 'competitor-late', { lines: [{ sku: 'S02', quantity: 1 }] }),
    { code: 'stock' });
  // 原单继续完成实物交付。
  operator(ledger, id, 'manual', { kind: 'stage', unit: 'S02-R1' });
  const done = operator(ledger, id, 'manual', { kind: 'hand', unit: 'S02-R1' });
  assert.equal(done.customer.totals.settled, 1140);
  const proof = ledger.inventory().find(row => row.sku === 'S02');
  assert.equal(proof.onShelf + proof.tray + proof.delivered + proof.missing, 1);
  assert.equal(proof.delivered, 1);
  assert.equal(proof.available, 0);
  assert.equal(ledger.station().counts.closed, 1);
});

test('撤回后的提议不能受理，重新查看明确显示已撤回', t => {
  const ledger = counter(t);
  const id = purchase(ledger);
  settleRice(ledger, id);
  offerSubstitution(ledger, id);
  const withdrawn = withdrawSubstitution(ledger, id, { memo: '柜台只剩待定商品，撤回报价' });
  assert.equal(withdrawn.reply.revision, 10);
  const card = ledger.customer(id);
  assert.equal(card.offer.phase, 'withdrawn');
  assert.equal(card.offer.canAccept, false);
  assert.throws(() => acceptSubstitution(ledger, id), { code: 'sub_closed' });
  assert.throws(() => withdrawSubstitution(ledger, id), { code: 'sub_state' });
  assert.equal(stock(ledger, 'S02').available, 8);
});

test('替代报价的输入与时机约束', t => {
  const ledger = counter(t);
  const id = purchase(ledger);
  settleRice(ledger, id);
  const rev = ledger.get(id).revision;
  const base = { revision: rev, originalUnit: 'S01-1', sku: 'S02', memo: '报价' };
  assert.throws(() => offerSubstitution(ledger, id, { ...base, cents: 500 }), { code: 'number' });
  assert.throws(() => offerSubstitution(ledger, id, { ...base, cents: 0 }), { code: 'number' });
  assert.throws(() => offerSubstitution(ledger, id, { ...base, cents: 490, sku: 'NOPE' }), { code: 'sku' });
  assert.throws(() => offerSubstitution(ledger, id, { ...base, cents: 490, sku: 'Z99' }), { code: 'sub_sku' });
  assert.throws(() => offerSubstitution(ledger, id, { ...base, cents: 490, originalUnit: 'T01-1' }),
    { code: 'sub_original' });
  assert.throws(() => offerSubstitution(ledger, id, { ...base, revision: rev + 99 }), { code: 'revision' });
  // 成功一次后不可重复报价。
  offerSubstitution(ledger, id);
  assert.throws(() => offerSubstitution(ledger, id), { code: 'sub_exists' });

  // 未确认缺货的等待单不能报价。
  const waiting = purchase(ledger, 'waiting-one');
  assert.throws(() => offerSubstitution(ledger, waiting), { code: 'sub_stage' });
});

test('替代商品已售罄时店员不能提出可办理的报价', t => {
  const ledger = counter(t, ':memory:', { catalog: catalogWith({ S02: { stock: 0 } }) });
  const id = purchase(ledger);
  settleRice(ledger, id);
  assert.throws(() => offerSubstitution(ledger, id), { code: 'sub_stock', status: 409 });
  assert.equal(ledger.get(id).substitution, undefined);
  assert.equal(stock(ledger, 'S02').available, 0);
});

test('重启持久化后替代承诺与金额仍可核对', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sub-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'sub.sqlite3');
  const first = createLedger(database);
  const id = purchase(first, 'persist-sub');
  settleRice(first, id);
  offerSubstitution(first, id, { cents: 420 });
  acceptSubstitution(first, id);
  first.close();
  const restored = createLedger(database);
  const ticket = restored.get(id);
  assert.equal(ticket.substitution.status, 'accepted');
  assert.equal(ticket.substitution.cents, 420);
  assert.equal(ticket.units.find(u => u.id === 'S02-R1').cents, 420);
  assert.equal(restored.customer(id).offer.phase, 'accepted');
  operator(restored, id, 'manual', { kind: 'stage', unit: 'S02-R1' });
  const done = operator(restored, id, 'manual', { kind: 'hand', unit: 'S02-R1' });
  assert.equal(done.customer.totals.settled, 650 + 420);
  restored.close();
});

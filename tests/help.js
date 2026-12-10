import assert from 'node:assert/strict';
import { createLedger } from '../fulfillment/ledger.js';

export const normal = { lines: [{ sku: 'T01', quantity: 1 }, { sku: 'S01', quantity: 1 }] };

export function counter(t, path = ':memory:', options = {}) {
  const ledger = createLedger(path, options);
  t.after(() => ledger.close());
  return ledger;
}

export function purchase(ledger, key = 'one', cart = normal) {
  return ledger.mutate('order', null, key, cart).reply.id;
}

export function drive(ledger, id, kind, unit, more = {}) {
  const ticket = ledger.get(id);
  const payload = { seq: ticket.lastSeq + 1, epoch: ticket.epoch, kind, unit, memo: '现场 ' + kind, ...more };
  return ledger.mutate('frame', id, 'device-' + id + '-' + payload.seq, payload);
}

export function firstJam(ledger, id) {
  drive(ledger, id, 'arm', 'T01-1');
  drive(ledger, id, 'pick', 'T01-1');
  drive(ledger, id, 'arm', 'S01-1');
  const jam = drive(ledger, id, 'jam', 'S01-1');
  assert.equal(jam.reply.status, 'blocked');
  return jam;
}

export function operator(ledger, id, type, input = {}) {
  const revision = ledger.get(id).revision;
  return ledger.mutate(type, id, 'staff-' + id + '-' + revision, {
    revision, memo: '核对实际交付', ...input,
  });
}

export function stock(ledger, sku) {
  return ledger.inventory().find(item => item.sku === sku);
}

// 把 normal 原单推进到“苏打已交付、米饼确认缺货、原单部分结清”。
export function settleRice(ledger, id) {
  firstJam(ledger, id);
  operator(ledger, id, 'take', { memo: '盘点托盘和货架' });
  operator(ledger, id, 'manual', { kind: 'hand', unit: 'T01-1', memo: '当面交付苏打' });
  return operator(ledger, id, 'manual', { kind: 'short', unit: 'S01-1', memo: '确认货架确无米饼' });
}

export function offerSubstitution(ledger, id, input = {}) {
  const revision = ledger.get(id).revision;
  return ledger.mutate('substitute', id, 'offer-' + id + '-' + revision + '-' + Math.random().toString(36).slice(2, 7), {
    revision, originalUnit: 'S01-1', sku: 'S02', cents: 490, memo: '店员提议谷物棒替代', ...input,
  });
}

export function acceptSubstitution(ledger, id, input = {}) {
  const revision = ledger.get(id).revision;
  return ledger.mutate('substitute/accept', id, 'accept-' + id + '-' + revision + '-' + Math.random().toString(36).slice(2, 7), {
    revision, memo: '顾客在原取货链接接受', ...input,
  });
}

export function withdrawSubstitution(ledger, id, input = {}) {
  const revision = ledger.get(id).revision;
  return ledger.mutate('substitute/withdraw', id, 'withdraw-' + id + '-' + revision + '-' + Math.random().toString(36).slice(2, 7), {
    revision, memo: '店员撤回替代提议', ...input,
  });
}

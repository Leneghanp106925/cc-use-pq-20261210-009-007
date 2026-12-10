import { randomUUID } from 'node:crypto';
import { ensure, integer, note, version } from './contract.js';
import { reserve } from './shelf.js';
import { quoteCents, originalUnitId, replacementSku } from './substitution.js';

export const terminal = new Set(['complete', 'partial', 'empty', 'cancelled']);

function matchUnit(ticket, id) {
  const item = ticket.units.find(unit => unit.id === id);
  ensure(item, 'unit', '不存在此取货件', 404);
  return item;
}

function fits(unit, allowed) {
  ensure(allowed.includes(unit.state), 'unit_state', '该件当前状态不能执行此操作', 409);
}

function ending(ticket) {
  if (ticket.units.every(unit => unit.state === 'delivered')) ticket.status = 'complete';
  else if (ticket.units.every(unit => ['delivered', 'short'].includes(unit.state))) {
    ticket.status = ticket.units.some(unit => unit.state === 'delivered') ? 'partial' : 'empty';
  }
}

export function order(index, input) {
  const units = reserve(index, input.lines);
  return {
    ticket: {
      id: 'D-' + randomUUID(), revision: 1, authority: 'device', epoch: 1, lastSeq: 0,
      active: null, status: 'waiting', units,
    },
    event: { type: 'order', actor: 'kiosk', memo: '顾客确认取货' },
  };
}

export function frameInput(ticket, input) {
  ensure(ticket.authority === 'device' && ticket.epoch === input.epoch,
    'authority', '设备交接代已结束，请查看当前办理方', 409, { epoch: ticket.epoch });
  return {
    epoch: input.epoch, seq: integer(input.seq, '设备序号', 1, 20000),
    kind: input.kind, unit: input.unit, memo: note(input.memo),
  };
}

const device = {
  arm(ticket, unit) {
    fits(unit, ['held']);
    ensure(ticket.active === null, 'busy', '前一件拣取还未登记结果', 409);
    ticket.active = unit.id;
    unit.state = 'moving';
  },
  pick(ticket, unit) {
    fits(unit, ['moving']);
    ensure(ticket.active === unit.id, 'unit_mismatch', '取件回执不对应正在拣取的单位', 409);
    ticket.active = null;
    unit.state = 'tray';
  },
  collect(_ticket, unit) {
    fits(unit, ['tray']);
    unit.state = 'delivered';
  },
  jam(ticket, unit, memo) {
    fits(unit, ['moving']);
    ensure(ticket.active === unit.id, 'unit_mismatch', '暂停记录不对应正在拣取的单位', 409);
    ticket.status = 'blocked';
    ticket.reason = memo;
  },
};

export function deviceFrame(ticket, frame) {
  ensure(frame.seq === ticket.lastSeq + 1, 'sequence', '设备回执序号不连续', 409,
    { next: ticket.lastSeq + 1 });
  ensure(['waiting', 'working'].includes(ticket.status), 'device_paused', '设备流程已结束或暂停', 409);
  ensure(Object.hasOwn(device, frame.kind), 'event', '不识别该设备回执');
  const unit = matchUnit(ticket, frame.unit);
  const before = unit.state;
  ticket.status = 'working';
  device[frame.kind](ticket, unit, frame.memo);
  ticket.lastSeq = frame.seq;
  ending(ticket);
  return { type: frame.kind, actor: 'device', unit: unit.id, before, after: unit.state,
    memo: frame.memo, seq: frame.seq, epoch: frame.epoch };
}

export function takeOver(ticket, input) {
  version(ticket, input.revision);
  ensure(ticket.status === 'blocked', 'takeover', '只可接管已暂停的订单', 409);
  const memo = note(input.memo);
  ticket.epoch++;
  ticket.status = 'manual';
  ticket.authority = 'staff';
  ticket.active = null;
  return { type: 'take', actor: 'staff', memo };
}

const settledUnit = {
  stage: { from: ['held', 'moving'], to: 'tray' },
  hand: { from: ['tray'], to: 'delivered' },
  short: { from: ['held', 'moving'], to: 'short' },
};

export function assisted(ticket, input) {
  version(ticket, input.revision);
  ensure(ticket.authority === 'staff' && ['manual', 'substituted'].includes(ticket.status),
    'manual', '先确认接管，再登记实物去向', 409);
  ensure(Object.hasOwn(settledUnit, input.kind), 'event', '不识别该人工记录');
  const unit = matchUnit(ticket, input.unit);
  const action = settledUnit[input.kind];
  const before = unit.state;
  fits(unit, action.from);
  const memo = note(input.memo);
  unit.state = action.to;
  ending(ticket);
  return { type: input.kind, actor: 'staff', unit: unit.id, before, after: unit.state, memo };
}

export function cancel(ticket, input) {
  version(ticket, input.revision);
  ensure(ticket.status === 'waiting', 'started', '订单已进入交付，需由店员按实物处理', 409);
  const memo = note(input.memo);
  ticket.units.forEach(unit => { unit.state = 'voided'; });
  ticket.status = 'cancelled';
  return { type: 'cancel', actor: 'kiosk', memo };
}

// 店员在原单上提出唯一一次替代报价。原件的 short 事实保留不变；
// 报价阶段不占用替代商品库存，因此其他顾客仍可选购同款。
export function proposeSubstitution(ticket, input, shelf) {
  version(ticket, input.revision);
  ensure(ticket.authority === 'staff' && ['partial', 'empty'].includes(ticket.status),
    'sub_stage', '请先由店员确认原件缺货并结清原单，再提出替代', 409);
  ensure(!ticket.substitution, 'sub_exists', '本单已经提出过一次替代，不能重复报价', 409);
  const unitId = originalUnitId(input);
  const original = matchUnit(ticket, unitId);
  ensure(original.state === 'short', 'sub_original', '只能对已确认缺货的原件提出替代', 409);
  const sku = replacementSku(input);
  const replacement = shelf?.get(sku);
  ensure(replacement, 'sub_sku', '未找到替代商品', 404);
  ensure(replacement.available >= 1, 'sub_stock',
    replacement.title + '当前可售不足，无法提出可办理的替代', 409, { sku, available: replacement.available });
  const cents = quoteCents(input, original.cents);
  const memo = note(input.memo);
  ticket.substitution = {
    originalUnit: original.id,
    sku: replacement.sku, title: replacement.title, bin: replacement.bin,
    listCents: replacement.cents, cents,
    status: 'offered', unitId: null, memo,
  };
  return {
    type: 'offer', actor: 'staff', unit: original.id,
    before: original.state, after: original.state, memo,
    quote: cents, replacement: sku,
  };
}

// 顾客从原取货链接受理。成功时在同一事务内追加替代单位（held 即锁定一件库存），
// 约定金额冻结在单位 cents 上；库存不足则拒绝且不改变任何事实。
export function acceptSubstitution(ticket, input, shelf) {
  version(ticket, input.revision);
  const sub = ticket.substitution;
  ensure(sub, 'sub_missing', '此取货单没有替代提议', 404);
  ensure(sub.status !== 'accepted', 'sub_accepted', '替代已受理，请勿重复接受', 409,
    { unit: sub.unitId });
  ensure(sub.status === 'offered', 'sub_closed',
    sub.status === 'withdrawn' ? '店员已撤回该替代提议，当前不能接受' : '该替代提议已失效，当前不能接受',
    409, { status: sub.status });
  const item = shelf?.get(sub.sku);
  ensure(item && item.available >= 1, 'sub_stock',
    sub.title + '已无可用库存，替代提议无法办理', 409,
    { sku: sub.sku, available: item?.available ?? 0 });
  const unitId = sub.sku + '-R1';
  ensure(!ticket.units.some(unit => unit.id === unitId), 'sub_unit', '替代件登记编号重复', 409);
  const memo = typeof input.memo === 'string' && input.memo.trim()
    ? note(input.memo) : '顾客在原取货链接接受替代报价';
  ticket.units.push({
    id: unitId, sku: sub.sku, title: sub.title, cents: sub.cents, bin: sub.bin,
    state: 'held', substituted: true, originalUnit: sub.originalUnit,
  });
  sub.status = 'accepted';
  sub.unitId = unitId;
  ticket.status = 'substituted';
  return {
    type: 'accept', actor: 'customer', unit: unitId, before: null, after: 'held',
    memo, quote: sub.cents, replacement: sub.sku,
  };
}

// 店员只能撤回尚未获顾客接受的提议；已受理的替代必须继续实物交付。
export function withdrawSubstitution(ticket, input) {
  version(ticket, input.revision);
  const sub = ticket.substitution;
  ensure(sub, 'sub_missing', '此取货单没有替代提议', 404);
  ensure(sub.status === 'offered', 'sub_state', '只有待顾客接受的提议可以撤回；已受理替代须继续交付', 409);
  const memo = note(input.memo);
  sub.status = 'withdrawn';
  return {
    type: 'withdraw', actor: 'staff', unit: sub.originalUnit,
    before: 'short', after: 'short', memo, quote: sub.cents, replacement: sub.sku,
  };
}

export function assertTicket(ticket) {
  const states = new Set(ticket.units.map(unit => unit.state));
  const distinct = new Set(ticket.units.map(unit => unit.id));
  if (distinct.size !== ticket.units.length || ticket.units.length === 0) throw new Error('取货件登记重复');
  if (terminal.has(ticket.status) && ['held', 'moving', 'tray'].some(state => states.has(state))) {
    throw new Error('已结清订单存在未处理实物');
  }
  if (ticket.authority === 'device') {
    const moving = ticket.units.filter(unit => unit.state === 'moving');
    if (moving.length > 1 || (moving[0]?.id ?? null) !== ticket.active) {
      throw new Error('设备正在处理的实物与托盘记录冲突');
    }
  }
  const sub = ticket.substitution;
  if (sub) {
    const linked = sub.unitId ? ticket.units.find(unit => unit.id === sub.unitId) : null;
    if (sub.status === 'accepted') {
      if (!linked || linked.sku !== sub.sku || linked.cents !== sub.cents
        || linked.state === 'voided') throw new Error('已受理替代缺少有效承诺件');
    } else if (sub.unitId || linked) {
      throw new Error('未受理提议不得携带替代件');
    }
    const original = ticket.units.find(unit => unit.id === sub.originalUnit);
    if (!original || original.state !== 'short') throw new Error('替代必须对应保留缺货事实的原件');
    if (!Number.isSafeInteger(sub.cents) || sub.cents <= 0 || sub.cents > original.cents) {
      throw new Error('替代约定金额超过原件价');
    }
  }
}

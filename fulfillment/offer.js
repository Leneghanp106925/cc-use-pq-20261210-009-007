import { ensure, integer, note, version } from './contract.js';

function substituteOf(ticket, offer) {
  return ticket.units.find(unit => unit.substitute && unit.originalUnit === offer.originalUnit);
}

export function offerView(ticket, shelf) {
  const offer = ticket.offer;
  if (!offer) return undefined;
  const substitute = substituteOf(ticket, offer);
  const available = shelf?.get(offer.sku)?.available ?? 0;
  const state = offer.state === 'pending' && available < 1 ? 'expired' : offer.state;
  return {
    state, acceptable: state === 'pending',
    sku: offer.sku, title: offer.title, cents: offer.cents, originalCents: offer.originalCents,
    originalUnit: offer.originalUnit, substituteUnit: substitute?.id ?? null,
    substituteState: substitute?.state ?? null, available,
  };
}

export function proposeOffer(ticket, input, shelf) {
  version(ticket, input.revision);
  ensure(ticket.authority === 'staff', 'offer_authority', '需由店员接管后提出替代', 409);
  ensure(!ticket.offer, 'offer_exists', '每张取货单只可提出一次替代提议', 409);
  ensure(!ticket.units.some(unit => !unit.substitute && ['held', 'moving', 'tray'].includes(unit.state)),
    'offer_open_units', '还有未办结的商品，请先结清再提出替代', 409);
  const original = ticket.units.find(unit => unit.id === input.unit);
  ensure(original && !original.substitute, 'unit', '不存在此取货件', 404);
  ensure(original.state === 'short', 'unit_state', '只可为已确认缺货的商品提出替代', 409);
  const item = shelf?.get(input.sku);
  ensure(item && item.sku !== original.sku, 'sku', '请选择另一种在售商品', 409);
  ensure(item.available >= 1, 'offer_stock', item.title + '目前无货，无法提出替代', 409,
    { sku: item.sku, available: item.available });
  const cents = integer(input.cents ?? original.cents, '议定金额', 1, original.cents);
  const memo = note(input.memo);
  ticket.offer = {
    state: 'pending', sku: item.sku, title: item.title, listCents: item.cents,
    cents, originalUnit: original.id, originalCents: original.cents,
    proposedRevision: ticket.revision + 1,
  };
  return { type: 'offer', actor: 'staff', unit: original.id, before: original.state,
    after: original.state, sku: item.sku, amount: cents, memo };
}

export function acceptOffer(ticket, input, shelf) {
  version(ticket, input.revision);
  ensure(ticket.offer, 'offer_missing', '此取货单没有待接受的替代', 404);
  ensure(ticket.offer.state === 'pending', 'offer_state', '该替代提议已受理或已结束', 409);
  const original = ticket.units.find(unit => unit.id === ticket.offer.originalUnit);
  ensure(original && original.state === 'short', 'offer_state', '原缺货件状态已变化', 409);
  const item = shelf?.get(ticket.offer.sku);
  const available = item?.available ?? 0;
  ensure(available >= 1, 'offer_stock', '该替代商品已售罄，提议无法办理', 409,
    { sku: ticket.offer.sku, available });
  const id = ticket.offer.sku + '-' + original.id + '-ALT';
  ensure(!ticket.units.some(unit => unit.id === id), 'unit', '替代件已登记', 409);
  ticket.units.push({
    id, sku: ticket.offer.sku, title: ticket.offer.title,
    cents: ticket.offer.cents, listCents: ticket.offer.listCents, bin: item.bin,
    originalCents: ticket.offer.originalCents,
    state: 'held', substitute: true, originalUnit: original.id,
  });
  original.replacedBy = id;
  ticket.offer.state = 'accepted';
  ticket.offer.acceptedRevision = ticket.revision + 1;
  // 替代件尚未交付，取货单重新回到店员办理中。
  ticket.status = 'manual';
  return { type: 'accept', actor: 'customer', unit: id, before: 'none', after: 'held',
    sku: ticket.offer.sku, amount: ticket.offer.cents, memo: note(input.memo ?? '顾客接受替代提议') };
}


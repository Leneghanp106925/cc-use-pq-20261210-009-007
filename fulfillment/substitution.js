// 替代报价的纯投影与校验辅助。
// 提议本身不锁库存；顾客受理成功的同一事务内才追加替代单位并占用货架。
import { ensure, integer } from './contract.js';

export const OFFER_STATES = ['offered', 'accepted', 'withdrawn', 'expired'];

export function quoteCents(input, originalCents) {
  const raw = input?.cents ?? input?.price ?? input?.quote ?? input?.amount;
  return integer(raw, '替代金额', 1, originalCents);
}

export function originalUnitId(input) {
  const id = input?.originalUnit ?? input?.unit ?? input?.sourceUnit ?? input?.original;
  ensure(typeof id === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(id), 'unit', '请选择已确认缺货的原件');
  return id;
}

export function replacementSku(input) {
  const sku = input?.sku ?? input?.replacementSku ?? input?.targetSku ?? input?.replaceSku;
  ensure(typeof sku === 'string' && /^[A-Z][0-9]{2}$/.test(sku), 'sku', '请选择有效的替代商品');
  return sku;
}

// 面向顾客的投影：只含判断能否接受与金额所需字段，不含货位、现场凭据等内部信息。
export function offerView(ticket, shelf) {
  const sub = ticket.substitution;
  if (!sub) return null;
  const replacementUnit = sub.unitId ? ticket.units.find(unit => unit.id === sub.unitId) : null;
  const stock = shelf?.get?.(sub.sku);
  const available = stock ? stock.available : null;
  const original = ticket.units.find(unit => unit.id === sub.originalUnit) ?? null;

  let phase;
  let canAccept = false;
  if (sub.status === 'accepted') {
    phase = replacementUnit?.state === 'delivered' ? 'delivered'
      : replacementUnit?.state === 'short' ? 'short'
        : 'accepted';
  } else if (sub.status === 'withdrawn') {
    phase = 'withdrawn';
  } else if (sub.status === 'expired') {
    phase = 'expired';
  } else if (available !== null && available < 1) {
    phase = 'unavailable';
  } else {
    phase = 'pending';
    canAccept = true;
  }

  return {
    status: sub.status,
    phase,
    canAccept,
    available,
    originalUnit: sub.originalUnit,
    originalTitle: original?.title ?? sub.title,
    originalCents: original?.cents ?? sub.cents,
    sku: sub.sku,
    title: sub.title,
    listCents: sub.listCents,
    cents: sub.cents,
    unitId: sub.unitId ?? null,
    unitState: replacementUnit?.state ?? null,
  };
}

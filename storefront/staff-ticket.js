import { money, unitNames } from '../fulfillment/catalog.js';
import { ticketTotals } from '../fulfillment/shelf.js';
import { action, anchor, badge, dom, heading, pane, paragraph, table } from './parts.js';
import { get } from './http.js';
import { offerView } from '../fulfillment/offer.js';
import { controlFor, offerSetup } from './staff-controls.js';

const offerNotes = {
  pending: '已提出，等待顾客在原取货链接受理；受理前不占用替代商品。',
  accepted: '顾客已受理，替代商品已预留；须实际交付后计入结算。',
  delivered: '替代商品已交付，按议定金额结算。',
  expired: '提议已失效，顾客无法再受理；原缺货事实保留。',
};

function staged(ticket) {
  const totals = ticketTotals(ticket.units);
  return pane(
    table('实物去向', ['商品单位', '品名', '原货位', '状态'], ticket.units.map(unit => [
      unit.id, unit.title + (unit.substitute ? '（替代）' : ''), unit.bin,
      unitNames[unit.state] + (unit.substitute ? ' · 议定 ' + money(unit.cents) : ''),
    ])),
    dom('p', {}, '已交付 ' + money(totals.settled) + ' · 未交付已结清 ' + money(totals.unpaid)
      + ' · 尚待办理 ' + money(totals.open)),
  );
}

function offerPanel(ticket, shelf) {
  const entry = offerView(ticket, shelf);
  if (!entry) return null;
  return pane(dom('h2', {}, '替代提议 · ' + entry.title),
    paragraph(offerNotes[entry.state], entry.state === 'expired'),
    dom('p', { 'data-offer': 'staff' }, '议定 ' + money(entry.cents)
      + ' · 原件价 ' + money(entry.originalCents) + ' · '
      + (entry.substituteUnit
        ? '替代件 ' + entry.substituteUnit + ' ' + unitNames[entry.substituteState]
        : '替代件尚未登记')
      + ' · 当前可售 ' + entry.available + ' 件'));
}

function review(ticket, signal) {
  const out = dom('div', { 'aria-live': 'polite' });
  const show = action('展开交付复盘', { class: 'secondary' });
  show.addEventListener('click', async () => {
    show.disabled = true;
    out.replaceChildren(paragraph('正在读取交付轨迹…'));
    try {
      const { trace } = await import('./timeline-panel.js');
      if (signal.aborted) return;
      await trace(out, ticket.id, signal);
      if (!signal.aborted) show.remove();
    } catch (error) {
      if (!signal.aborted) out.replaceChildren(paragraph(error.message, true));
      show.disabled = false;
    }
  });
  return pane(dom('h2', {}, '现场复盘'),
    dom('div', { class: 'actions' }, show,
      anchor('下载交接凭据 CSV', '/api/tickets/' + ticket.id + '/proof.csv', 'action secondary')),
    out);
}

function proposing(ticket, context, items) {
  if (ticket.offer || ticket.authority !== 'staff') return null;
  const missing = ticket.units.some(unit => !unit.substitute && unit.state === 'short');
  const open = ticket.units.some(unit => !unit.substitute && ['held', 'moving', 'tray'].includes(unit.state));
  if (!missing || open) return null;
  return offerSetup(ticket, context, items);
}

function needsShelf(ticket) {
  if (ticket.offer) return true;
  if (ticket.authority !== 'staff') return false;
  const missing = ticket.units.some(unit => !unit.substitute && unit.state === 'short');
  const open = ticket.units.some(unit => !unit.substitute && ['held', 'moving', 'tray'].includes(unit.state));
  return missing && !open;
}

export async function show(context) {
  const { id, signal } = context;
  const ticket = await get('tickets/' + id, signal);
  const tag = dom('span', { 'data-revision': ticket.revision },
    badge(ticket.status), ' 版本 ' + ticket.revision + ' · 交接代 ' + ticket.epoch);
  const { items } = needsShelf(ticket)
    ? await get('menu', signal).catch(() => ({ items: [] }))
    : { items: [] };
  if (signal.aborted) return [];
  const shelf = new Map(items.map(item => [item.sku, { ...item }]));
  const form = proposing(ticket, context, items);
  return [
    heading('现场办理', '取货单 ' + id.slice(-8).toUpperCase(), tag),
    staged(ticket), offerPanel(ticket, shelf), controlFor(ticket, context), form, review(ticket, signal),
    anchor('返回待办', '#station'),
  ].filter(Boolean);
}

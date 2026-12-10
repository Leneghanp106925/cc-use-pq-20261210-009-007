import { money, unitNames } from '../fulfillment/catalog.js';
import { action, anchor, badge, dom, heading, pane, paragraph, table } from './parts.js';
import { get, send } from './http.js';

const GUIDE = {
  waiting: '订单已锁定可售数量，等待拣取。',
  working: '请等待实际交付或按提示取货。',
  blocked: '分拣暂停，请等店员核对托盘商品。',
  manual: '店员正按实物处理，保留托盘商品。',
  substituted: '替代已受理，店员正在柜台交付。',
  complete: '商品已交付，清单和金额已确认。',
  partial: '原单已结清，缺货件不计费；替代见上方。',
  empty: '订单没有实际交付，金额为零。',
  cancelled: '未启程订单已撤回，预留已释放。',
};
const PHASE = {
  pending: '待接受', unavailable: '无法办理', accepted: '已受理',
  delivered: '已交付', short: '缺货未交付', withdrawn: '已撤回', expired: '已失效',
};
const DETAIL = {
  pending: '待您接受；替代件实际交到手上才计费，金额可核对。',
  unavailable: o => o.title + ' 现可售 ' + (o.available ?? 0) + ' 件，提议眼下不能办理（可能已被买走）。',
  withdrawn: '店员已撤回该提议，不能接受。',
  expired: '该提议已失效，不能接受。',
  accepted: o => '已受理并锁定一件 ' + o.title + ' 与约定金额，请等待柜台交付；交付前不计费。',
  delivered: o => o.title + ' 已实际交付，按当初同意的 ' + money(o.cents) + ' 结算。',
  short: o => '替代 ' + o.title + ' 确认缺货、未交付，不计费。',
};
const CLOSED_WARN = new Set(['unavailable', 'withdrawn', 'expired', 'short']);

function offerPane(o, onAccept) {
  if (!o) return null;
  const chip = dom('span', { class: 'offer-chip', 'data-offer-state': '' }, PHASE[o.phase] ?? '');
  const quote = dom('p', { class: 'offer-quote' },
    o.originalTitle + ' 已缺货，可换 ' + o.title + '；最多支付 ',
    dom('strong', { 'data-offer-cents': '', 'data-quote-cents': String(o.cents) }, money(o.cents)),
    '（原件价 ' + money(o.originalCents) + '）');
  const detail = typeof DETAIL[o.phase] === 'function' ? DETAIL[o.phase](o) : DETAIL[o.phase];
  const kids = [dom('div', { class: 'offer-head' }, dom('h2', {}, '替代办理'), chip), quote];
  if (detail) kids.push(paragraph(detail, CLOSED_WARN.has(o.phase)));
  if (o.phase === 'pending') {
    const button = action('接受' + o.title + '替代', { 'data-offer-accept': '' });
    button.addEventListener('click', () => onAccept(button));
    kids.push(dom('div', { class: 'actions' }, button));
  }
  return dom('section', { class: 'card offer', 'data-offer-panel': '', 'data-offer-phase': o.phase }, ...kids);
}

function contents(s, onAccept) {
  const t = s.totals;
  const lines = s.lines.map(line => [line.title,
    Object.entries(line.counts).map(([state, n]) => unitNames[state] + ' ' + n + ' 件').join(' · ')]);
  return [
    heading('取货进度', '取货单 ' + s.id.slice(-8).toUpperCase(), badge(s.status)),
    offerPane(s.offer, onAccept),
    pane(paragraph(GUIDE[s.status] ?? GUIDE.working, s.status === 'blocked'),
      table('实际去向', ['商品', '状态'], lines)),
    pane(dom('h2', {}, '办理金额'),
      dom('p', { 'data-total': 'settled' }, '已交付 ' + money(t.settled)),
      dom('p', { 'data-total': 'unpaid' }, '未交付已结清 ' + money(t.unpaid)),
      dom('p', { 'data-total': 'open' }, '尚待办理 ' + money(t.open))),
  ].filter(Boolean);
}

export function show({ id, signal }) {
  const stream = new EventSource('/api/tickets/' + id + '/events');
  signal.addEventListener('abort', () => stream.close(), { once: true });
  const region = dom('div', { class: 'ticket-region' }, paragraph('正在连接本单交付状态…'));
  const alert = dom('div');
  const controls = dom('div', { class: 'actions' });
  let current;
  let busy = false;
  const withdrawal = action('撤回未拣取订单', { class: 'secondary' });

  function render(s) {
    if (s.id !== id) return;
    current = s;
    region.replaceChildren(...contents(s, handleAccept));
    controls.replaceChildren(...[s.status === 'waiting' ? withdrawal : null,
      anchor('返回选购', '#', 'action secondary')].filter(Boolean));
    withdrawal.disabled = busy;
    alert.replaceChildren();
  }

  async function refreshCard() {
    const card = await get('tickets/' + id + '/customer', signal);
    if (!signal.aborted) render(card);
  }

  async function handleAccept(button) {
    if (!current || busy) return;
    busy = true;
    button.disabled = true;
    try {
      await send('tickets/' + id + '/substitute/accept',
        { revision: current.revision, memo: '顾客从原取货链接接受替代报价' });
      await refreshCard();
    } catch (error) {
      if (signal.aborted) return;
      alert.replaceChildren(paragraph(error.message, true));
      try { await refreshCard(); } catch { /* SSE 仍可重连 */ }
    } finally {
      busy = false;
      withdrawal.disabled = stream.readyState !== EventSource.OPEN;
    }
  }

  withdrawal.addEventListener('click', async () => {
    if (!current || busy || stream.readyState !== EventSource.OPEN) return;
    busy = true;
    withdrawal.disabled = true;
    try {
      await send('tickets/' + id + '/cancel', { revision: current.revision, memo: '顾客撤回未拣取订单' });
    } catch (error) {
      if (!signal.aborted) alert.replaceChildren(paragraph(error.message, true));
    } finally {
      busy = false;
      withdrawal.disabled = stream.readyState !== EventSource.OPEN;
    }
  });

  stream.addEventListener('ticket', event => {
    const s = JSON.parse(event.data);
    if (s.id !== id || (current && current.revision > s.revision)) return;
    render(s);
  });
  stream.addEventListener('error', () => {
    withdrawal.disabled = true;
    alert.replaceChildren(paragraph('连接暂不可用，正在重连；此前显示的是上次收到的状态。', true));
  });
  return [region, alert, controls];
}

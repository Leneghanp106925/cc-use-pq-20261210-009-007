import { money, unitNames } from '../fulfillment/catalog.js';
import { action, anchor, badge, dom, heading, pane, paragraph, table } from './parts.js';
import { send } from './http.js';

const guide = {
  waiting: '订单已锁定可售数量，正在等待拣取。',
  working: '请等待实际交付或根据提示取货。',
  blocked: '分拣暂停，请等店员到场并核对已在托盘的商品。',
  manual: '店员正按实物处理，保留已到托盘的商品。',
  complete: '商品已交付，清单和金额已确认。',
  partial: '已按实际取货金额结清，缺货件不计入结算。',
  empty: '订单没有实际交付，确认金额为零。',
  cancelled: '未启程的取货单已撤回，预留商品已释放。',
};

const offerText = {
  pending: '可受理，也可放弃；受理前不占库存。',
  accepted: '已受理，商品交到手上后才计入结算。',
  delivered: '已交付，按议定金额结算。',
  expired: '已失效，无法再受理；原缺货事实保留。',
};

function terms(entry) {
  return '议定 ' + money(entry.cents) + ' · 原件价 ' + money(entry.originalCents)
    + ' · 当前可售 ' + entry.available + ' 件';
}

function offerBlock(snapshot, accept) {
  const entry = snapshot.offer;
  if (!entry) return null;
  // 受理控件的位置始终保留：可受理时是按钮，其余状态是同样高度的说明，
  // 避免状态切换把页脚顶来顶去。
  const settled = { accepted: '等待店员实际交付', delivered: '替代件已交付',
    expired: '提议已失效，无法受理' };
  const control = entry.acceptable
    ? action('接受替代 ' + entry.title,
      { 'data-accept': entry.sku, 'aria-describedby': 'offer-terms', 'data-offer': 'control' })
    : dom('span', { class: 'action secondary', 'data-offer': 'control' }, settled[entry.state]);
  if (entry.acceptable) control.addEventListener('click', event => accept(snapshot, event.currentTarget));
  return pane(dom('h2', {}, '替代提议 · ' + entry.title),
    paragraph(offerText[entry.state], entry.state === 'expired'),
    dom('p', { 'data-offer': 'terms', id: 'offer-terms' }, terms(entry)),
    dom('div', { class: 'actions' }, control));
}

function contents(snapshot, accept) {
  const tally = snapshot.totals;
  const rows = snapshot.lines.map(line => [
    line.title + (line.substitute ? '（替代件）' : ''),
    Object.entries(line.counts).map(([state, count]) => unitNames[state] + ' ' + count + ' 件').join(' · '),
  ]);
  return [
    heading('取货进度', '取货单 ' + snapshot.id.slice(-8).toUpperCase(), badge(snapshot.status)),
    pane(paragraph(guide[snapshot.status], snapshot.status === 'blocked'),
      table('实际去向', ['商品', '状态'], rows)),
    offerBlock(snapshot, accept),
    pane(dom('h2', {}, '办理金额'), dom('p', { 'data-total': 'settled' }, '已交付 ' + money(tally.settled)),
      dom('p', { 'data-total': 'unpaid' }, '未交付已结清 ' + money(tally.unpaid)),
      dom('p', {}, '尚待办理 ' + money(tally.open))),
  ].filter(Boolean);
}

export function show({ id, signal }) {
  const region = dom('div', {}, paragraph('正在连接本单交付状态…'));
  const live = dom('div');
  const alert = dom('div', { 'aria-live': 'assertive' });
  const controls = dom('div', { class: 'actions' });
  const withdrawal = action('撤回未拣取订单', { class: 'secondary' });
  let current;
  let busy = false;
  let stream;

  function attach() {
    stream = new EventSource('/api/tickets/' + id + '/events');
    stream.addEventListener('ticket', process);
    stream.addEventListener('error', () => {
      withdrawal.disabled = true;
      alert.replaceChildren(paragraph('连接暂不可用，正在重连；此前显示的是上次收到的状态。', true));
    });
  }
  function reopen() {
    stream.close();
    attach();
  }
  signal.addEventListener('abort', () => stream?.close(), { once: true });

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

  async function accept(snapshot, control) {
    if (busy || !snapshot.offer?.acceptable) return;
    busy = true;
    control.disabled = true;
    alert.replaceChildren();
    try {
      await send('tickets/' + id + '/accept', {
        revision: snapshot.revision, memo: '顾客接受替代提议', sku: snapshot.offer.sku,
      });
    } catch (error) {
      if (signal.aborted) return;
      // 冲突后重开订阅，由服务端快照决定该提议是否仍可办理。
      reopen();
      alert.replaceChildren(paragraph(error.message, true));
      busy = false;
    }
  }

  function process(event) {
    const snapshot = JSON.parse(event.data);
    if (snapshot.id !== id || (current && current.revision > snapshot.revision)) return;
    if (current && current.revision === snapshot.revision && current.status === snapshot.status) return;
    current = snapshot;
    region.remove();
    live.replaceChildren(...contents(snapshot, accept));
    controls.replaceChildren(...[snapshot.status === 'waiting' ? withdrawal : null,
      anchor('返回选购', '#', 'action secondary')].filter(Boolean));
    withdrawal.disabled = busy;
    alert.replaceChildren();
  }

  attach();
  return [region, live, alert, controls];
}

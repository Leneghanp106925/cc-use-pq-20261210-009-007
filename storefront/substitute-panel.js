import { money, unitNames } from '../fulfillment/catalog.js';
import { action, connectForm, dom, field, pane, paragraph, textField } from './parts.js';
import { get, send } from './http.js';

const subStatusNames = {
  offered: '待顾客接受', accepted: '顾客已受理', withdrawn: '提议已撤回', expired: '提议已失效',
};

function errorInto(box, error, context) {
  const refresh = action('读取当前订单', { class: 'secondary' });
  refresh.addEventListener('click', context.refresh);
  box.replaceChildren(paragraph(error.message, true), refresh);
}

function proposeForm(ticket, context, shortUnits) {
  const box = dom('div', { class: 'offer-feedback', 'aria-live': 'polite' });
  const original = shortUnits[0];
  const unitSelect = dom('select', { name: 'originalUnit' },
    shortUnits.map(unit => dom('option', { value: unit.id },
      unit.title + ' · ' + unit.id + ' · 原价 ' + money(unit.cents))));
  const skuSelect = dom('select', { name: 'sku' },
    dom('option', { value: '' }, '正在读取商品…'));
  const quote = dom('input', { name: 'quoteYuan', type: 'number', inputmode: 'decimal',
    min: '0.01', step: '0.01', max: (original.cents / 100).toFixed(2),
    value: (original.cents / 100).toFixed(2), required: true });
  const memo = textField('memo');
  const commit = action('提出替代报价', { type: 'submit' });
  const form = dom('form', {}, dom('div', { class: 'form' },
    field('替代缺货件', unitSelect),
    field('替代商品', skuSelect),
    field('替代价（元，不超过原件价）', quote),
    field('报价凭据', memo)),
    dom('div', { class: 'actions' }, commit), box);

  get('menu', context.signal).then(({ items }) => {
    if (context.signal.aborted) return;
    skuSelect.replaceChildren(...items.map(item => dom('option', {
      value: item.sku, disabled: item.available < 1,
    }, item.title + ' · ' + money(item.cents) + ' · 可售 ' + item.available + ' 件'
      + (item.available < 1 ? '（已售罄）' : ''))));
    const preferred = items.find(item => item.sku === 'S02' && item.available >= 1)
      ?? items.find(item => item.available >= 1);
    if (preferred) skuSelect.value = preferred.sku;
  }).catch(error => {
    if (context.signal.aborted) return;
    skuSelect.replaceChildren(dom('option', { value: '' }, '商品列表读取失败'));
    errorInto(box, error, context);
  });

  connectForm(form, commit, async data => {
    try {
      const cents = Math.round(Number(data.get('quoteYuan')) * 100);
      await send('tickets/' + ticket.id + '/substitute', {
        revision: ticket.revision,
        originalUnit: data.get('originalUnit'),
        sku: data.get('sku'),
        cents,
        memo: data.get('memo'),
      });
      await context.refresh();
    } catch (error) {
      if (!context.signal.aborted) errorInto(box, error, context);
    }
  });
  return pane(dom('h2', {}, '提出一次替代'),
    paragraph('原件保持“缺货未交付”事实；报价不锁定替代库存，顾客在原取货链接看到的金额就是受理后最多支付的金额。'),
    form);
}

function existingOffer(ticket, context) {
  const sub = ticket.substitution;
  const box = dom('div', { class: 'offer-feedback', 'aria-live': 'polite' });
  const originalUnit = ticket.units.find(unit => unit.id === sub.originalUnit);
  const linked = sub.unitId ? ticket.units.find(unit => unit.id === sub.unitId) : null;
  const children = [
    dom('p', {}, '状态：', dom('strong', { 'data-staff-offer-status': sub.status },
      subStatusNames[sub.status] ?? sub.status)),
    dom('p', {}, '替代：' + sub.originalUnit + '（' + (originalUnit?.title ?? '') + '） → ' + sub.title + '（' + sub.sku + '）'),
    dom('p', {}, '约定替代金额：', dom('strong', { 'data-staff-quote': String(sub.cents) }, money(sub.cents)),
      ' · 原件价 ' + money(originalUnit?.cents ?? sub.cents)),
  ];
  if (linked) {
    children.push(dom('p', {}, '替代件 ' + linked.id + ' 当前状态：' + unitNames[linked.state]
      + '；实际交付后按约定金额计入结算。'));
  }

  if (sub.status === 'offered') {
    const stockLine = dom('p', { 'data-staff-available': 'loading' }, sub.title + ' 当前可售读取中…');
    children.push(stockLine);
    get('menu', context.signal).then(({ items }) => {
      if (context.signal.aborted) return;
      const item = items.find(row => row.sku === sub.sku);
      const available = item?.available ?? 0;
      stockLine.setAttribute('data-staff-available', String(available));
      stockLine.textContent = sub.title + ' 当前可售 ' + available + ' 件'
        + (available < 1 ? '：库存已被其他选购占用，顾客端将无法接受。' : '。');
    }).catch(() => { stockLine.textContent = '替代库存读取失败，请刷新核对。'; });

    const memo = textField('withdrawMemo');
    const withdraw = action('撤回替代提议', { type: 'submit', class: 'secondary' });
    const form = dom('form', {}, dom('div', { class: 'form' }, field('撤回凭据', memo)),
      dom('div', { class: 'actions' }, withdraw), box);
    connectForm(form, withdraw, async data => {
      try {
        await send('tickets/' + ticket.id + '/substitute/withdraw',
          { revision: ticket.revision, memo: data.get('withdrawMemo') });
        await context.refresh();
      } catch (error) {
        if (!context.signal.aborted) errorInto(box, error, context);
      }
    });
    children.push(form);
  } else if (sub.status === 'accepted') {
    children.push(paragraph('顾客已成功受理：请在下方“人工实物核对”中对替代件登记放入托盘与人工交付；只有实际交付才计入结算。'));
  } else {
    children.push(paragraph('该提议已终结，顾客原链接会显示相应的不可办理说明；原单金额按实际交付件结清。',
      sub.status !== 'withdrawn'));
    children.push(box);
  }
  return pane(dom('h2', {}, '替代报价'), ...children);
}

export function substitutionPanel(ticket, context) {
  const sub = ticket.substitution;
  if (sub) return existingOffer(ticket, context);
  const shortUnits = ticket.units.filter(unit => unit.state === 'short');
  if (!shortUnits.length || !['partial', 'empty'].includes(ticket.status)) return null;
  return proposeForm(ticket, context, shortUnits);
}

import { action, connectForm, dom, field, list, money, pane, paragraph, textField } from './parts.js';
import { send } from './http.js';

const deviceRules = [
  ['arm', '开始拣取', ['held']],
  ['pick', '登记进入托盘', ['moving']],
  ['collect', '登记设备交付', ['tray']],
  ['jam', '登记拣取暂停', ['moving']],
];
const manualRules = [
  ['stage', '登记人工放入托盘', ['held', 'moving']],
  ['hand', '登记人工交付', ['tray']],
  ['short', '确认货架缺失', ['held', 'moving']],
];

function available(ticket, rules) {
  return rules.map(([key, label, states]) => [key, label,
    ticket.units.filter(unit => states.includes(unit.state) && (key !== 'arm' || !ticket.active))])
    .filter(([, , units]) => units.length);
}

const substitutable = (unit, key) => !unit.substitute || !['arm', 'short'].includes(key);

async function write(ticket, context, path, payload, feedback) {
  try {
    await send('tickets/' + ticket.id + '/' + path, payload);
    if (!context.signal.aborted) await context.refresh();
  } catch (error) {
    if (context.signal.aborted) return;
    const refresh = action('读取当前订单', { class: 'secondary' });
    refresh.addEventListener('click', context.refresh);
    feedback.replaceChildren(paragraph(error.message, true), refresh);
  }
}

function transfer(ticket, context, manual) {
  const entries = available(ticket, manual ? manualRules : deviceRules);
  const kind = list('kind', entries.map(([key, label]) => [key, label]));
  const unit = list('unit', []);
  const memo = textField('memo');
  const commit = action(manual ? '保存人工处理' : '发送设备回执', { type: 'submit' });
  const feedback = dom('div', { 'aria-live': 'polite' });
  const form = dom('form', {}, dom('div', { class: 'form' },
    field('现场动作', kind), field('商品单位', unit), field('现场凭据', memo)), commit, feedback);
  function selectUnits() {
    const key = kind.value || entries[0]?.[0];
    const rows = entries.find(([entry]) => entry === key)?.[2] ?? [];
    // 替代件沿用同一份人工凭据，但不进入设备流程或缺货确认。
    unit.replaceChildren(...rows.filter(item => substitutable(item, key)).map(item => dom('option',
      { value: item.id }, item.title + ' · ' + item.id + (item.substitute ? '（替代件）' : ''))));
  }
  selectUnits();
  kind.addEventListener('change', selectUnits);
  connectForm(form, commit, values => {
    const body = { kind: values.get('kind'), unit: values.get('unit'), memo: values.get('memo') };
    const version = manual ? { revision: ticket.revision } : { seq: ticket.lastSeq + 1, epoch: ticket.epoch };
    return write(ticket, context, manual ? 'manual' : 'frame', { ...body, ...version }, feedback);
  });
  return pane(dom('h2', {}, manual ? '人工实物核对' : '设备回执模拟'),
    !manual && dom('p', {}, '下一设备序号 ' + (ticket.lastSeq + 1) + ' · 代次 ' + ticket.epoch),
    form);
}

function takeover(ticket, context) {
  const reason = textField('memo');
  const confirm = action('确认人工接管', { type: 'submit' });
  const feedback = dom('div', { 'aria-live': 'polite' });
  const form = dom('form', {}, field('接管凭据', reason), dom('div', { class: 'actions' }, confirm), feedback);
  connectForm(form, confirm, values => write(ticket, context, 'take',
    { revision: ticket.revision, memo: values.get('memo') }, feedback));
  return pane(dom('h2', {}, '接管待处理实物'),
    paragraph('设备报告 ' + ticket.reason + '。接管后只保留已登记的实物去向。', true), form);
}

function offerSetup(ticket, context, items) {
  const missing = ticket.units.filter(unit => !unit.substitute && unit.state === 'short');
  if (!missing.length) return null;
  const open = ticket.units.some(unit => !unit.substitute && ['held', 'moving', 'tray'].includes(unit.state));
  if (open) return null;
  const category = items.find(item => item.sku === missing[0].sku)?.category;
  const candidates = items.filter(item => item.available > 0
    && !missing.some(unit => unit.sku === item.sku))
    .sort((left, right) => (left.category === category ? 0 : 1) - (right.category === category ? 0 : 1));
  if (!candidates.length) return null;
  const unit = list('unit', missing.map(entry => [entry.id, entry.title + ' · ' + entry.id]));
  const sku = list('sku', candidates.map(item => [item.sku,
    item.title + ' · ' + money(item.cents) + ' · 可售 ' + item.available]));
  const cents = dom('input', { name: 'cents', type: 'number', min: 1, required: true,
    value: missing[0].cents, max: missing[0].cents });
  const name = dom('span', { 'data-copy': 'money' },
    '最多可收 ' + money(missing[0].cents) + ' · 受理前不占库存');
  const memo = textField('memo');
  const commit = action('提出替代提议', { type: 'submit' });
  const feedback = dom('div', { 'aria-live': 'polite' });
  const form = dom('form', {}, dom('div', { class: 'form' },
    field('缺货原件', unit), field('替代商品', sku), field('议定金额（分）', cents), field('现场凭据', memo)),
  name, dom('div', { class: 'actions' }, commit), feedback);
  function selected() {
    const record = missing.find(entry => entry.id === unit.value);
    const item = candidates.find(entry => entry.sku === sku.value);
    if (!record) return;
    cents.max = String(record.cents);
    if (Number(cents.value) > record.cents) cents.value = String(record.cents);
    name.textContent = '最多可收 ' + money(record.cents) + ' · ' + item.title
      + ' 可售 ' + item.available + ' 件，受理前不占库存';
  }
  unit.addEventListener('change', selected);
  sku.addEventListener('change', selected);
  selected();
  connectForm(form, commit, values => write(ticket, context, 'offer', {
    revision: ticket.revision, unit: values.get('unit'), sku: values.get('sku'),
    cents: Number(values.get('cents')), memo: values.get('memo'),
  }, feedback));
  return pane(dom('h2', {}, '提出一次替代'), form);
}

export function controlFor(ticket, context) {
  if (ticket.status === 'blocked') return takeover(ticket, context);
  if (ticket.status === 'manual') return transfer(ticket, context, true);
  if (['waiting', 'working'].includes(ticket.status)) return transfer(ticket, context, false);
  return null;
}

export { offerSetup };

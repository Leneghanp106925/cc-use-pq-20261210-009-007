import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { serveCounter } from '../network/start.js';
import { startingCatalog } from '../fulfillment/catalog.js';
import { audience, launch } from './chromium.js';
import { pageAt, transition, acceptHandover } from './commands.js';
import { bundle } from './build.js';

const KIB = 1024;
const BUDGET = 15 * KIB;
const CLS_LIMIT = 0.10;

function barCatalog(barStock) {
  const catalog = startingCatalog();
  catalog.find(item => item.sku === 'S02').stock = barStock;
  return catalog;
}

async function startServer(mode, catalog) {
  let time = Date.UTC(2028, 3, 3, 10);
  const server = serveCounter({
    root: resolve('dist', mode), catalog,
    clock: () => new Date((time += 4330)).toISOString(),
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return {
    base: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(done => { server.closeAllConnections(); server.close(done); }),
  };
}

async function api(base, path, body, key) {
  const response = await fetch(base + '/api/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Counter-Request': key },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

async function apiGet(base, path) {
  const response = await fetch(base + '/api/' + path);
  return { status: response.status, data: await response.json() };
}

const shortPath = path => path.replace(/D-[0-9a-f-]{36}/g, 'D-<ticket>');

function budgetGate(phase) {
  const scriptEncoded = phase.scripts.encodedBytes;
  const scriptTransfer = phase.scripts.transferBytes;
  const businessEncoded = phase.business.encodedBytes;
  const businessTransfer = phase.business.transferBytes;
  const liveData = phase.live.dataBytes;
  const totalBody = scriptEncoded + businessEncoded + liveData;
  const totalWire = scriptTransfer + businessTransfer + liveData;
  return {
    name: phase.name,
    scriptEncoded, scriptTransfer, businessEncoded, businessTransfer, liveData,
    totalBody, totalWire,
    bodyKiB: Math.round(totalBody / KIB * 1000) / 1000,
    wireKiB: Math.round(totalWire / KIB * 1000) / 1000,
    bodyPass: totalBody <= BUDGET,
    wirePass: totalWire <= BUDGET,
    cls: phase.layoutShift,
    clsPass: phase.layoutShift <= CLS_LIMIT,
    scrollOverflow: phase.scrollOverflow,
    notifications: phase.live.notifications,
    scriptPaths: phase.scripts.items.map(row => row.path),
    businessPaths: phase.business.items.map(row => shortPath(row.path) + row.query),
    requests: phase.business.items.map(row => ({
      path: shortPath(row.path) + row.query, body: row.body, transfer: row.transfer, elapsed: row.elapsed,
    })),
  };
}

async function buyBar(page, label = '谷物棒数量') {
  await page.getByLabel(label, { exact: true }).fill('1');
  await page.getByRole('button', { name: '提交取货单' }).click();
  await pageAt(page, '取货进度');
  return page.url().split('/').at(-1);
}

// 建单（API）-> 店员浏览器逐件结清苏打/米饼 -> 店员在原单提出 S02 替代报价。
async function setupQuotedCase(browser, mode, { barStock, quoteYuan = '4.90', memo }) {
  const origin = await startServer(mode, barCatalog(barStock));
  const employee = await audience(browser, false);
  const desk = employee.page;
  const seeded = await api(origin.base, 'tickets',
    { lines: [{ sku: 'T01', quantity: 1 }, { sku: 'S01', quantity: 1 }] }, 'seed-' + mode + '-' + barStock);
  assert.equal(seeded.status, 201);
  const id = seeded.data.id;

  await employee.observe('店员打开原单并结清苏打与米饼缺货', async () => {
    await desk.goto(origin.base + '/#job/' + id);
    await pageAt(desk, '现场办理');
    await transition(desk, 'arm', 'T01-1', '启动苏打拣取', 2);
    await transition(desk, 'pick', 'T01-1', '苏打进入托盘', 3);
    await transition(desk, 'arm', 'S01-1', '启动米饼拣取', 4);
    await transition(desk, 'jam', 'S01-1', '出料传感器未确认', 5);
    await acceptHandover(desk);
    await transition(desk, 'hand', 'T01-1', '当面交付苏打', 7, true);
    await transition(desk, 'short', 'S01-1', '确认货架确无米饼', 8, true);
  }, true);

  await employee.observe('店员提出替代报价（报价请求与布局）', async () => {
    await desk.locator('select[name=sku] option[value=S02]').waitFor({ state: 'attached' });
    await desk.getByLabel('替代缺货件', { exact: true }).selectOption('S01-1');
    await desk.getByLabel('替代商品', { exact: true }).selectOption('S02');
    await desk.getByLabel('替代价（元，不超过原件价）', { exact: true }).fill(quoteYuan);
    await desk.getByLabel('报价凭据', { exact: true }).fill(memo ?? '米饼缺货，顾客愿意用谷物棒替代');
    await desk.getByRole('button', { name: '提出替代报价' }).click();
    await desk.locator('[data-staff-offer-status="offered"]').waitFor();
    await desk.locator('[data-revision="9"]').waitFor();
    await desk.locator('[data-staff-available="' + barStock + '"]').waitFor();
  });

  return { origin, employee, desk, id };
}

async function coldOpenOffer(shopper, base, id, phase) {
  const kiosk = shopper.page;
  await shopper.observe('窄屏冷开待处理替代单并判断能否接受', async () => {
    await kiosk.goto(base + '/#ticket/' + id);
    await kiosk.locator('[data-offer-panel][data-offer-phase="' + phase + '"]').waitFor();
    await kiosk.locator('[data-offer-cents]').first().waitFor();
    const acceptCount = await kiosk.getByRole('button', { name: /接受.*替代/ }).count();
    if (phase === 'pending') {
      assert.equal(acceptCount, 1);
      await kiosk.getByRole('button', { name: /接受.*替代/ }).first().waitFor({ state: 'visible' });
    } else {
      assert.equal(acceptCount, 0);
      const text = await kiosk.locator('[data-offer-panel]').innerText();
      assert.match(text, /无法办理|已失效|已撤回|缺货/);
    }
  }, true);
}

async function reconcile(origin, id, rivalId) {
  const d1 = await apiGet(origin.base, 'tickets/' + id + '/customer');
  const inventory = await apiGet(origin.base, 'inventory');
  const menu = await apiGet(origin.base, 'menu');
  const rival = rivalId ? await apiGet(origin.base, 'tickets/' + rivalId + '/customer') : null;
  const bar = inventory.data.rows.find(row => row.sku === 'S02');
  const menuBar = menu.data.items.find(item => item.sku === 'S02');
  assert.equal(d1.status, 200);
  return { d1: d1.data, bar, menuBar, rival: rival?.data ?? null };
}

function phaseOf(report, fragment) {
  return report.phases.find(phase => phase.name.includes(fragment));
}

async function runHappy(browser, mode, { uiCompetitor }) {
  const setup = await setupQuotedCase(browser, mode, { barStock: 2 });
  const { origin, employee, desk, id } = setup;
  const shopper = await audience(browser, true);
  const kiosk = shopper.page;
  await coldOpenOffer(shopper, origin.base, id, 'pending');

  await shopper.observe('顾客确认接受替代（确认请求与布局）', async () => {
    const postResponse = kiosk.waitForResponse(response =>
      response.url().includes('/substitute/accept'));
    const cardResponse = kiosk.waitForResponse(response =>
      response.url().includes('/customer'));
    await kiosk.getByRole('button', { name: '接受谷物棒替代' }).click();
    const post = await postResponse;
    assert.equal(post.status(), 200);
    await cardResponse;
    await kiosk.locator('[data-offer-panel][data-offer-phase="accepted"]').waitFor();
    assert.match(await kiosk.locator('[data-offer-panel]').innerText(), /已受理/);
  });

  await employee.observe('店员交付已受理的替代件', async () => {
    await desk.reload();
    await pageAt(desk, '现场办理');
    await desk.locator('[data-revision="10"]').waitFor();
    await desk.locator('[data-staff-offer-status="accepted"]').waitFor();
    await transition(desk, 'stage', 'S02-R1', '谷物棒放入托盘', 11, true);
    await transition(desk, 'hand', 'S02-R1', '当面交付谷物棒', 12, true);
    await kiosk.locator('[data-offer-panel][data-offer-phase="delivered"]').waitFor();
    assert.equal(await kiosk.locator('[data-total=settled]').textContent(), '已交付 ¥11.40');
    assert.equal(await kiosk.locator('[data-offer-cents]').textContent(), '¥4.90');
    assert.match(await kiosk.locator('[data-offer-panel]').innerText(), /已交付/);
  });

  let rivalId = null;
  let buyerErrors = [];
  if (uiCompetitor) {
    const buyer = await audience(browser, true);
    rivalId = await buyer.observe('另一位顾客从选购入口购买同款谷物棒', async () => {
      await buyer.page.goto(origin.base);
      await pageAt(buyer.page, '当前可选商品');
      return buyBar(buyer.page);
    });
    const buyerReport = await buyer.end();
    buyerErrors = buyerReport.errors;
    await buyer.close();
  } else {
    const rival = await api(origin.base, 'tickets',
      { lines: [{ sku: 'S02', quantity: 1 }] }, 'single-rival-' + mode);
    assert.equal(rival.status, 201);
    rivalId = rival.data.id;
  }

  const rec = await reconcile(origin, id, rivalId);
  assert.deepEqual(rec.d1.totals, {
    ordered: 1630, settled: 1140, unpaid: 490, open: 0, tray: 0, collected: 2,
  });
  assert.equal(rec.d1.offer.phase, 'delivered');
  assert.equal(rec.d1.offer.cents, 490);
  // 货架恒等式：2 根 = 已交付原单替代 1 + 另一笔预留 1 + 货架 0。
  assert.equal(rec.bar.onShelf + rec.bar.tray + rec.bar.delivered + rec.bar.missing, 2);
  assert.equal(rec.bar.delivered, 1);
  assert.equal(rec.bar.reserved, 1);
  assert.equal(rec.bar.available, 0);
  assert.equal(rec.menuBar.available, rec.bar.available);
  assert.equal(rec.rival.totals.open, 750);
  assert.equal(rec.rival.status, 'waiting');

  const client = await shopper.end();
  const staff = await employee.end();
  await Promise.all([shopper.close(), employee.close()]);
  await origin.close();

  const coldPhase = phaseOf(client, '冷开待处理替代单');
  const acceptPhase = phaseOf(client, '确认接受替代');
  const quotePhase = phaseOf(staff, '提出替代报价');
  const deliverPhase = phaseOf(staff, '交付已受理');
  return {
    mode,
    gate: budgetGate(coldPhase),
    quote: { layoutShift: quotePhase.layoutShift, requests: quotePhase.business.items.map(row => ({
      path: shortPath(row.path) + row.query, body: row.body, transfer: row.transfer })) },
    confirm: { layoutShift: acceptPhase.layoutShift, requests: acceptPhase.business.items.map(row => ({
      path: shortPath(row.path) + row.query, body: row.body, transfer: row.transfer })) },
    deliveryLayoutShift: deliverPhase.layoutShift,
    errors: [...client.errors, ...staff.errors, ...buyerErrors],
    outcome: {
      d1: { status: rec.d1.status, totals: rec.d1.totals, offer: { phase: rec.d1.offer.phase, cents: rec.d1.offer.cents } },
      bar: { onShelf: rec.bar.onShelf, reserved: rec.bar.reserved, available: rec.bar.available, tray: rec.bar.tray, delivered: rec.bar.delivered, missing: rec.bar.missing },
      rival: { status: rec.rival.status, totals: rec.rival.totals },
    },
  };
}

async function runContention(browser) {
  const setup = await setupQuotedCase(browser, 'split', { barStock: 1 });
  const { origin, employee, id } = setup;

  // 提议仍待接受时，另一位顾客买走唯一一根谷物棒。
  const buyer = await audience(browser, true);
  const rivalId = await buyer.observe('竞争顾客买走最后一根谷物棒', async () => {
    await buyer.page.goto(origin.base);
    await pageAt(buyer.page, '当前可选商品');
    return buyBar(buyer.page);
  });
  const buyerReport = await buyer.end();
  await buyer.close();

  const shopper = await audience(browser, true);
  await coldOpenOffer(shopper, origin.base, id, 'unavailable');

  // 顾客仍尝试受理：服务端原子拒绝，不产生承诺件。
  const late = await api(origin.base, 'tickets/' + id + '/substitute/accept',
    { revision: 9 }, 'late-accept-' + Date.now());
  assert.equal(late.status, 409);
  assert.equal(late.data.code, 'sub_stock');

  const rec = await reconcile(origin, id, rivalId);
  assert.equal(rec.d1.offer.phase, 'unavailable');
  assert.equal(rec.d1.offer.canAccept, false);
  assert.equal(rec.d1.offer.available, 0);
  assert.deepEqual(rec.d1.totals, {
    ordered: 1140, settled: 650, unpaid: 490, open: 0, tray: 0, collected: 1,
  });
  assert.equal(rec.d1.lines.some(line => line.sku === 'S02'), false);
  assert.equal(rec.bar.reserved, 1);
  assert.equal(rec.bar.delivered, 0);
  assert.equal(rec.bar.available, 0);
  assert.equal(rec.rival.totals.open, 750);

  const client = await shopper.end();
  const staff = await employee.end();
  await Promise.all([shopper.close(), employee.close()]);
  await origin.close();
  const coldPhase = phaseOf(client, '冷开待处理替代单');
  return {
    gate: budgetGate(coldPhase),
    errors: [...client.errors, ...staff.errors, ...buyerReport.errors],
    outcome: {
      d1: { status: rec.d1.status, totals: rec.d1.totals, offer: rec.d1.offer },
      bar: rec.bar,
      rival: { status: rec.rival.status, totals: rec.rival.totals },
      lateAccept: { status: late.status, code: late.data.code },
    },
  };
}

await bundle(resolve('dist'));
const browser = await launch();
const report = {
  chromium: browser.version(),
  mobile: { dimensions: [390, 844], latencyMs: 70, downloadBps: 585000, uploadBps: 200000, cpuRate: 3 },
  budgetLimitKiB: 15, clsLimit: CLS_LIMIT,
};
const failures = [];
try {
  const split = await runHappy(browser, 'split', { uiCompetitor: true });
  report.splitHappy = split;
  if (!split.gate.bodyPass) failures.push('冷开阶段脚本+业务+实时消息(body口径) ' + split.gate.totalBody + ' > ' + BUDGET);
  if (!split.gate.wirePass) failures.push('冷开阶段脚本+业务+实时消息(wire口径) ' + split.gate.totalWire + ' > ' + BUDGET);
  if (!split.gate.clsPass) failures.push('冷开阶段 CLS ' + split.gate.cls + ' > ' + CLS_LIMIT);
  if (split.gate.scrollOverflow) failures.push('冷开阶段出现横向溢出');
  if (split.errors.length) failures.push('split happy 浏览器错误: ' + split.errors.join(' | '));

  const single = await runHappy(browser, 'single', { uiCompetitor: false });
  report.singleHappy = { mode: single.mode, gate: single.gate, outcome: single.outcome, errors: single.errors };
  if (single.errors.length) failures.push('single happy 浏览器错误: ' + single.errors.join(' | '));
  assert.deepEqual(split.outcome, single.outcome, '两种构建对同一替代业务的结清结果不一致');

  const contention = await runContention(browser);
  report.contention = contention;
  if (contention.errors.length) failures.push('contention 浏览器错误: ' + contention.errors.join(' | '));
  if (!contention.gate.clsPass) failures.push('竞争售罄冷开 CLS ' + contention.gate.cls + ' > ' + CLS_LIMIT);
} finally {
  await browser.close();
}

report.failures = failures;
console.log(JSON.stringify(report, null, 2));
if (failures.length) {
  console.error('\n替代验收未通过:\n - ' + failures.join('\n - '));
  process.exitCode = 1;
} else {
  console.log('\n替代验收通过：15 KiB 预算、CLS、报价/确认请求布局、竞争库存与原单结清核对全部一致。');
}

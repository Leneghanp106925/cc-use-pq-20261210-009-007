import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { serveCounter } from '../network/start.js';
import { audience, launch } from './chromium.js';
import {
  acceptHandover, acceptOffer, buy, buyGrain, inspect, oldFrame, pageAt, propose,
  readOffer, transition, viewStatus,
} from './commands.js';

const budget = { bytes: 15 * 1024, cls: 0.10 };

// 仅改 hash 不会重新加载页面；切到空白页再打开，确保读到服务端当前状态。
async function fresh(page, url) {
  await page.goto('about:blank');
  await page.goto(url);
  await pageAt(page, '当前可选商品');
}

async function start(mode) {
  let time = Date.UTC(2028, 3, 3, 10);
  const server = serveCounter({
    root: resolve('dist', mode), clock: () => new Date(time += 4330).toISOString(),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    base: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }),
  };
}

// 主单：苏打交付、米饼缺货后由店员提出一次谷物棒替代，顾客受理并实际领取。
async function primary(origin, shopper, employee, peer, seen) {
  const desk = employee.page;
  const kiosk = shopper.page;
  await shopper.observe('窄屏冷开菜单', async () => {
    await kiosk.goto(origin.base);
    await pageAt(kiosk, '当前可选商品');
    assert.equal(await kiosk.locator('input[type=number]').count(), 8);
  }, true);
  const id = await shopper.observe('提交订单和订阅', () => buy(kiosk));
  seen.push('waiting');
  await employee.observe('店员打开实物办理', async () => {
    await desk.goto(origin.base + '/#station');
    await pageAt(desk, '店员工作台');
    await desk.getByRole('link', { name: '现场办理' }).click();
    await pageAt(desk, '现场办理');
  }, true);
  await shopper.observe('等待设备交付状态', () => employee.observe('模拟逐件拣取后中断', async () => {
    await transition(desk, 'arm', 'T01-1', '启动苏打拣取', 2);
    await transition(desk, 'pick', 'T01-1', '苏打进入托盘', 3);
    await transition(desk, 'arm', 'S01-1', '启动米饼拣取', 4);
    await transition(desk, 'jam', 'S01-1', '出料传感器未确认', 5);
    await viewStatus(kiosk, 'blocked');
  }));
  seen.push('blocked');
  await shopper.observe('接管后的实物状态', () => employee.observe('接管并拒绝迟到回执', async () => {
    await acceptHandover(desk);
    await viewStatus(kiosk, 'manual');
    await oldFrame(desk, id);
    const units = desk.getByRole('table', { name: '实物去向' });
    assert.match(await units.getByRole('row').filter({ hasText: 'T01-1' }).innerText(), /在交付托盘/);
    assert.match(await units.getByRole('row').filter({ hasText: 'S01-1' }).innerText(), /正在拣取/);
  }));
  seen.push('manual');
  const settlement = await shopper.observe('收取部分商品后结清', () => employee.observe('人工逐件结清', async () => {
    await transition(desk, 'hand', 'T01-1', '当面交付苏打', 7, true);
    await transition(desk, 'short', 'S01-1', '确认货架确无该件', 8, true);
    await viewStatus(kiosk, 'partial');
    const paid = await kiosk.locator('[data-total=settled]').textContent();
    const excluded = await kiosk.locator('[data-total=unpaid]').textContent();
    assert.equal(paid, '已交付 ¥6.50');
    assert.equal(excluded, '未交付已结清 ¥4.90');
    assert.equal(await kiosk.getByRole('button', { name: /^接受替代/ }).count(), 0);
    return { paid, excluded, goods: await kiosk.getByRole('table', { name: '实际去向' }).innerText() };
  }));
  seen.push('partial');

  const proposal = await employee.observe('提出一次替代', async () => {
    await propose(desk, 'S01-1', 'S02', 450, '米饼缺货改谷物棒', 9);
    assert.match(await desk.locator('main').innerText(), /已提出，等待顾客在原取货链接受理/);
    assert.match(await desk.locator('main').innerText(), /替代件尚未登记/);
    assert.match(await desk.locator('main').innerText(), /原件价 ¥4.90/);
    assert.doesNotMatch(await desk.locator('main').innerText(), /谷物棒（替代）/);
    return await desk.getByRole('table', { name: '实物去向' }).innerText();
  });
  const pending = await shopper.observe('顾客判断提议能否受理', async () => {
    // 从冷状态直接打开原取货链接，只加载本单所需的脚本与本单状态。
    await kiosk.goto('about:blank');
    await kiosk.goto(origin.base + '/#ticket/' + id, { waitUntil: 'commit' });
    await kiosk.waitForLoadState('load');
    await viewStatus(kiosk, 'partial');
    await kiosk.getByRole('heading', { name: '替代提议 · 谷物棒', exact: false }).waitFor();
    const terms = await kiosk.locator('[data-offer=terms]').innerText();
    assert.match(terms, /议定 ¥4.50/);
    assert.match(terms, /原件价 ¥4.90/);
    assert.match(terms, /当前可售 8 件/);
    assert.equal(await kiosk.getByRole('button', { name: /^接受替代/ }).count(), 1);
    return readOffer(kiosk);
  }, true);
  seen.push('offer-pending');
  // 先由另一位顾客买走全部可售谷物棒，原链接必须讲清不能再受理。
  const depleted = await employee.observe('另一位顾客买走全部谷物棒', async () => {
    await fresh(peer.page, origin.base + '/#');
    assert.match(await peer.page.locator('.tile').filter({ hasText: '谷物棒' }).innerText(), /可选 8 件/);
    await buyGrain(peer.page, 6);
    const first = peer.page.url().split('/').at(-1);
    await fresh(peer.page, origin.base + '/#');
    assert.match(await peer.page.locator('.tile').filter({ hasText: '谷物棒' }).innerText(), /可选 2 件/);
    await buyGrain(peer.page, 2);
    const second = peer.page.url().split('/').at(-1);
    await fresh(peer.page, origin.base + '/#');
    assert.match(await peer.page.locator('.tile').filter({ hasText: '谷物棒' }).innerText(), /可选 0 件/);
    return { first, second };
  }, true);
  const expired = await shopper.observe('售罄后原链接判断', async () => {
    // 原链接仍停留在旧快照；重载后由服务端重新判定该提议已失效。
    await kiosk.reload();
    await viewStatus(kiosk, 'partial');
    await kiosk.getByText('已失效，无法再受理；原缺货事实保留。').waitFor();
    assert.match(await kiosk.locator('[data-offer=terms]').innerText(), /当前可售 0 件/);
    assert.equal(await kiosk.getByRole('button', { name: /^接受替代/ }).count(), 0);
    return readOffer(kiosk);
  }, true);
  assert.equal(expired.settled, '已交付 ¥6.50');
  seen.push('offer-expired');
  const recovered = await shopper.observe('撤回竞争单后重新可受理', async () => {
    // 竞争顾客在自己的原单上撤回未拣取的两单，撤回后库存应重新可售。
    for (const ticket of [depleted.first, depleted.second]) {
      await peer.page.goto(origin.base + '/#ticket/' + ticket);
      await pageAt(peer.page, '取货进度');
      await peer.page.getByRole('button', { name: '撤回未拣取订单' }).click();
      await viewStatus(peer.page, 'cancelled');
    }
    await kiosk.reload();
    await viewStatus(kiosk, 'partial');
    await kiosk.getByRole('button', { name: /^接受替代/ }).waitFor();
    assert.match(await kiosk.locator('[data-offer=terms]').innerText(), /当前可售 8 件/);
    return readOffer(kiosk);
  }, true);
  seen.push('offer-recovered');
  const accepted = await shopper.observe('顾客受理替代', async () => {
    await acceptOffer(kiosk);
    await kiosk.getByRole('button', { name: /^接受替代/ }).waitFor({ state: 'detached' });
    assert.match(await kiosk.getByText(/^尚待办理/).innerText(), /¥4.50/);
    assert.equal(await kiosk.locator('[data-total=settled]').textContent(), '已交付 ¥6.50');
    const lines = await kiosk.getByRole('table', { name: '实际去向' }).innerText();
    return { ...(await readOffer(kiosk)), lines };
  }, true);
  assert.match(accepted.lines, /谷物棒（替代件）\s*待拣取 1 件/);
  assert.match(accepted.lines, /海盐米饼\s*缺货未交付 1 件/);
  seen.push('offer-accepted');

  await employee.observe('店员看到受理并交付替代', async () => {
    await desk.getByRole('heading', { name: /现场办理/ }).waitFor();
    // 店员刷新后沿用最新版本，替代流程从服务端快照继续。
    await desk.reload();
    await pageAt(desk, '现场办理');
    await desk.getByRole('heading', { name: '人工实物核对', exact: true }).waitFor();
    assert.match(await desk.locator('main').innerText(), /顾客已受理，替代商品已预留/);
    assert.match(await desk.locator('main').innerText(), /谷物棒（替代）/);
    assert.match(await desk.locator('main').innerText(), /议定 ¥4.50/);
    await transition(desk, 'stage', 'S02-S01-1-ALT', '替代谷物棒放入托盘', 11, true);
    await viewStatus(kiosk, 'manual');
    assert.equal(await kiosk.locator('[data-total=settled]').textContent(), '已交付 ¥6.50');
    await transition(desk, 'hand', 'S02-S01-1-ALT', '把谷物棒交给顾客', 12, true);
    await viewStatus(kiosk, 'partial');
    await kiosk.getByText('已交付，按议定金额结算。').waitFor();
  });
  const delivered = await readOffer(kiosk);
  assert.equal(delivered.settled, '已交付 ¥11.00');
  // 米饼保留缺货事实，但已由替代件结清，不再重复计未交付金额。
  assert.equal(delivered.unpaid, '未交付已结清 ¥0.00');
  assert.equal(await kiosk.getByRole('button', { name: /^接受替代/ }).count(), 0);
  seen.push('offer-delivered');
  const evidence = await employee.observe('按需复盘与分页', () => inspect(desk));
  return { id, settlement, proposal, pending, accepted, delivered, evidence };
}

// 平行单：另一位顾客按原可取数量买走剩余谷物棒，核对菜单、货架与原单结清一致。
async function rival(origin, employee) {
  const desk = employee.page;
  return employee.observe('另一笔选购可售数量', async () => {
    await fresh(desk, origin.base + '/#');
    assert.match(await desk.locator('.tile').filter({ hasText: '谷物棒' }).innerText(), /可选 7 件/);
    await buyGrain(desk, 6);
    const first = desk.url().split('/').at(-1);
    await fresh(desk, origin.base + '/#');
    assert.match(await desk.locator('.tile').filter({ hasText: '谷物棒' }).innerText(), /可选 1 件/);
    await buyGrain(desk, 1);
    const id = desk.url().split('/').at(-1);
    const after = await desk.evaluate(async () => {
      const [menu, stock] = await Promise.all([
        fetch('/api/menu').then(reply => reply.json()),
        fetch('/api/inventory').then(reply => reply.json()),
      ]);
      return { menu, stock };
    });
    assert.equal(after.menu.items.find(item => item.sku === 'S02').available, 0);
    return { id, first, sold: 7, after };
  }, true);
}

async function run(browser, mode) {
  const origin = await start(mode);
  const shopper = await audience(browser, true);
  const employee = await audience(browser, false);
  const second = await audience(browser, false);
  const seen = [];
  try {
    const main = await primary(origin, shopper, employee, second, seen);
    const other = await rival(origin, second);
    const inventory = await employee.observe('核对另一单与原单结清', async () => {
      const response = await employee.page.evaluate(async () => {
        const [menu, stock] = await Promise.all([
          fetch('/api/menu').then(reply => reply.json()),
          fetch('/api/inventory').then(reply => reply.json()),
        ]);
        return { menu, stock };
      });
      // 8 件谷物棒：1 件交付主单顾客，7 件由另一笔选购锁定。
      const grain = response.stock.rows.find(row => row.sku === 'S02');
      assert.equal(grain.onShelf, 7);
      assert.equal(grain.reserved, 7);
      assert.equal(grain.available, 0);
      assert.equal(grain.tray, 0);
      assert.equal(grain.delivered, 1);
      assert.equal(grain.missing, 0);
      const rice = response.stock.rows.find(row => row.sku === 'S01');
      assert.equal(rice.missing, 1);
      assert.equal(response.menu.items.find(item => item.sku === 'S02').available, 0);
      return { grain, other: other.id, menu: response.menu };
    });
    const client = await shopper.end();
    const staff = await employee.end();
    const audience2 = await second.end();
    assert.deepEqual(client.errors, []);
    assert.deepEqual(staff.errors, []);
    assert.deepEqual(audience2.errors, []);
    assert.ok(client.phases.every(phase => !phase.scrollOverflow));
    assert.ok(client.coverage.length > 0 && staff.coverage.length > 0);
    return { client, staff, second: audience2, result: { seen, ...main, other, inventory } };
  } finally {
    await Promise.all([shopper.close(), employee.close(), second.close()]);
    await origin.close();
  }
}

function budgetOf(profile, name) {
  const phase = profile.phases.find(item => item.name === name);
  assert.ok(phase, '缺少阶段 ' + name);
  const bytes = phase.scripts.encodedBytes + phase.business.encodedBytes + phase.live.dataBytes;
  return { phase, bytes };
}

function normalized(result) {
  return JSON.parse(JSON.stringify(result).replace(/D-[a-f0-9-]{36}/g, '<单号>'));
}

function compare(split, single, manifest) {
  assert.deepEqual(normalized(split.result), normalized(single.result));
  const small = split.client.phases[0];
  const unified = single.client.phases[0];
  const coldSplit = small.scripts.encodedBytes;
  const coldSingle = unified.scripts.encodedBytes;
  assert.ok(coldSplit > 0 && coldSplit < coldSingle * .55);
  assert.deepEqual(small.business.items.map(row => row.path), ['/api/menu']);
  assert.deepEqual(small.scripts.items.map(row => row.path), [manifest.entry]);
  const timeline = manifest.scripts.find(chunk => chunk.modules.includes('storefront/timeline-panel.js')).path;
  assert.ok(split.client.phases.every(phase => phase.scripts.items.every(row => row.path !== timeline)));
  assert.ok(split.staff.phases.slice(0, 1).every(phase => phase.scripts.items.every(row => row.path !== timeline)));
  const expanded = split.staff.phases.find(phase => phase.name === '按需复盘与分页');
  assert.ok(expanded.scripts.items.some(row => row.path === timeline));
  assert.equal(expanded.business.items.filter(row => row.path.endsWith('/trace')).length, 2);
  const staffCold = split.staff.phases[0].business.items.map(row => row.path);
  assert.equal(staffCold[0], '/api/station');
  assert.match(staffCold[1], /^\/api\/tickets\/D-/);
  // 尚未进入缺货替代阶段时不读取菜单，店员首屏只取本单与班次。
  assert.equal(staffCold.length, 2);
  const proposingPhase = split.staff.phases.find(phase => phase.name === '提出一次替代');
  assert.equal(proposingPhase.business.items.at(-1).path, '/api/menu');
  const live = split.client.phases[1].live;
  assert.equal(live.starts.length, 1);
  assert.match(live.starts[0], /\/events$/);
  assert.ok(live.notifications >= 1);
  // 预算针对交付所用的拆分构建；整包构建只作同业务对照。
  const cold = budgetOf(split.client, '顾客判断提议能否受理');
  assert.ok(cold.bytes <= budget.bytes, cold.phase.name + ' 合计 ' + cold.bytes + ' B');
  assert.ok(cold.phase.layoutShift <= budget.cls, cold.phase.name + ' CLS ' + cold.phase.layoutShift);
  const accept = budgetOf(split.client, '顾客受理替代');
  assert.ok(accept.bytes <= budget.bytes);
  assert.ok(accept.phase.layoutShift <= budget.cls);
  for (const name of ['售罄后原链接判断', '撤回竞争单后重新可受理']) {
    const recheck = budgetOf(split.client, name);
    assert.ok(recheck.bytes <= budget.bytes, name + ' 合计 ' + recheck.bytes + ' B');
    assert.ok(recheck.phase.layoutShift <= budget.cls, name + ' CLS ' + recheck.phase.layoutShift);
  }
  assert.equal(accept.phase.live.starts.length, 0, '受理沿用同一订阅');
  const wholeCold = budgetOf(single.client, '顾客判断提议能否受理');
  assert.ok(wholeCold.bytes > budget.bytes, '整包构建应体现拆分收益');
  return {
    splitBytes: coldSplit, singleBytes: coldSingle,
    transferSplit: small.scripts.transferBytes, transferSingle: unified.scripts.transferBytes,
    saving: Math.round((1 - coldSplit / coldSingle) * 1000) / 10,
    offerBudget: {
      cold: { bytes: cold.bytes, scriptBytes: cold.phase.scripts.encodedBytes,
        businessBytes: cold.phase.business.encodedBytes, liveBytes: cold.phase.live.dataBytes,
        cls: cold.phase.layoutShift, limit: budget.bytes },
      accept: { bytes: accept.bytes, businessBytes: accept.phase.business.encodedBytes,
        liveBytes: accept.phase.live.dataBytes, cls: accept.phase.layoutShift },
      expired: budgetOf(split.client, '售罄后原链接判断').bytes,
      recovered: budgetOf(split.client, '撤回竞争单后重新可受理').bytes,
      singleColdBytes: wholeCold.bytes,
    },
  };
}

function brief({ result, ...profiles }) {
  return { ...profiles, statusJourney: result.seen, settlement: result.settlement,
    proposal: result.proposal, pending: result.pending, accepted: result.accepted,
    delivered: result.delivered, other: result.other, inventory: result.inventory,
    auditSHA: createHash('sha256').update(result.evidence).digest('hex') };
}

const browser = await launch();
try {
  const manifest = JSON.parse(await readFile('dist/split/manifest.json', 'utf8'));
  const split = await run(browser, 'split');
  const single = await run(browser, 'single');
  console.log(JSON.stringify({
    chromium: browser.version(), mobile: { dimensions: [390, 844], latency: 70, cpu: 3 },
    home: compare(split, single, manifest), split: brief(split), single: brief(single),
  }, null, 2));
} finally {
  await browser.close();
}

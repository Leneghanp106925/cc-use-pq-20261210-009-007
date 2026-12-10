import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serveCounter } from '../network/start.js';
import { startingCatalog } from '../fulfillment/catalog.js';
import { normal } from './help.js';

async function session(t, catalog) {
  const server = serveCounter({ root: process.cwd(), catalog: catalog ?? startingCatalog() });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  let nonce = 0;
  const send = (path, body, key) => fetch(base + '/api/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Counter-Request': key ?? 'http-' + (++nonce) },
    body: JSON.stringify(body),
  });
  const get = path => fetch(base + '/api/' + path);
  return { base, send, get };
}

async function settledTicket(http) {
  const created = await http.send('tickets', normal, 'seed-order');
  assert.equal(created.status, 201);
  const id = (await created.json()).id;
  const frame = async (seq, kind, unit, extra = {}) => {
    const res = await http.send('tickets/' + id + '/frame', {
      epoch: 1, seq, kind, unit, memo: '现场回执', ...extra,
    }, 'frame-' + seq);
    assert.equal(res.status, 200, await res.text());
  };
  await frame(1, 'arm', 'T01-1');
  await frame(2, 'pick', 'T01-1');
  await frame(3, 'arm', 'S01-1');
  await frame(4, 'jam', 'S01-1', { memo: '传感器未确认' });
  const take = await http.send('tickets/' + id + '/take', { revision: 5, memo: '人工接管' }, 'take');
  assert.equal(take.status, 200);
  const hand = await http.send('tickets/' + id + '/manual',
    { revision: 6, kind: 'hand', unit: 'T01-1', memo: '交付苏打' }, 'hand');
  assert.equal(hand.status, 200);
  const short = await http.send('tickets/' + id + '/manual',
    { revision: 7, kind: 'short', unit: 'S01-1', memo: '确认米饼缺货' }, 'short');
  assert.equal(short.status, 200);
  return id;
}

test('替代报价、顾客受理与投影端点按正式入口贯通，并兼容同义路由', async t => {
  const http = await session(t);
  const id = await settledTicket(http);

  const quote = await http.send('tickets/' + id + '/substitute',
    { revision: 8, originalUnit: 'S01-1', sku: 'S02', cents: 490, memo: '提议谷物棒' }, 'quote');
  assert.equal(quote.status, 200);
  assert.deepEqual(await quote.json(), { id, revision: 9, status: 'partial' });

  const card = await (await http.get('tickets/' + id + '/customer')).json();
  assert.equal(card.offer.phase, 'pending');
  assert.equal(card.offer.cents, 490);
  assert.equal(card.offer.bin, undefined);

  // 同义路由 substitution/accept 走同一领域规则。
  const accept = await http.send('tickets/' + id + '/substitution/accept',
    { revision: 9, memo: '链接确认' }, 'accept-alias');
  assert.equal(accept.status, 200);
  assert.equal((await accept.json()).substitution, 'accepted');
  const raw = await (await http.get('tickets/' + id)).json();
  assert.equal(raw.status, 'substituted');
  assert.equal(raw.units.at(-1).id, 'S02-R1');
  assert.equal(raw.units.at(-1).cents, 490);

  // 未知后缀仍 404。
  assert.equal((await http.get('tickets/' + id + '/nope')).status, 404);
});

test('竞争选购成交后，待接受提议的 SSE 重投影让原单订阅立即变为不可办理', async t => {
  const catalog = startingCatalog();
  catalog.find(item => item.sku === 'S02').stock = 1;
  const http = await session(t, catalog);
  const id = await settledTicket(http);
  const quote = await http.send('tickets/' + id + '/substitute',
    { revision: 8, originalUnit: 'S01-1', sku: 'S02', cents: 490, memo: '最后一根' }, 'quote-race');
  assert.equal(quote.status, 200);

  // 订阅原单，先收到待接受快照。
  const events = await http.get('tickets/' + id + '/events');
  const reader = events.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  async function nextSnapshot() {
    while (true) {
      const boundary = buffer.indexOf('\n\n');
      if (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (block.startsWith(':')) continue;
        const dataLine = block.split('\n').find(line => line.startsWith('data: '));
        return JSON.parse(dataLine.slice(6));
      }
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  }
  const initial = await nextSnapshot();
  assert.equal(initial.offer.phase, 'pending');

  // 另一位顾客买走唯一谷物棒。
  const rival = await http.send('tickets', { lines: [{ sku: 'S02', quantity: 1 }] }, 'rival-buy');
  assert.equal(rival.status, 201);

  const updated = await nextSnapshot();
  assert.equal(updated.offer.phase, 'unavailable');
  assert.equal(updated.offer.canAccept, false);
  assert.equal(updated.offer.available, 0);

  // 此时受理被服务端拒绝。
  const failed = await http.send('tickets/' + id + '/substitute/accept', { revision: 9 }, 'accept-late');
  assert.equal(failed.status, 409);
  assert.equal((await failed.json()).code, 'sub_stock');
  reader.cancel();
});

test('同义路由与撤回入口在 HTTP 层同样贯通', async t => {
  const http = await session(t);
  const id = await settledTicket(http);
  const quote = await http.send('tickets/' + id + '/substitution',
    { revision: 8, originalUnit: 'S01-1', replacementSku: 'S02', price: 490, memo: '别名报价' }, 'quote-alias');
  assert.equal(quote.status, 200);
  assert.equal((await quote.json()).revision, 9);
  const card = await (await http.get('tickets/' + id + '/customer')).json();
  assert.equal(card.offer.phase, 'pending');
  assert.equal(card.offer.cents, 490); // price 别名按分接收
  const withdrawn = await http.send('tickets/' + id + '/substitute/withdraw',
    { revision: 9, memo: 'HTTP 撤回' }, 'withdraw');
  assert.equal(withdrawn.status, 200);
  const after = await (await http.get('tickets/' + id + '/customer')).json();
  assert.equal(after.offer.phase, 'withdrawn');
  const accept = await http.send('tickets/' + id + '/accept-substitute',
    { revision: 10 }, 'accept-hyphen');
  assert.equal(accept.status, 409);
  assert.equal((await accept.json()).code, 'sub_closed');
});

test('HTTP 并发竞争下替代受理与新选购只有一方得到库存', async t => {
  const catalog = startingCatalog();
  catalog.find(item => item.sku === 'S02').stock = 1;
  const http = await session(t, catalog);
  const id = await settledTicket(http);
  await http.send('tickets/' + id + '/substitute',
    { revision: 8, originalUnit: 'S01-1', sku: 'S02', cents: 490, memo: '竞争' }, 'quote-conc');
  const [acceptResult, orderResult] = await Promise.all([
    http.send('tickets/' + id + '/substitute/accept', { revision: 9 }, 'accept-conc'),
    http.send('tickets', { lines: [{ sku: 'S02', quantity: 1 }] }, 'order-conc'),
  ]);
  const outcomes = [acceptResult.status, orderResult.status].sort();
  assert.deepEqual(outcomes, [200, 409]);
  const inventory = await (await http.get('inventory')).json();
  const bar = inventory.rows.find(row => row.sku === 'S02');
  assert.equal(bar.reserved + bar.delivered, 1);
  assert.equal(bar.available, 0);
});

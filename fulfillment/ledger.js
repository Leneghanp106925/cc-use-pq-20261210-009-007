import { DatabaseSync } from 'node:sqlite';
import { assertCatalog, startingCatalog } from './catalog.js';
import { ensure, stable, token } from './contract.js';
import { shelfState } from './shelf.js';
import { assertTicket, assisted, cancel, deviceFrame, frameInput, order, takeOver,
  proposeSubstitution, acceptSubstitution, withdrawSubstitution } from './process.js';
import { shiftFigures, stockProof } from './reconcile.js';
import { stationRow, ticketCard, traceRow } from './readout.js';

const operations = {
  take: takeOver, manual: assisted, cancel,
  substitute: proposeSubstitution,
  'substitute/accept': acceptSubstitution,
  'substitute/withdraw': withdrawSubstitution,
};

// 对外保留一组同义动作名，便于不同办理入口与脚本驱动同一套领域规则。
const actionAliases = {
  substitution: 'substitute', offer: 'substitute', propose: 'substitute',
  'substitution/accept': 'substitute/accept', 'offer/accept': 'substitute/accept',
  'accept-substitute': 'substitute/accept', 'substitute-accept': 'substitute/accept',
  accept: 'substitute/accept', subAccept: 'substitute/accept', acceptSubstitution: 'substitute/accept',
  'substitution/withdraw': 'substitute/withdraw', 'offer/withdraw': 'substitute/withdraw',
  withdraw: 'substitute/withdraw', subWithdraw: 'substitute/withdraw',
  withdrawSubstitution: 'substitute/withdraw',
};

function resolveAction(action) {
  return actionAliases[action] ?? action;
}

export function createLedger(path, options = {}) {
  const clock = options.clock ?? (() => new Date().toISOString());
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 2400;
    CREATE TABLE IF NOT EXISTS catalog (single INTEGER PRIMARY KEY CHECK(single=1), body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS timeline (id TEXT, rev INTEGER, body TEXT NOT NULL, PRIMARY KEY(id,rev));
    CREATE TABLE IF NOT EXISTS frames (id TEXT, epoch INTEGER, seq INTEGER, body TEXT, rev INTEGER,
      PRIMARY KEY(id,epoch,seq));
    CREATE TABLE IF NOT EXISTS receipts (nonce TEXT PRIMARY KEY, signature TEXT NOT NULL, result TEXT NOT NULL);
  `);
  const supplied = options.catalog ?? startingCatalog();
  let catalog;
  try {
    const prior = db.prepare('SELECT body FROM catalog WHERE single=1');
    const stored = prior.get();
    catalog = stored ? JSON.parse(stored.body) : supplied;
    assertCatalog(catalog);
    db.prepare('INSERT OR IGNORE INTO catalog VALUES (1,?)').run(JSON.stringify(catalog));
    catalog = JSON.parse(prior.get().body);
  } catch (error) {
    db.close();
    throw error;
  }
  const list = db.prepare('SELECT body FROM tickets ORDER BY rowid DESC');
  const read = db.prepare('SELECT body FROM tickets WHERE id=?');
  const write = db.prepare('INSERT INTO tickets VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body');
  const record = db.prepare('INSERT INTO timeline VALUES (?,?,?)');
  const history = db.prepare('SELECT body FROM timeline WHERE id=? AND rev>? ORDER BY rev LIMIT ?');
  const frameSeen = db.prepare('SELECT body, rev FROM frames WHERE id=? AND epoch=? AND seq=?');
  const stampFrame = db.prepare('INSERT INTO frames VALUES (?,?,?,?,?)');
  const previous = db.prepare('SELECT signature,result FROM receipts WHERE nonce=?');
  const receipt = db.prepare('INSERT INTO receipts VALUES (?,?,?)');

  const tickets = () => list.all().map(item => JSON.parse(item.body));
  function get(id) {
    const row = read.get(token(id));
    ensure(row, 'missing', '找不到此取货单', 404);
    return JSON.parse(row.body);
  }

  function mutate(action, id, nonce, input) {
    token(nonce);
    const canonical = resolveAction(action);
    const signature = JSON.stringify([canonical, id, stable(input)]);
    db.exec('BEGIN IMMEDIATE');
    try {
      const saved = previous.get(nonce);
      if (saved) {
        ensure(saved.signature === signature, 'receipt', '请求编号已用于不同办理', 409);
        db.exec('COMMIT');
        return { reply: JSON.parse(saved.result), changed: false };
      }
      let ticket;
      let event;
      if (canonical === 'order') {
        ({ ticket, event } = order(shelfState(catalog, tickets()), input));
      } else {
        ticket = get(id);
        if (canonical === 'frame') {
          const frame = frameInput(ticket, input);
          const stamped = frameSeen.get(id, frame.epoch, frame.seq);
          const body = JSON.stringify(frame);
          if (stamped) {
            ensure(stamped.body === body, 'frame_conflict', '相同设备序号包含不同事实', 409);
            const reply = { id, revision: stamped.rev, duplicate: true };
            receipt.run(nonce, signature, JSON.stringify(reply));
            db.exec('COMMIT');
            return { reply, changed: false };
          }
          event = deviceFrame(ticket, frame);
          stampFrame.run(id, frame.epoch, frame.seq, body, ticket.revision + 1);
        } else {
          ensure(Object.hasOwn(operations, canonical), 'action', '未知办理请求', 404);
          const shelf = shelfState(catalog, tickets());
          event = operations[canonical](ticket, input, shelf);
        }
        ticket.revision++;
      }
      assertTicket(ticket);
      write.run(ticket.id, JSON.stringify(ticket));
      const shelfAfter = shelfState(catalog, tickets());
      record.run(ticket.id, ticket.revision, JSON.stringify(traceRow(ticket, event, clock())));
      const reply = { id: ticket.id, revision: ticket.revision, status: ticket.status };
      if (canonical === 'substitute/accept') reply.substitution = ticket.substitution?.status ?? null;
      receipt.run(nonce, signature, JSON.stringify(reply));
      db.exec('COMMIT');
      const customer = ticketCard(ticket, shelfAfter);
      // 库存变化可能让其他单上待接受的替代同时失去可办理性，向它们的订阅推送重投影。
      const offers = tickets()
        .filter(other => other.id !== ticket.id && other.substitution?.status === 'offered')
        .map(other => ticketCard(other, shelfAfter));
      return { reply, changed: true, customer, offers };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function trace(id, cursor, limit) {
    const current = get(id);
    const rows = history.all(id, cursor, limit).map(row => JSON.parse(row.body));
    const last = rows.at(-1)?.rev ?? cursor;
    return { rows, next: last < current.revision ? last : null, current: current.revision };
  }

  return {
    mutate, get, trace,
    menu: () => [...shelfState(catalog, tickets()).values()].map(({ sku, title, category, cents, available }) => ({
      sku, title, category, cents, available,
    })),
    station: () => {
      const latest = tickets();
      return { tickets: latest.map(stationRow), counts: shiftFigures(latest) };
    },
    inventory: () => stockProof(catalog, tickets()),
    customer: id => {
      const ticket = get(id);
      return ticketCard(ticket, shelfState(catalog, tickets()));
    },
    close: () => db.close(),
  };
}

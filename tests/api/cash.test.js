// Cash taken or added, one drawer per day in reports, Utang payments for everything owed, and backups (migration 014).
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startInfra, makeApp, seedUser, uuid } from './harness.js';
import { servicePool, mkProduct, count, asAuthenticated, expectPgCode } from '../db/helpers.js';
import { BACKUP_TABLES } from '../../src/routes/admin.js';
import { fetchAll, fetchByIds } from '../../src/bulk.js';

let infra, svc, a, owner, cashier, customer, product;
const DAY = 86_400_000;
const ymd = (ms = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date(Date.now() + ms));
const today = ymd();
const yesterday = ymd(-DAY);
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body.data; };
const fails = (r, status, code) => assert.deepEqual([r.status, r.body.error?.code], [status, code], JSON.stringify(r.body));
const drawer = async (date = today) => ok(await a.as(owner).get(`/api/cash-drawer?date=${date}`));
const move = (body, user = cashier) => a.as(user).post('/api/cash-drawer/movements').send({ id: uuid(), kind: 'owner_take', amount_centavos: 1000, ...body });
const report = (from, to, user = owner) => a.as(user).get(`/api/reports/period-sales?from=${from}&to=${to}&period=day`);
const sellOn = async (sold_at, amount, payment_method = 'cash') => ok(await a.as(cashier).post('/api/checkout/offline').send({
  idempotency_key: uuid(), sold_at, cash_received_centavos: amount, payment_method, customer_id: payment_method === 'utang' ? customer : null,
  items: [{ product_id: product, name: 'Item', unit_price_centavos: amount, qty: 1, units_per_sale: 1 }] }), 201).sale_id;
const credit = async () => ok(await a.as(cashier).get(`/api/customers/${customer}/credit`));
const pay = (amount_centavos, extra = {}) => a.as(cashier).post(`/api/customers/${customer}/payments`)
  .send({ amount_centavos, payment_method: 'cash', idempotency_key: uuid(), ...extra });

before(async () => { infra = await startInfra(); svc = servicePool(); a = makeApp(infra); });
after(async () => {
  await infra.sup.query('delete from public.cash_movements');   // other test files add up today's drawer too
  await svc.end(); await infra.stop();
});
beforeEach(async () => {
  owner = await seedUser(infra.sup, 'owner'); cashier = await seedUser(infra.sup, 'cashier', { name: 'Ana Cruz' });
  customer = ok(await a.as(owner).post('/api/customers').send({ name: 'Suki ' + uuid().slice(0, 6) }), 201).id;
  product = await mkProduct(svc, owner, { price: 1000, cost: 600, stock: 1000 });
});

describe('cash taken from or added to the drawer', () => {
  it('moves the expected cash but never the profit', async () => {
    const before = [await drawer(), (await report(today, today)).body];
    ok(await move({ kind: 'owner_take', amount_centavos: 5000, note: 'Inuwi' }), 201);
    ok(await move({ kind: 'supplier', amount_centavos: 2000 }), 201);
    ok(await move({ kind: 'added', amount_centavos: 1500 }), 201);
    const after = [await drawer(), (await report(today, today)).body];
    assert.equal(after[0].expected_cash_centavos - before[0].expected_cash_centavos, -5500);
    assert.equal(after[0].cash_taken_centavos - before[0].cash_taken_centavos, 7000);
    assert.equal(after[0].cash_added_centavos - before[0].cash_added_centavos, 1500);
    assert.deepEqual(after[1].data, before[1].data);
    const saved = after[0].movements.find((row) => row.note === 'Inuwi');
    assert.deepEqual([saved.kind, saved.by.full_name], ['owner_take', 'Ana Cruz']);
  });

  it('is saved once when the request is repeated', async () => {
    const id = uuid();
    ok(await move({ id }), 201);
    ok(await move({ id }));
    fails(await move({ id, amount_centavos: 999 }), 409, 'IDEMPOTENCY_KEY_REUSED');
    assert.equal(await count(infra.sup, 'cash_movements', 'id = $1', [id]), 1);
  });

  it('only the owner can delete one or change another day', async () => {
    const { id } = ok(await move({}), 201);
    fails(await a.as(cashier).delete(`/api/cash-drawer/movements/${id}`), 403, 'FORBIDDEN');
    ok(await a.as(owner).delete(`/api/cash-drawer/movements/${id}`), 204);
    assert.equal(await count(infra.sup, 'cash_movements', 'id = $1', [id]), 0);
    const put = (user, date) => a.as(user).put(`/api/cash-drawer?date=${date}`).send({ counted_cash_centavos: 1 });
    fails(await put(cashier, yesterday), 403, 'FORBIDDEN');
    ok(await put(owner, yesterday));
    ok(await put(cashier, today));
  });

  it('refuses bad input, and browsers cannot reach the table', async () => {
    for (const body of [{ amount_centavos: 0 }, { kind: 'gift' }, { id: 'x' }, { note: 'x'.repeat(161) }]) assert.equal((await move(body)).status, 400);
    await asAuthenticated(infra.sup, owner, (c) => expectPgCode(c.query('select * from public.cash_movements'), '42501'));
  });
});

describe('reports over several days', () => {
  it('works out every day by itself, so cash taken home does not look like a shortage', async () => {
    const days = [-40, -39].map((n) => ymd(n * DAY));
    for (const [i, date] of days.entries()) {
      await sellOn(new Date(Date.parse(`${date}T12:00:00+08:00`)).toISOString(), 30_000);
      ok(await a.as(owner).put(`/api/cash-drawer?date=${date}`).send({ opening_cash_centavos: 10_000, counted_cash_centavos: i ? 39_000 : 40_000 }));
    }
    const { cash_days } = (await report(...days)).body;
    assert.deepEqual(cash_days.map((d) => [d.date, d.expected_cash_centavos, d.counted_cash_centavos]),
      [[days[0], 40_000, 40_000], [days[1], 40_000, 39_000]]);
  });

  it('keeps the store’s drawer out of a cashier’s report', async () => {
    const body = (await report(today, today, cashier)).body;
    assert.equal('cash_days' in body, false);
  });
});

describe('one payment for everything a customer owes', () => {
  const ago = (days) => new Date(Date.now() - days * DAY).toISOString();

  it('pays the oldest sale first and can stop in the middle of one', async () => {
    const newest = await sellOn(ago(1), 3000, 'utang');
    const oldest = await sellOn(ago(5), 2000, 'utang');
    const middle = await sellOn(ago(3), 4000, 'utang');
    assert.equal(ok(await pay(5000), 201).balance_centavos, 4000);
    const left = Object.fromEntries((await credit()).sales.map((s) => [s.id, s.balance_centavos]));
    assert.deepEqual(left, { [oldest]: 0, [middle]: 1000, [newest]: 3000 });
    assert.equal(ok(await pay(4000), 201).balance_centavos, 0);
    assert.equal((await credit()).customer.outstanding_centavos, 0);
  });

  it('is saved once, even when sent three times at the same time', async () => {
    await sellOn(ago(2), 2000, 'utang'); await sellOn(ago(1), 2000, 'utang');
    const before = (await drawer()).expected_cash_centavos;
    const key = uuid();
    const results = await Promise.all([1, 2, 3].map(() => pay(3000, { idempotency_key: key })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 201]);
    assert.deepEqual(results.map((r) => r.body.data.balance_centavos), [1000, 1000, 1000]);
    assert.equal((await credit()).customer.outstanding_centavos, 1000);
    assert.equal((await drawer()).expected_cash_centavos - before, 3000);
    fails(await pay(500, { idempotency_key: key }), 409, 'IDEMPOTENCY_KEY_REUSED');
  });

  it('refuses more than they owe, also when two payments race', async () => {
    await sellOn(ago(1), 1000, 'utang');
    fails(await pay(1001), 422, 'PAYMENT_EXCEEDS_BALANCE');
    const results = await Promise.all([pay(800), pay(800)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 422]);
    assert.equal((await credit()).customer.outstanding_centavos, 200);
  });

  it('skips a voided sale, and a paid sale can still be voided', async () => {
    const wrong = await sellOn(ago(3), 2000, 'utang'); const good = await sellOn(ago(2), 1500, 'utang');
    ok(await a.as(owner).post(`/api/sales/${wrong}/void`).send({ reason: 'Wrong', refund_method: 'cash', restock: true }));
    ok(await pay(1500), 201);
    assert.equal(ok(await a.as(owner).post(`/api/sales/${good}/void`).send({ reason: 'Wrong', refund_method: 'cash', restock: true })).refund_centavos, 1500);
    assert.equal((await credit()).customer.outstanding_centavos, 0);
  });
});

describe('customer details', () => {
  it('can be changed by the owner only', async () => {
    const send = (user) => a.as(user).patch(`/api/customers/${customer}`).send({ name: 'Aling Nena', nickname_address: 'Kanto', credit_limit_centavos: null });
    fails(await send(cashier), 403, 'FORBIDDEN');
    assert.equal(ok(await send(owner)).name, 'Aling Nena');
  });
});

describe('long lists', () => {
  it('asks for at most 100 ids at a time and keeps going past 1000 rows', async () => {
    const groups = [];
    const source = Array.from({ length: 2300 }, (_, i) => i);
    const build = (rows) => ({ range: async (from, to) => ({ data: rows.slice(from, to + 1), error: null }) });
    assert.equal((await fetchAll(() => build(source))).length, 2300);
    const rows = await fetchByIds(source.slice(0, 250).map(String), (ids) => { groups.push(ids.length); return build(ids); });
    assert.deepEqual([rows.length, groups], [250, [100, 100, 50]]);
  });

  it('shows the whole history of a customer with hundreds of sales', async () => {
    await infra.sup.query(`select public.record_offline_sale($1, gen_random_uuid(), jsonb_build_array(jsonb_build_object(
      'product_id', null, 'name', 'Yelo', 'unit_price_centavos', 100, 'qty', 1, 'units_per_sale', 1)), 100, 'utang', $2, now() - n * interval '1 minute')
      from generate_series(1, 260) n`, [cashier, customer]);
    assert.equal((await credit()).sales.length, 260);
    ok(await pay(26_000), 201);
    const paid = await credit();
    assert.deepEqual([paid.customer.outstanding_centavos, paid.sales.filter((s) => s.payments.length === 1).length], [0, 260]);
    ok(await a.as(owner).get('/api/dashboard'));
  });
});

describe('backup', () => {
  it('gives the owner every table in parts, without PINs', async () => {
    fails(await a.as(cashier).get('/api/backup/sales'), 403, 'FORBIDDEN');
    assert.equal((await a.as(owner).get('/api/backup/staff_pins')).status, 400);
    await sellOn(new Date().toISOString(), 1000);
    for (const [table, [key]] of Object.entries(BACKUP_TABLES)) {
      const ids = [];
      let next = null;
      do {
        const r = await a.as(owner).get(`/api/backup/${table}${next ? `?after=${next}` : ''}`);
        ids.push(...ok(r).map((row) => row[key]));
        next = r.body.next;
      } while (next);
      assert.equal(new Set(ids).size, ids.length, table);
      assert.equal(ids.length, await count(infra.sup, table), table);
    }
  });
});

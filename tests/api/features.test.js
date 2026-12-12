// Voids, sales made without internet, expiry dates and staff PINs (migration 013).
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startInfra, makeApp, seedUser, uuid } from './harness.js';
import { servicePool, mkProduct, stockOf, count, assertStockConsistent, asAuthenticated, expectPgCode } from '../db/helpers.js';

let infra, svc, a, owner, cashier, customer;
const ymd = (ms = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date(Date.now() + ms));
const DAY = 86_400_000;
const today = ymd();
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body.data; };
const fails = (r, status, code) => assert.deepEqual([r.status, r.body.error?.code], [status, code], JSON.stringify(r.body));
const sell = async (items, extra = {}, user = cashier) => ok(await a.as(user).post('/api/checkout')
  .send({ idempotency_key: uuid(), items, cash_received_centavos: 10_000, ...extra }), 201);
const voidSale = (id, body = {}, user = owner) => a.as(user).post(`/api/sales/${id}/void`)
  .send({ reason: 'Wrong item', refund_method: 'cash', restock: true, ...body });
const drawer = async (date = today) => ok(await a.as(owner).get(`/api/cash-drawer?date=${date}`));
const dashboard = async () => ok(await a.as(owner).get('/api/dashboard'));
const report = async () => (await a.as(owner).get(`/api/reports/period-sales?from=${today}&to=${today}&period=day`)).body;
const credit = async (id = customer) => ok(await a.as(owner).get(`/api/customers/${id}/credit`));
const owed = async (id = customer) => ok(await a.as(owner).get('/api/customers')).find((c) => c.id === id)?.outstanding_centavos;
const offline = (over = {}, user = cashier) => a.as(user).post('/api/checkout/offline').send({
  idempotency_key: uuid(), sold_at: new Date().toISOString(), cash_received_centavos: 5000, payment_method: 'cash', customer_id: null, ...over });
const line = (product_id, over = {}) => ({ product_id, name: 'Item', unit_price_centavos: 1000, qty: 1, units_per_sale: 1, ...over });

before(async () => { infra = await startInfra(); svc = servicePool(); a = makeApp(infra); });
after(async () => { await svc.end(); await infra.stop(); });
beforeEach(async () => {
  // PIN approval looks at every active owner, so each test keeps only its own.
  await infra.sup.query(`update public.profiles set is_active = false where role = 'owner'`);
  owner = await seedUser(infra.sup, 'owner'); cashier = await seedUser(infra.sup, 'cashier');
  customer = ok(await a.as(owner).post('/api/customers').send({ name: 'Suki ' + uuid().slice(0, 6) }), 201).id;
});

describe('voiding a sale', () => {
  it('returns stock and cash, and takes the sale out of totals, profit and reports', async () => {
    const p = await mkProduct(svc, owner, { price: 1000, cost: 600, stock: 10 });
    await sell([{ product_id: p, qty: 1 }]);
    const before = [await drawer(), await dashboard(), await report()];
    const sale = await sell([{ product_id: p, qty: 3 }]);
    ok(await voidSale(sale.sale_id));
    const after = [await drawer(), await dashboard(), await report()];
    assert.equal(await stockOf(infra.sup, p), 9);
    assert.equal(after[0].cash_refunds_centavos - before[0].cash_refunds_centavos, 3000);
    assert.equal(after[0].expected_cash_centavos, before[0].expected_cash_centavos);
    for (const key of ['today_total_centavos', 'today_transactions', 'today_estimated_gross_profit_centavos', 'today_payment_totals']) {
      assert.deepEqual(after[1][key], before[1][key], key);
    }
    assert.deepEqual(after[2].data, before[2].data);
    assert.deepEqual(after[2].reconciliation, before[2].reconciliation);
    assert.deepEqual(after[2].top_products, before[2].top_products);
    const days = ok(await a.as(owner).get(`/api/reports/daily-sales?from=${today}&to=${today}`));
    assert.equal(days[0].total_centavos, before[2].data[0].total_centavos);
    const shown = ok(await a.as(owner).get(`/api/sales/${sale.sale_id}`));
    assert.equal(shown.void.reason, 'Wrong item');
    await assertStockConsistent(infra.sup);
  });

  it('happens once, even when the request is repeated or sent twice at the same time', async () => {
    const p = await mkProduct(svc, owner, { stock: 10 });
    const sale = await sell([{ product_id: p, qty: 2 }]);
    const results = await Promise.all([1, 2, 3].map(() => voidSale(sale.sale_id)));
    results.forEach((r) => ok(r));
    assert.equal(results.filter((r) => !r.body.data.replayed).length, 1);
    assert.equal(await stockOf(infra.sup, p), 10);
    assert.equal(await count(infra.sup, 'sale_voids', 'sale_id = $1', [sale.sale_id]), 1);
  });

  it('can leave spoiled items out of stock, and returns bundles as pieces', async () => {
    const p = await mkProduct(svc, owner, { price: 2900, stock: 12 });
    await svc.query(`update public.products set sale_mode = 'bundle', pack_size = 3, pack_price_centavos = 2900 where id = $1`, [p]);
    const kept = await sell([{ product_id: p, qty: 2 }]);
    ok(await voidSale(kept.sale_id, { restock: false }));
    assert.equal(await stockOf(infra.sup, p), 6);
    const back = await sell([{ product_id: p, qty: 1 }]);
    ok(await voidSale(back.sale_id));
    assert.equal(await stockOf(infra.sup, p), 6);
  });

  it('cancels Utang and refunds only what was already paid', async () => {
    const p = await mkProduct(svc, owner, { price: 1000, stock: 20 });
    const utang = { payment_method: 'utang', customer_id: customer };
    const keep = await sell([{ product_id: p, qty: 1 }], { ...utang, cash_received_centavos: 1000 });
    const wrong = await sell([{ product_id: p, qty: 5 }], { ...utang, cash_received_centavos: 5000 });
    const before = await drawer();
    const pay = (sale_id, amount_centavos) => a.as(cashier).post(`/api/customers/${customer}/payments`)
      .send({ sale_id, amount_centavos, idempotency_key: uuid() });
    ok(await pay(wrong.sale_id, 2000), 201);
    assert.equal(await owed(), 4000);
    const result = ok(await voidSale(wrong.sale_id));
    assert.equal(result.refund_centavos, 2000);
    assert.equal(await owed(), 1000);
    const history = await credit();
    assert.deepEqual(history.sales.map((s) => s.id), [keep.sale_id]);
    assert.equal(history.customer.outstanding_centavos, 1000);
    assert.equal((await drawer()).expected_cash_centavos, before.expected_cash_centavos);
    fails(await pay(wrong.sale_id, 100), 422, 'PAYMENT_EXCEEDS_BALANCE');
    const unpaid = await sell([{ product_id: p, qty: 1 }], { ...utang, cash_received_centavos: 1000 });
    assert.equal(ok(await voidSale(unpaid.sale_id)).refund_centavos, 0);
  });

  it('keeps an earlier day’s drawer as it was counted and refunds from today’s', async () => {
    const p = await mkProduct(svc, owner, { price: 1000, stock: 10 });
    const yesterday = ymd(-DAY);
    const sale = ok(await offline({ sold_at: new Date(Date.now() - DAY).toISOString(), items: [line(p, { qty: 2 })] }), 201);
    const before = [await drawer(yesterday), await drawer()];
    ok(await voidSale(sale.sale_id));
    const after = [await drawer(yesterday), await drawer()];
    assert.equal(after[0].expected_cash_centavos, before[0].expected_cash_centavos);
    assert.equal(before[1].expected_cash_centavos - after[1].expected_cash_centavos, 2000);
  });

  it('needs the owner: cashiers must enter the owner’s PIN, and only for their own sales', async () => {
    const p = await mkProduct(svc, owner, { stock: 10 });
    const sale = await sell([{ product_id: p, qty: 1 }]);
    const other = await seedUser(infra.sup, 'cashier');
    fails(await voidSale(sale.sale_id, {}, cashier), 422, 'OWNER_PIN_REQUIRED');
    fails(await voidSale(sale.sale_id, { owner_pin: '1234' }, cashier), 422, 'OWNER_PIN_NOT_SET');
    ok(await a.as(cashier).put('/api/me/pin').send({ pin: '9999' }), 204);
    ok(await a.as(owner).put('/api/me/pin').send({ pin: '2468' }), 204);
    fails(await voidSale(sale.sale_id, { owner_pin: '9999' }, cashier), 422, 'WRONG_PIN');   // their own PIN does not count
    fails(await voidSale(sale.sale_id, { owner_pin: '2468' }, other), 404, 'NOT_FOUND');
    const done = ok(await voidSale(sale.sale_id, { owner_pin: '2468' }, cashier));
    assert.deepEqual([done.voided_by, done.approved_by], [cashier, owner]);
  });

  it('refuses bad input and unknown sales', async () => {
    assert.equal((await voidSale(uuid(), { reason: ' ' })).status, 400);
    fails(await voidSale(uuid()), 404, 'SALE_NOT_FOUND');
  });
});

describe('sales made without internet', () => {
  it('keeps the time and price the customer saw, and is saved once', async () => {
    const p = await mkProduct(svc, owner, { price: 1500, stock: 10 });   // the price went up after the sale
    const sold_at = new Date(Date.now() - 2 * 3600_000).toISOString();
    const body = { idempotency_key: uuid(), sold_at, items: [line(p, { qty: 2 }), line(null, { name: 'Ice', unit_price_centavos: 500 })] };
    const results = await Promise.all([1, 2, 3].map(() => offline(body)));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 201]);
    const sale = results[0].body.data;
    assert.deepEqual([sale.total_centavos, sale.change_centavos, new Date(sale.created_at).toISOString()], [2500, 2500, sold_at]);
    assert.equal(await stockOf(infra.sup, p), 8);
    assert.equal(ok(await a.as(cashier).get(`/api/sales/${sale.sale_id}`)).sold_offline, true);
  });

  it('does not save again a sale whose online reply was lost', async () => {
    const p = await mkProduct(svc, owner, { price: 1000, stock: 10 });
    const key = uuid();
    const online = await sell([{ product_id: p, qty: 1 }], { idempotency_key: key });
    const again = ok(await offline({ idempotency_key: key, items: [line(p)] }));
    assert.deepEqual([again.sale_id, again.replayed], [online.sale_id, true]);
    assert.equal(await stockOf(infra.sup, p), 9);
  });

  it('accepts more than the recorded stock, leaves a note, and a void returns only what was taken', async () => {
    const p = await mkProduct(svc, owner, { price: 1000, stock: 2 });
    const none = await mkProduct(svc, owner, { price: 1000, stock: 0 });
    const sale = ok(await offline({ cash_received_centavos: 6000, items: [line(p, { qty: 5 }), line(none)] }), 201);
    assert.equal(await stockOf(infra.sup, p), 0);
    const moves = ok(await a.as(owner).get(`/api/inventory/movements?productId=${p}`));
    assert.match(moves.find((m) => m.reason === 'sale').note, /5 sold but only 2 recorded/);
    ok(await voidSale(sale.sale_id));
    assert.deepEqual([await stockOf(infra.sup, p), await stockOf(infra.sup, none)], [2, 0]);
    await assertStockConsistent(infra.sup);
  });

  it('charges Utang past the limit, and puts a removed customer back on the list', async () => {
    const p = await mkProduct(svc, owner, { price: 1000, stock: 10 });
    ok(await a.as(owner).patch(`/api/customers/${customer}`).send({ credit_limit_centavos: 500 }));
    ok(await a.as(owner).delete(`/api/customers/${customer}`));
    ok(await offline({ payment_method: 'utang', customer_id: customer, cash_received_centavos: 1000, items: [line(p)] }), 201);
    assert.equal(await owed(), 1000);
  });

  it('refuses sales that cannot be right, and leaves nothing behind', async () => {
    const p = await mkProduct(svc, owner, { stock: 10 });
    const sales = await count(infra.sup, 'sales');
    fails(await offline({ items: [line(p)], cash_received_centavos: 999 }), 400, 'INVALID_CASH');
    fails(await offline({ items: [line(uuid())] }), 400, 'INVALID_CART');
    fails(await offline({ items: [line(p), line(p)] }), 400, 'INVALID_CART');
    fails(await offline({ items: [line(p)], payment_method: 'utang' }), 404, 'INVALID_CUSTOMER');
    fails(await offline({ items: [line(p)], sold_at: new Date(Date.now() - 90 * DAY).toISOString() }), 400, 'INVALID_OFFLINE_SALE');
    assert.equal(await count(infra.sup, 'sales'), sales);
    const future = ok(await offline({ items: [line(p)], sold_at: new Date(Date.now() + 5 * DAY).toISOString() }), 201);
    assert.ok(Date.parse(future.created_at) <= Date.now() + 1000, 'a phone with a wrong clock cannot date a sale in the future');
  });
});

describe('expiry dates', () => {
  it('lists stock that expired or expires within 30 days, earliest first', async () => {
    const make = async (expiry_date, initial_stock = 5) => ok(await a.as(owner).post('/api/products')
      .send({ name: 'Exp ' + uuid().slice(0, 6), price_centavos: 1000, cost_centavos: 500, initial_stock, expiry_date }), 201).id;
    const [soon, past, later, empty] = [await make(ymd(10 * DAY)), await make(ymd(-DAY)), await make(ymd(90 * DAY)), await make(ymd(DAY), 0)];
    const ids = [soon, past, later, empty];
    const list = async () => ok(await a.as(owner).get('/api/inventory/expiring')).filter((p) => ids.includes(p.id));
    assert.deepEqual((await list()).map((p) => [p.id, p.expired]), [[past, true], [soon, false]]);
    ok(await a.as(owner).post(`/api/products/${past}/stock-adjustments`).send({ delta: -5, reason: 'expired', expiry_date: null }), 201);
    ok(await a.as(owner).post(`/api/products/${later}/stock-adjustments`).send({ delta: 5, reason: 'new_delivery', expiry_date: ymd(3 * DAY) }), 201);
    assert.deepEqual((await list()).map((p) => p.id), [later, soon]);
    assert.equal((await a.as(cashier).get('/api/inventory/expiring')).status, 403);
  });
});

describe('staff PINs', () => {
  const tokens = [];
  const setup = async () => {
    a = makeApp(infra, { authOverrides: { createLoginToken: async (email) => { tokens.push(email); return 'token-for-' + email; } } });
    const other = await seedUser(infra.sup, 'cashier', { name: 'Ana' });
    ok(await a.as(other).put('/api/me/pin').send({ pin: '1357' }), 204);
    return other;
  };
  const change = (profile_id, pin, user = cashier) => a.as(user).post('/api/staff/switch').send({ profile_id, pin });

  it('switches to a cashier with the right PIN, never to an owner', async () => {
    const ana = await setup();
    ok(await a.as(owner).put('/api/me/pin').send({ pin: '1357' }), 204);
    const info = ok(await a.as(cashier).get('/api/staff/pins'));
    assert.deepEqual([info.has_pin, info.owner_has_pin], [false, true]);
    assert.ok(info.cashiers.some((c) => c.id === ana) && !info.cashiers.some((c) => c.id === owner));
    assert.match(ok(await change(ana, '1357')).token_hash, /^token-for-/);
    fails(await change(owner, '1357'), 404, 'NOT_FOUND');
    ok(await a.as(owner).patch(`/api/users/${ana}`).send({ is_active: false }));
    fails(await change(ana, '1357'), 404, 'NOT_FOUND');
  });

  it('locks after 5 wrong tries, even when they are sent together', async () => {
    const ana = await setup(); tokens.length = 0;
    const guesses = await Promise.all(Array.from({ length: 12 }, (_, i) => change(ana, String(2000 + i))));
    assert.equal(guesses.filter((r) => r.body.error.code === 'WRONG_PIN').length, 5);
    fails(await change(ana, '1357'), 422, 'PIN_LOCKED');
    assert.equal(tokens.length, 0);
    await infra.sup.query(`update public.staff_pins set locked_until = now() - interval '1 second' where profile_id = $1`, [ana]);
    ok(await change(ana, '1357'));
  });

  it('never shows PIN hashes or void records to browser sessions', async () => {
    const ana = await setup();
    const { rows } = await infra.sup.query('select pin_hash from public.staff_pins where profile_id = $1', [ana]);
    assert.ok(!rows[0].pin_hash.includes('1357'));
    for (const table of ['staff_pins', 'sale_voids']) {
      await asAuthenticated(infra.sup, owner, (c) => expectPgCode(c.query(`select * from public.${table}`), '42501'));
    }
    for (const call of [`void_sale('${owner}','${owner}','${owner}','x','cash',true)`, `claim_pin_attempt('${ana}')`]) {
      await asAuthenticated(infra.sup, cashier, (c) => expectPgCode(c.query(`select public.${call}`), '42501'));
    }
  });
});

describe('owner changes a cashier’s email', () => {
  it('works for cashiers only, and refuses an address that is not an email', async () => {
    const set = [];
    a = makeApp(infra, { authOverrides: { setEmail: async (id, email) => { set.push([id, email]); } } });
    const send = (id, email, user = owner) => a.as(user).patch(`/api/users/${id}`).send({ email });
    ok(await send(cashier, 'store+ana@gmail.com'), 204);
    fails(await send(owner, 'x@gmail.com'), 400, 'NOT_A_CASHIER');
    const bad = await send(cashier, 'ana');
    assert.deepEqual([bad.status, bad.body.error.fields[0].message], [400, 'Enter an email address, such as name@gmail.com.']);
    assert.equal((await send(cashier, 'x@gmail.com', cashier)).status, 403);
    const both = ok(await a.as(owner).patch(`/api/users/${cashier}`).send({ full_name: 'Ana Reyes', email: 'b@gmail.com' }));
    assert.equal(both.full_name, 'Ana Reyes');
    assert.deepEqual(set, [[cashier, 'store+ana@gmail.com'], [cashier, 'b@gmail.com']]);
  });
});

describe('owner sets a new cashier password', () => {
  it('works for cashiers only', async () => {
    const set = [];
    a = makeApp(infra, { authOverrides: { setPassword: async (id) => { set.push(id); } } });
    const send = (id, user = owner) => a.as(user).patch(`/api/users/${id}`).send({ password: 'bagong-password-1' });
    ok(await send(cashier), 204);
    fails(await send(owner), 400, 'NOT_A_CASHIER');
    assert.equal((await send(cashier, cashier)).status, 403);
    assert.deepEqual(set, [cashier]);
  });
});

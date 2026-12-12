// Profit reports use the cost saved with each sale, not the product's current cost.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startInfra, makeApp, seedUser, uuid } from './harness.js';
import { servicePool, mkProduct, asAuthenticated, expectPgCode } from '../db/helpers.js';

let infra, svc, a, owner, cashier;
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
const sell = async (items) => {
  const r = await a.as(cashier).post('/api/checkout').send({ idempotency_key: uuid(), items, cash_received_centavos: 10_000_000 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.data.sale_id;
};
const setCost = (id, cost) => svc.query(`select public.update_product($1, p.id, p.name, p.barcode, p.price_centavos, $3, p.low_stock_threshold, null)
  from public.products p where p.id = $2`, [owner, id, cost]);
const costsOf = async (saleId) => (await infra.sup.query(`select c.unit_cost_centavos::int n from public.sale_items i
  left join public.sale_item_costs c on c.sale_item_id = i.id where i.sale_id = $1`, [saleId])).rows.map((r) => r.n);
const report = async (user = owner) => {
  const r = await a.as(user).get(`/api/reports/period-sales?from=${today}&to=${today}&period=day`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const dashboardProfit = async () => (await a.as(owner).get('/api/dashboard')).body.data.today_estimated_gross_profit_centavos;

before(async () => {
  infra = await startInfra(); svc = servicePool(); a = makeApp(infra);
  owner = await seedUser(infra.sup, 'owner'); cashier = await seedUser(infra.sup, 'cashier');
});
after(async () => { await svc.end(); await infra.stop(); });

describe('cost recorded at the time of sale', () => {
  it('does not change past profit when a cost is edited, and uses the new cost for new sales', async () => {
    // Other test files may already have sold items today, so compare differences and ignore an unknown starting profit.
    const p = await mkProduct(svc, owner, { price: 1000, cost: 600, stock: 100 });
    const first = await sell([{ product_id: p, qty: 2 }]);
    const before = (await report()).data[0]; const dashBefore = await dashboardProfit();
    await setCost(p, 900);
    assert.deepEqual((await report()).data[0], before);
    assert.equal(await dashboardProfit(), dashBefore);
    const second = await sell([{ product_id: p, qty: 1 }]);
    assert.deepEqual(await costsOf(first), [600]);
    assert.deepEqual(await costsOf(second), [900]);
    const after = (await report()).data[0];
    if (before.profit_complete) {
      assert.equal(after.estimated_gross_profit_centavos - before.estimated_gross_profit_centavos, 100);
      assert.equal(await dashboardProfit() - dashBefore, 100);
    }
  });

  it('fills older sales with the first known cost only, and leaves custom items without one', async () => {
    const p = await mkProduct(svc, owner, { price: 1000, cost: 0, stock: 100 });
    const sale = await sell([{ product_id: p, qty: 1 }]);
    const custom = await sell([{ custom_name: 'Ice', custom_amount_centavos: 500 }]);
    assert.deepEqual(await costsOf(sale), [null]);
    assert.equal((await report()).data[0].profit_complete, false);
    await setCost(p, 400); await setCost(p, 700);
    assert.deepEqual(await costsOf(sale), [400]);
    assert.deepEqual(await costsOf(custom), [null]);
  });

  it('keeps showing profit for known items when a sale has one without a cost', async () => {
    const p = await mkProduct(svc, owner, { price: 1000, cost: 600, stock: 100 });
    const before = (await report()).data[0]; const dashBefore = (await a.as(owner).get('/api/dashboard')).body.data;
    await sell([{ product_id: p, qty: 2 }, { custom_name: 'Ice', custom_amount_centavos: 500 }]);
    const after = (await report()).data[0]; const dashAfter = (await a.as(owner).get('/api/dashboard')).body.data;
    assert.equal(after.profit_complete, false);
    assert.equal(after.estimated_gross_profit_centavos - before.estimated_gross_profit_centavos, 800);
    assert.equal(after.net_profit_centavos - before.net_profit_centavos, 800);
    assert.equal(after.uncosted_sales_centavos - before.uncosted_sales_centavos, 500);
    assert.equal(dashAfter.today_estimated_gross_profit_centavos - dashBefore.today_estimated_gross_profit_centavos, 800);
    assert.equal(dashAfter.today_uncosted_sales_centavos - dashBefore.today_uncosted_sales_centavos, 500);
  });

  it('never exposes recorded costs to cashiers or signed-in browser sessions', async () => {
    assert.ok(!/cost|profit/.test(JSON.stringify((await report(cashier)).data)));
    for (const user of [cashier, owner]) {
      await asAuthenticated(infra.sup, user, (c) => expectPgCode(c.query('select * from public.sale_item_costs'), '42501'));
    }
    await expectPgCode(svc.query('update public.sale_item_costs set unit_cost_centavos = 1'), '42501');
  });
});

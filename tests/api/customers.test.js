import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startInfra, makeApp, seedUser, uuid } from './harness.js';
import { servicePool, mkProduct } from '../db/helpers.js';

let infra, a, svc, owner, cashier;
before(async () => {
  infra = await startInfra(); a = makeApp(infra); svc = servicePool();
  owner = await seedUser(infra.sup, 'owner');
  cashier = await seedUser(infra.sup, 'cashier');
});
after(async () => { await svc.end(); await infra.stop(); });

const createCustomer = (name = `Nena ${uuid().slice(0, 6)}`) => a.as(cashier).post('/api/customers').send({
  name,
  nickname_address: '',
  credit_limit_centavos: null,
});

describe('customer Utang accounts', () => {
  it('creates customers, only removes them after payment, and lets them be added again', async () => {
    const created = await createCustomer();
    assert.equal(created.status, 201);
    const customer = created.body.data;

    const productId = await mkProduct(svc, owner, { price: 100, stock: 5 });
    const sale = await a.as(cashier).post('/api/checkout').send({
      idempotency_key: uuid(),
      items: [{ product_id: productId, qty: 1 }],
      cash_received_centavos: 100,
      payment_method: 'utang',
      customer_id: customer.id,
    });
    assert.equal(sale.status, 201);

    const unpaidRemoval = await a.as(cashier).delete(`/api/customers/${customer.id}`);
    assert.equal(unpaidRemoval.status, 409);
    assert.equal(unpaidRemoval.body.error.code, 'CUSTOMER_HAS_BALANCE');

    const payment = await a.as(cashier).post(`/api/customers/${customer.id}/payments`).send({
      sale_id: sale.body.data.sale_id,
      amount_centavos: 100,
      payment_method: 'cash',
      idempotency_key: uuid(),
    });
    assert.equal(payment.status, 201);

    const removed = await a.as(cashier).delete(`/api/customers/${customer.id}`);
    assert.equal(removed.status, 200);
    assert.equal(removed.body.data.is_active, false);
    const listed = await a.as(cashier).get('/api/customers');
    assert.equal(listed.body.data.some((row) => row.id === customer.id), false);

    const readded = await createCustomer(customer.name);
    assert.equal(readded.status, 201);
    assert.notEqual(readded.body.data.id, customer.id);
  });
});

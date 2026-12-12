import { Router } from 'express';
import { AppError, fromDbError, unwrap } from '../errors.js';
import { paged } from '../paging.js';
import { checkPin } from '../pins.js';
import { SALE_COST } from '../saleCost.js';
import {
  validate, idParam, keyParam, checkoutBody, salesQuery, rangeQuery, periodSalesQuery, expenseCreate,
  customerCreate, customerUpdate, creditPayment, cashDrawerQuery, cashDrawerUpdate, offlineSaleBody, voidBody,
} from '../validation.js';

const SALE_COLS = 'id, txn_no, created_at, total_centavos, cash_received_centavos, change_centavos, payment_method, customer_id, sold_offline, cashier:profiles(full_name), customer:customers(name), void:sale_voids(reason, refund_method, refund_centavos, restocked, voided_at)';
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
// Business days are Philippine local days (UTC+8, no DST).
const dayStart = (ymd) => `${ymd}T00:00:00+08:00`;
const manilaDate = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date(iso));
const manilaToday = () => manilaDate(new Date().toISOString());
const periodStart = (ymd, period) => {
  if (period === 'day') return ymd;
  if (period === 'month') return `${ymd.slice(0, 7)}-01`;
  const date = new Date(`${ymd}T00:00:00Z`);
  const mondayOffset = (date.getUTCDay() + 6) % 7;
  return addDays(ymd, -mondayOffset);
};

export function salesRoutes({ db, mw, config, logger }) {
  const r = Router();
  const { requireAuth, requireOwner } = mw;
  const withStore = (receipt) => ({ ...receipt, store_name: config.storeName });

  // ---- Checkout: prices are still resolved by the database; payment type and customer are explicit. ----
  r.post('/checkout', requireAuth, mw.limiters.checkout, validate({ body: checkoutBody }), async (req, res) => {
    const b = req.valid.body;
    const { data, error } = await db.rpc('checkout_sale_tindahan', {
      p_cashier_id: req.user.id, p_idempotency_key: b.idempotency_key,
      p_items: b.items, p_cash_received_centavos: b.cash_received_centavos,
      p_payment_method: b.payment_method, p_customer_id: b.customer_id ?? null,
    });
    if (error) {
      const known = fromDbError(error);
      if (known) throw known;                                   // clean business rejection: nothing was saved
      logger.error('[checkout] failed', error.code || '(no code)', error.message);
      if (/^[0-9A-Z]{5}$/.test(error.code ?? '')) {
        // The database raised an error, so the transaction rolled back: no sale was recorded.
        throw new AppError(500, 'CHECKOUT_FAILED', 'The sale could not be completed and nothing was saved. Please try again.');
      }
      // Network/gateway failure: the sale may or may not have committed. Never guess; never auto-retry.
      throw new AppError(503, 'CHECKOUT_OUTCOME_UNKNOWN',
        'We could not confirm whether this sale was saved. Do not start it again yet: check the sale status first.',
        { idempotency_key: b.idempotency_key });
    }
    res.status(data.replayed ? 200 : 201).json({ data: withStore(data) });
  });

  // A sale made without internet, sent when the connection is back. Safe to send again with the same key.
  r.post('/checkout/offline', requireAuth, validate({ body: offlineSaleBody }), async (req, res) => {
    const b = req.valid.body;
    const data = unwrap(await db.rpc('record_offline_sale', {
      p_cashier_id: req.user.id, p_idempotency_key: b.idempotency_key, p_items: b.items,
      p_cash_received_centavos: b.cash_received_centavos, p_payment_method: b.payment_method,
      p_customer_id: b.customer_id, p_sold_at: b.sold_at,
    }));
    res.status(data.replayed ? 200 : 201).json({ data: withStore(data) });
  });

  r.get('/customers', requireAuth, async (req, res) => {
    const customers = unwrap(await db.from('customers')
      .select('id, name, nickname_address, credit_limit_centavos, created_at')
      .eq('is_active', true)
      .order('name').order('id'));
    const balances = unwrap(await db.rpc('customer_credit_balances'));
    const balanceByCustomer = new Map(balances.map((row) => [row.customer_id, Number(row.outstanding_centavos)]));
    res.json({ data: customers.map((customer) => ({
      ...customer, outstanding_centavos: balanceByCustomer.get(customer.id) ?? 0,
    })) });
  });

  r.post('/customers', requireAuth, validate({ body: customerCreate }), async (req, res) => {
    const b = req.valid.body;
    const rows = unwrap(await db.from('customers').insert({
      name: b.name, nickname_address: b.nickname_address,
      credit_limit_centavos: b.credit_limit_centavos,
    }).select('id, name, nickname_address, credit_limit_centavos, created_at'));
    res.status(201).json({ data: { ...rows[0], outstanding_centavos: 0 } });
  });

  r.delete('/customers/:id', requireAuth, validate({ params: idParam }), async (req, res) => {
    const data = unwrap(await db.rpc('archive_paid_customer', {
      p_customer_id: req.valid.params.id,
    }));
    res.json({ data });
  });

  r.patch('/customers/:id', requireAuth,
    validate({ params: idParam, body: customerUpdate }), async (req, res) => {
      const { data, error } = await db.from('customers').update(req.valid.body)
        .eq('id', req.valid.params.id)
        .select('id, name, nickname_address, credit_limit_centavos, created_at')
        .maybeSingle();
      unwrap({ error });
      if (!data) throw new AppError(404, 'NOT_FOUND', 'Customer not found.');
      res.json({ data });
    });

  r.get('/customers/:id/credit', requireAuth, validate({ params: idParam }), async (req, res) => {
    const customer = unwrap(await db.from('customers')
      .select('id, name, nickname_address, credit_limit_centavos, created_at')
      .eq('id', req.valid.params.id).maybeSingle());
    if (!customer) throw new AppError(404, 'NOT_FOUND', 'Customer not found.');
    const sales = unwrap(await db.from('sales')
      .select('id, txn_no, created_at, total_centavos, cashier:profiles(full_name), void:sale_voids(voided_at), items:sale_items(product_id, product_name, qty, unit_price_centavos, line_total_centavos, sale_unit, units_per_sale)')
      .is('void', null)
      .eq('customer_id', customer.id).eq('payment_method', 'utang')
      .order('created_at', { ascending: false }));
    const ledger = sales.length
      ? unwrap(await db.from('credit_ledger')
        .select('id, sale_id, entry_type, payment_method, amount_centavos, created_at, cashier:profiles(full_name)')
        .in('sale_id', sales.map((sale) => sale.id))
        .order('created_at', { ascending: false }))
      : [];
    const entriesBySale = new Map();
    for (const entry of ledger) {
      const entries = entriesBySale.get(entry.sale_id) ?? [];
      entries.push(entry);
      entriesBySale.set(entry.sale_id, entries);
    }
    const history = sales.map((sale) => {
      const entries = entriesBySale.get(sale.id) ?? [];
      const paid = entries.filter((entry) => entry.entry_type === 'payment')
        .reduce((sum, entry) => sum + Number(entry.amount_centavos), 0);
      return {
        ...sale,
        items: [...(sale.items ?? [])].sort((a, b) => a.product_name.localeCompare(b.product_name)),
        paid_centavos: paid,
        balance_centavos: Math.max(0, Number(sale.total_centavos) - paid),
        payments: entries.filter((entry) => entry.entry_type === 'payment'),
      };
    });
    res.json({ data: {
      customer: { ...customer, outstanding_centavos: history.reduce((sum, sale) => sum + sale.balance_centavos, 0) },
      sales: history,
    } });
  });

  r.post('/customers/:id/payments', requireAuth, mw.limiters.checkout,
    validate({ params: idParam, body: creditPayment }), async (req, res) => {
      const b = req.valid.body;
      const { data, error } = await db.rpc('record_credit_payment', {
        p_cashier_id: req.user.id, p_customer_id: req.valid.params.id,
        p_sale_id: b.sale_id, p_amount_centavos: b.amount_centavos,
        p_payment_method: b.payment_method,
        p_idempotency_key: b.idempotency_key,
      });
      res.status(201).json({ data: unwrap({ data, error }) });
    });

  // "Did my checkout commit?" Only committed sales are visible. committed:false means nothing is saved so far;
  // if the original request is still running, re-sending the SAME key waits for it and returns that sale.
  r.get('/checkout/:key', requireAuth, validate({ params: keyParam }), async (req, res) => {
    const receipt = unwrap(await db.rpc('get_tindahan_checkout_result', {
      p_cashier_id: req.user.id, p_idempotency_key: req.valid.params.key }));
    res.json({ committed: receipt != null, receipt: receipt ? withStore(receipt) : null });
  });

  // ---- Owner business expenses (separate from product cost / inventory purchases) ----
  r.get('/expenses', requireAuth, requireOwner, validate({ query: rangeQuery }), async (req, res) => {
    const { from, to } = req.valid.query;
    if (to < from) throw new AppError(400, 'INVALID_DATE_RANGE', 'The end date is before the start date.');
    const rows = unwrap(await db.from('business_expenses')
      .select('id, expense_date, description, amount_centavos, created_at')
      .eq('owner_id', req.user.id)
      .gte('expense_date', from).lte('expense_date', to)
      .order('expense_date', { ascending: false }).order('created_at', { ascending: false }));
    res.json({ data: rows });
  });

  r.post('/expenses', requireAuth, requireOwner, validate({ body: expenseCreate }), async (req, res) => {
    const b = req.valid.body;
    const rows = unwrap(await db.from('business_expenses').insert({
      owner_id: req.user.id,
      expense_date: b.expense_date,
      description: b.description,
      amount_centavos: b.amount_centavos,
    }).select('id, expense_date, description, amount_centavos, created_at'));
    res.status(201).json({ data: rows[0] });
  });

  r.delete('/expenses/:id', requireAuth, requireOwner, validate({ params: idParam }), async (req, res) => {
    const result = await db.from('business_expenses')
      .delete({ count: 'exact' })
      .eq('id', req.valid.params.id)
      .eq('owner_id', req.user.id);
    if (result.error) throw fromDbError(result.error) ?? new AppError(500, 'EXPENSE_DELETE_FAILED', 'The expense could not be deleted.');
    res.status(204).send();
  });

  r.get('/cash-drawer', requireAuth, validate({ query: cashDrawerQuery }), async (req, res) => {
    const { date } = req.valid.query;
    const [drawer, sales, payments, expenses, voids] = await Promise.all([
      db.from('cash_drawers').select('business_date, opening_cash_centavos, counted_cash_centavos, updated_by, updated_at')
        .eq('business_date', date).maybeSingle(),
      db.from('sales').select('total_centavos, payment_method, void:sale_voids(voided_at)')
        .gte('created_at', dayStart(date)).lt('created_at', dayStart(addDays(date, 1))),
      db.from('credit_ledger').select('payment_method, amount_centavos')
        .eq('entry_type', 'payment')
        .gte('created_at', dayStart(date)).lt('created_at', dayStart(addDays(date, 1))),
      db.from('business_expenses').select('amount_centavos').eq('expense_date', date),
      db.from('sale_voids').select('refund_method, refund_centavos')
        .gte('voided_at', dayStart(date)).lt('voided_at', dayStart(addDays(date, 1))),
    ]);
    const record = unwrap(drawer);
    const saleRows = unwrap(sales);
    const paymentRows = unwrap(payments);
    const expenseRows = unwrap(expenses);
    const totals = { cash_sales_centavos: 0, ewallet_sales_centavos: 0, utang_charged_centavos: 0, hulog_cash_centavos: 0, hulog_ewallet_centavos: 0, cash_refunds_centavos: 0 };
    for (const sale of saleRows) {
      const method = sale.payment_method ?? 'cash';
      if (method === 'cash') totals.cash_sales_centavos += Number(sale.total_centavos ?? 0);
      else if (method === 'ewallet') totals.ewallet_sales_centavos += Number(sale.total_centavos ?? 0);
      else if (!sale.void) totals.utang_charged_centavos += Number(sale.total_centavos ?? 0);
    }
    // A voided sale stays in the day its money came in; the refund leaves the drawer on the day it was given.
    for (const refund of unwrap(voids)) {
      if (refund.refund_method === 'cash') totals.cash_refunds_centavos += Number(refund.refund_centavos);
      else totals.ewallet_sales_centavos -= Number(refund.refund_centavos);
    }
    for (const payment of paymentRows) {
      if (payment.payment_method === 'cash') totals.hulog_cash_centavos += Number(payment.amount_centavos ?? 0);
      else if (payment.payment_method === 'ewallet') totals.hulog_ewallet_centavos += Number(payment.amount_centavos ?? 0);
    }
    const openingCash = Number(record?.opening_cash_centavos ?? 0);
    const expenseTotal = expenseRows.reduce((sum, expense) => sum + Number(expense.amount_centavos ?? 0), 0);
    res.json({ data: {
      date,
      opening_cash_centavos: openingCash,
      counted_cash_centavos: record?.counted_cash_centavos == null ? null : Number(record.counted_cash_centavos),
      ...totals,
      cash_expenses_centavos: expenseTotal,
      expected_cash_centavos: openingCash + totals.cash_sales_centavos + totals.hulog_cash_centavos - totals.cash_refunds_centavos - expenseTotal,
    } });
  });

  r.put('/cash-drawer', requireAuth, validate({ query: cashDrawerQuery, body: cashDrawerUpdate }), async (req, res) => {
    const { date } = req.valid.query;
    const update = req.valid.body;
    const values = {
      business_date: date,
      updated_by: req.user.id,
      updated_at: new Date().toISOString(),
    };
    // Only write the fields that were sent, so saving the opening cash keeps an existing count.
    if (update.opening_cash_centavos !== undefined) values.opening_cash_centavos = update.opening_cash_centavos;
    if (update.counted_cash_centavos !== undefined) values.counted_cash_centavos = update.counted_cash_centavos;
    const rows = unwrap(await db.from('cash_drawers').upsert(values, { onConflict: 'business_date' })
      .select('business_date, opening_cash_centavos, counted_cash_centavos, updated_by, updated_at'));
    res.json({ data: rows[0] });
  });

  // ---- Sales history ----
  r.get('/sales', requireAuth, validate({ query: salesQuery }), async (req, res) => {
    const { page, pageSize, from, to } = req.valid.query;
    if (from && to && to < from) throw new AppError(400, 'INVALID_DATE_RANGE', 'The end date is before the start date.');
    const build = () => {
      let q = db.from('sales').select(SALE_COLS, { count: 'exact' });
      if (req.user.role !== 'owner') q = q.eq('cashier_id', req.user.id);   // cashiers: their own sales only
      if (from) q = q.gte('created_at', dayStart(from));
      if (to) q = q.lt('created_at', dayStart(addDays(to, 1)));
      return q.order('created_at', { ascending: false }).order('id');
    };
    const { data, total } = await paged(build, page, pageSize);
    res.json({ data, page, pageSize, total });
  });

  r.get('/sales/:id', requireAuth, validate({ params: idParam }), async (req, res) => {
    let q = db.from('sales').select(`${SALE_COLS}, items:sale_items(product_id, product_name, qty, unit_price_centavos, line_total_centavos, sale_unit, units_per_sale)`)
      .eq('id', req.valid.params.id);
    if (req.user.role !== 'owner') q = q.eq('cashier_id', req.user.id);
    const row = unwrap(await q.maybeSingle());
    if (!row) throw new AppError(404, 'NOT_FOUND', 'Sale not found.');   // same answer whether it exists or not
    row.items.sort((a, b) => a.product_name.localeCompare(b.product_name));
    res.json({ data: withStore(row) });
  });

  // The owner can void any sale. A cashier can void their own when an owner types in their PIN.
  r.post('/sales/:id/void', requireAuth, mw.limiters.checkout, validate({ params: idParam, body: voidBody }), async (req, res) => {
    const { id } = req.valid.params;
    const b = req.valid.body;
    let approvedBy = req.user.id;
    if (req.user.role !== 'owner') {
      const own = unwrap(await db.from('sales').select('id').eq('id', id).eq('cashier_id', req.user.id).maybeSingle());
      if (!own) throw new AppError(404, 'NOT_FOUND', 'Sale not found.');
      if (!b.owner_pin) throw new AppError(422, 'OWNER_PIN_REQUIRED', 'Ask the owner to enter their PIN.');
      const owners = unwrap(await db.from('profiles').select('id, pin:staff_pins(profile_id)').eq('role', 'owner').eq('is_active', true))
        .filter((owner) => owner.pin);
      if (!owners.length) throw new AppError(422, 'OWNER_PIN_NOT_SET', 'The owner has not set a PIN yet. They can set one in My account.');
      approvedBy = await checkPin(db, owners.map((owner) => owner.id), b.owner_pin);
    }
    const data = unwrap(await db.rpc('void_sale', {
      p_actor: req.user.id, p_approved_by: approvedBy, p_sale_id: id,
      p_reason: b.reason, p_refund_method: b.refund_method, p_restock: b.restock,
    }));
    res.json({ data });
  });

  r.get('/reports/daily-sales', requireAuth, requireOwner, validate({ query: rangeQuery }), async (req, res) => {
    const { from, to } = req.valid.query;
    const rows = unwrap(await db.rpc('daily_sales_summary', { p_actor: req.user.id, p_from: from, p_to: to }));
    res.json({ data: rows });
  });

  r.get('/reports/product-sales', requireAuth, requireOwner, async (req, res) => {
    const to = manilaToday();
    const from = addDays(to, -29);
    const afterTo = addDays(to, 1);
    const productTotals = new Map();
    const categoryTotals = new Map();
    const salesPageSize = 100;
    const itemsPageSize = 1000;

    for (let salesOffset = 0; ; salesOffset += salesPageSize) {
      const sales = unwrap(await db.from('sales').select('id, void:sale_voids(voided_at)').is('void', null)
        .gte('created_at', dayStart(from)).lt('created_at', dayStart(afterTo))
        .order('created_at').order('id')
        .range(salesOffset, salesOffset + salesPageSize - 1));
      if (sales.length === 0) break;
      const saleIds = sales.map((sale) => sale.id);

      for (let itemOffset = 0; ; itemOffset += itemsPageSize) {
        const items = unwrap(await db.from('sale_items')
          .select('product_id, product_name, qty, units_per_sale, line_total_centavos')
          .in('sale_id', saleIds).order('sale_id').order('product_id')
          .range(itemOffset, itemOffset + itemsPageSize - 1));
        if (items.length === 0) break;

        const productIds = [...new Set(items.map((item) => item.product_id).filter(Boolean))];
        const productsById = new Map();
        for (let productOffset = 0; productOffset < productIds.length; productOffset += 100) {
          const products = unwrap(await db.from('products').select('id, name, category')
            .in('id', productIds.slice(productOffset, productOffset + 100)));
          for (const product of products) productsById.set(product.id, product);
        }

        for (const item of items) {
          const product = productsById.get(item.product_id);
          const productKey = item.product_id ?? item.product_name;
          const productTotal = productTotals.get(productKey) ?? {
            product_id: item.product_id,
            product_name: product?.name ?? item.product_name,
            qty_sold: 0,
            total_centavos: 0,
          };
          productTotal.qty_sold += Number(item.qty) * Number(item.units_per_sale ?? 1);
          productTotal.total_centavos += Number(item.line_total_centavos);
          productTotals.set(productKey, productTotal);

          const category = product?.category?.trim() || 'Uncategorized';
          const categoryTotal = categoryTotals.get(category) ?? { category, qty_sold: 0, total_centavos: 0 };
          categoryTotal.qty_sold += Number(item.qty) * Number(item.units_per_sale ?? 1);
          categoryTotal.total_centavos += Number(item.line_total_centavos);
          categoryTotals.set(category, categoryTotal);
        }

        if (items.length < itemsPageSize) break;
      }

      if (sales.length < salesPageSize) break;
    }

    const products = [...productTotals.values()]
      .sort((a, b) => b.qty_sold - a.qty_sold || b.total_centavos - a.total_centavos || a.product_name.localeCompare(b.product_name))
      .slice(0, 10);
    const categories = [...categoryTotals.values()]
      .sort((a, b) => b.total_centavos - a.total_centavos || a.category.localeCompare(b.category));
    res.json({ data: { from, to, products, categories } });
  });

  r.get('/reports/period-sales', requireAuth, validate({ query: periodSalesQuery }), async (req, res) => {
    const { from, to, period } = req.valid.query;
    const owner = req.user.role === 'owner';
    if (to < from) throw new AppError(400, 'INVALID_DATE_RANGE', 'The end date is before the start date.');

    const totals = new Map();
    const reconciliation = {
      cash_sales_centavos: 0,
      ewallet_sales_centavos: 0,
      utang_charged_centavos: 0,
      hulog_cash_centavos: 0,
      hulog_ewallet_centavos: 0,
      business_expenses_centavos: 0,
    };
    const productTotals = new Map();
    const pageSize = 100;
    for (let offset = 0; ; offset += pageSize) {
      let query = db.from('sales').select('id, created_at, total_centavos, payment_method, void:sale_voids(voided_at)')
        .gte('created_at', dayStart(from)).lt('created_at', dayStart(addDays(to, 1)));
      if (req.user.role !== 'owner') query = query.eq('cashier_id', req.user.id);
      const allSales = unwrap(await query.order('created_at').order('id').range(offset, offset + pageSize - 1));
      if (allSales.length === 0) break;
      for (const sale of allSales) {
        // Money that came in; refunds are taken off below, on the day they were given. Voided Utang was never money.
        const method = sale.payment_method ?? 'cash';
        if (sale.void && method === 'utang') continue;
        const field = method === 'cash' ? 'cash_sales_centavos' : method === 'ewallet' ? 'ewallet_sales_centavos' : 'utang_charged_centavos';
        reconciliation[field] += Number(sale.total_centavos ?? 0);
      }
      const sales = allSales.filter((sale) => !sale.void);

      const saleIds = sales.map((sale) => sale.id);
      const saleItems = saleIds.length
        // Cost data is private to owners. Cashiers may see their own sales summary,
        // but their response must never include cost-derived margin information.
        ? unwrap(await db.from('sale_items')
          .select(`sale_id, product_id, product_name, qty, units_per_sale, line_total_centavos${owner ? `, ${SALE_COST}` : ''}`)
          .in('sale_id', saleIds))
        : [];
      const itemQtyBySale = new Map();
      const profitBySale = new Map();     // owner only: profit of the items whose cost is known
      const uncostedBySale = new Map();   // owner only: sales amount of the items whose cost is not known
      for (const item of saleItems) {
        const qty = Number(item.qty || 0) * Number(item.units_per_sale ?? 1);
        itemQtyBySale.set(item.sale_id, (itemQtyBySale.get(item.sale_id) ?? 0) + qty);
        if (owner) {
          const cost = item.cost?.unit_cost_centavos;   // missing for custom items and when the cost was never known
          const amount = Number(item.line_total_centavos ?? 0);
          if (cost == null) uncostedBySale.set(item.sale_id, (uncostedBySale.get(item.sale_id) ?? 0) + amount);
          else profitBySale.set(item.sale_id, (profitBySale.get(item.sale_id) ?? 0) + amount - qty * Number(cost));
        }
      }

      for (const sale of sales) {
        const bucket = periodStart(manilaDate(sale.created_at), period);
        const qtySold = itemQtyBySale.get(sale.id) ?? 0;
        const total = totals.get(bucket) ?? {
          txn_count: 0, total_centavos: 0, qty_sold: 0,
          estimated_gross_profit_centavos: 0, uncosted_sales_centavos: 0, profit_complete: true, has_profit: false,
          expense_total_centavos: 0,
        };
        total.txn_count += 1;
        total.total_centavos += Number(sale.total_centavos);
        total.qty_sold += qtySold;
        if (owner) {
          // A sale with no readable items has an unknown cost too.
          const uncosted = qtySold > 0 ? (uncostedBySale.get(sale.id) ?? 0) : Number(sale.total_centavos);
          total.uncosted_sales_centavos += uncosted;
          if (uncosted > 0) total.profit_complete = false;
          if (profitBySale.has(sale.id)) {
            total.has_profit = true;
            total.estimated_gross_profit_centavos += profitBySale.get(sale.id);
          }
        }
        totals.set(bucket, total);
      }
      for (const item of saleItems) {
        const key = item.product_id ?? item.product_name;
        const product = productTotals.get(key) ?? {
          product_id: item.product_id,
          product_name: item.product_name,
          qty_sold: 0,
          total_centavos: 0,
        };
        product.qty_sold += Number(item.qty ?? 0) * Number(item.units_per_sale ?? 1);
        product.total_centavos += Number(item.line_total_centavos ?? 0);
        productTotals.set(key, product);
      }
      if (allSales.length < pageSize) break;
    }
    let refundsQuery = db.from('sale_voids').select('refund_method, refund_centavos, sale:sales!inner(cashier_id)')
      .gte('voided_at', dayStart(from)).lt('voided_at', dayStart(addDays(to, 1)));
    if (!owner) refundsQuery = refundsQuery.eq('sale.cashier_id', req.user.id);
    for (const refund of unwrap(await refundsQuery)) {
      reconciliation[refund.refund_method === 'cash' ? 'cash_sales_centavos' : 'ewallet_sales_centavos'] -= Number(refund.refund_centavos);
    }

    let paymentsQuery = db.from('credit_ledger').select('payment_method, amount_centavos')
      .eq('entry_type', 'payment')
      .gte('created_at', dayStart(from)).lt('created_at', dayStart(addDays(to, 1)));
    if (!owner) paymentsQuery = paymentsQuery.eq('created_by', req.user.id);
    for (const payment of unwrap(await paymentsQuery)) {
      const field = payment.payment_method === 'cash' ? 'hulog_cash_centavos' : 'hulog_ewallet_centavos';
      reconciliation[field] += Number(payment.amount_centavos ?? 0);
    }

    if (owner) {
      const expenses = unwrap(await db.from('business_expenses')
        .select('expense_date, amount_centavos')
        .eq('owner_id', req.user.id)
        .gte('expense_date', from).lte('expense_date', to));
      for (const expense of expenses) {
        reconciliation.business_expenses_centavos += Number(expense.amount_centavos ?? 0);
        const bucket = periodStart(expense.expense_date, period);
        const total = totals.get(bucket) ?? {
          txn_count: 0, total_centavos: 0, qty_sold: 0,
          estimated_gross_profit_centavos: 0, uncosted_sales_centavos: 0, profit_complete: true, has_profit: false,
          expense_total_centavos: 0,
        };
        total.expense_total_centavos += Number(expense.amount_centavos);
        totals.set(bucket, total);
      }
    }
    const topProducts = [...productTotals.values()]
      .sort((a, b) => b.qty_sold - a.qty_sold || b.total_centavos - a.total_centavos || a.product_name.localeCompare(b.product_name))
      .slice(0, 10);

    const data = [...totals].sort(([a], [b]) => a.localeCompare(b))
      .map(([period_start, total]) => {
        const row = {
          period_start,
          txn_count: total.txn_count,
          total_centavos: total.total_centavos,
          qty_sold: total.qty_sold,
        };
        if (owner) {
          // Profit covers items with a known cost; it is null only when none of the sales has one.
          const gross = total.has_profit || total.profit_complete ? total.estimated_gross_profit_centavos : null;
          row.estimated_gross_profit_centavos = gross;
          row.profit_complete = total.profit_complete;
          row.uncosted_sales_centavos = total.uncosted_sales_centavos;
          row.expense_total_centavos = total.expense_total_centavos;
          row.net_profit_centavos = gross == null ? null : gross - total.expense_total_centavos;
        }
        return row;
      });
    let inventory = null;
    if (req.user.role === 'owner') {
      const inventoryPageSize = 1000;
      const products = [];
      for (let offset = 0; ; offset += inventoryPageSize) {
        const page = unwrap(await db.from('products')
          .select('id, name, stock_qty, is_active')
          .order('name').order('id')
          .range(offset, offset + inventoryPageSize - 1));
        products.push(...page);
        if (page.length < inventoryPageSize) break;
      }
      const lowStock = unwrap(await db.from('low_stock_products').select('*').order('stock_qty').order('name').limit(100));

      const endBoundary = dayStart(addDays(to, 1));
      const endBoundaryMs = Date.parse(endBoundary);
      const movementsByProduct = new Map();
      for (let offset = 0; ; offset += inventoryPageSize) {
        const page = unwrap(await db.from('inventory_movements')
          .select('product_id, delta, created_at')
          .gte('created_at', dayStart(from))
          .order('created_at').order('id')
          .range(offset, offset + inventoryPageSize - 1));
        for (const movement of page) {
          const totals = movementsByProduct.get(movement.product_id) ?? { since_start: 0, since_end: 0 };
          const delta = Number(movement.delta);
          totals.since_start += delta;
          if (Date.parse(movement.created_at) >= endBoundaryMs) totals.since_end += delta;
          movementsByProduct.set(movement.product_id, totals);
        }
        if (page.length < inventoryPageSize) break;
      }

      const inventoryProducts = products.map((product) => {
        const current_qty = Number(product.stock_qty);
        const movements = movementsByProduct.get(product.id) ?? { since_start: 0, since_end: 0 };
        return {
          id: product.id,
          name: product.name,
          is_active: product.is_active,
          starting_qty: current_qty - movements.since_start,
          ending_qty: current_qty - movements.since_end,
          current_qty,
        };
      });
      inventory = {
        starting_date: from,
        ending_date: to,
        starting_units: inventoryProducts.reduce((sum, product) => sum + product.starting_qty, 0),
        ending_units: inventoryProducts.reduce((sum, product) => sum + product.ending_qty, 0),
        current_units: inventoryProducts.reduce((sum, product) => sum + product.current_qty, 0),
        products: inventoryProducts,
      };
      res.json({
        data,
        inventory,
        reconciliation,
        top_products: topProducts,
        low_stock: lowStock.map((product) => ({
          name: product.name,
          stock_qty: Number(product.stock_qty ?? 0),
          low_stock_threshold: Number(product.low_stock_threshold ?? 0),
        })),
      });
      return;
    }
    res.json({ data, inventory, reconciliation, top_products: topProducts, low_stock: [] });
  });

  return r;
}

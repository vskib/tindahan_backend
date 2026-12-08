import { Router } from 'express';
import { AppError, unwrap } from '../errors.js';
import { validate, idParam, userCreate, userUpdate } from '../validation.js';

const manilaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export function adminRoutes({ db, auth, mw, config, logger }) {
  const r = Router();
  const { requireAuth, requireOwner } = mw;

  r.get('/me', requireAuth, (req, res) => {
    const { id, full_name, role } = req.user;
    res.json({ data: { id, full_name, role, store_name: config.storeName } });
  });

  r.get('/dashboard', requireAuth, requireOwner, async (req, res) => {
    const today = manilaToday();
    const [daily, activeProducts, low, outOfStock, recent, todaySales, todayHulog] = await Promise.all([
      db.rpc('daily_sales_summary', { p_actor: req.user.id, p_from: today, p_to: today }),
      db.from('products').select('id', { count: 'exact', head: true }).eq('is_active', true),
      db.from('low_stock_products').select('*', { count: 'exact' }).order('stock_qty').order('name').limit(10),
      db.from('products').select('id', { count: 'exact', head: true }).eq('is_active', true).eq('stock_qty', 0),
      db.from('sales').select('id, txn_no, created_at, total_centavos, cashier:profiles(full_name)')
        .order('created_at', { ascending: false }).limit(10),
      db.from('sales').select('id, total_centavos, payment_method')
        .gte('created_at', `${today}T00:00:00+08:00`)
        .lt('created_at', `${addDays(today, 1)}T00:00:00+08:00`),
      db.from('credit_ledger').select('entry_type, payment_method, amount_centavos')
        .eq('entry_type', 'payment')
        .gte('created_at', `${today}T00:00:00+08:00`)
        .lt('created_at', `${addDays(today, 1)}T00:00:00+08:00`),
    ]);
    const todayRow = unwrap(daily)[0];
    unwrap({ error: activeProducts.error }); unwrap({ error: low.error });
    unwrap({ error: outOfStock.error }); unwrap({ error: recent.error });
    unwrap({ error: todaySales.error });
    unwrap({ error: todayHulog.error });
    const todayRows = todaySales.data ?? [];
    const saleIds = todayRows.map((sale) => sale.id);
    const saleItems = saleIds.length
      ? unwrap(await db.from('sale_items').select('sale_id, product_id, qty, units_per_sale, line_total_centavos').in('sale_id', saleIds))
      : [];
    const productIds = [...new Set(saleItems.map((item) => item.product_id).filter(Boolean))];
    const costs = productIds.length
      ? unwrap(await db.from('product_costs').select('product_id, cost_centavos').in('product_id', productIds))
      : [];
    const costByProduct = new Map(costs.map((row) => [row.product_id, Number(row.cost_centavos)]));
    const completeBySale = new Map(todayRows.map((sale) => [sale.id, true]));
    let profit = 0;
    for (const item of saleItems) {
      const cost = costByProduct.get(item.product_id);
      if (cost == null || cost <= 0) completeBySale.set(item.sale_id, false);
      else if (completeBySale.get(item.sale_id)) {
        profit += Number(item.line_total_centavos) - cost * Number(item.qty) * Number(item.units_per_sale ?? 1);
      }
    }
    if (saleItems.length === 0 && todayRows.length > 0) {
      for (const sale of todayRows) completeBySale.set(sale.id, false);
    }
    const profitComplete = [...completeBySale.values()].every(Boolean);
    const paymentTotals = { cash: 0, ewallet: 0, utang: 0 };
    for (const sale of todayRows) {
      const method = sale.payment_method ?? 'cash';
      paymentTotals[method] = (paymentTotals[method] ?? 0) + Number(sale.total_centavos);
    }
    for (const payment of todayHulog.data ?? []) {
      paymentTotals[payment.payment_method] = (paymentTotals[payment.payment_method] ?? 0) + Number(payment.amount_centavos);
    }
    const activeCount = activeProducts.count ?? 0;
    const lowCount = low.count ?? 0;
    const outOfStockCount = outOfStock.count ?? 0;
    res.json({ data: {
      date: today,
      today_total_centavos: Number(todayRow?.total_centavos ?? 0),
      today_estimated_gross_profit_centavos: profitComplete ? profit : null,
      today_profit_complete: profitComplete,
      today_payment_totals: paymentTotals,
      today_transactions: Number(todayRow?.txn_count ?? 0),
      active_products: activeCount,
      low_stock_count: lowCount,
      inventory_status: {
        available_count: Math.max(0, activeCount - lowCount),
        low_stock_count: Math.max(0, lowCount - outOfStockCount),
        out_of_stock_count: outOfStockCount,
      },
      low_stock: low.data,
      recent_sales: recent.data,
    } });
  });

  // ---- Account management (owner only) ----
  r.get('/users', requireAuth, requireOwner, async (req, res) => {
    const rows = unwrap(await db.from('profiles').select('id, full_name, role, is_active, created_at').order('created_at'));
    const emails = await Promise.all(rows.map((p) => auth.getEmail(p.id).catch(() => null)));
    res.json({ data: rows.map((p, i) => ({ ...p, email: emails[i] })) });
  });

  r.post('/users', requireAuth, requireOwner, mw.limiters.admin, validate({ body: userCreate }), async (req, res) => {
    const { email, password, full_name } = req.valid.body;
    const id = await auth.createUser({ email, password, full_name });
    const { error } = await db.from('profiles').insert({ id, full_name, role: 'cashier' });
    if (error) {
      await Promise.resolve(auth.deleteUser(id)).catch((e) => logger.error('[users] cleanup failed', e?.message));
      logger.error('[users] profile insert failed', error.code, error.message);
      throw new AppError(500, 'INTERNAL_ERROR', 'The account could not be created. Please try again.');
    }
    res.status(201).json({ data: { id, email, full_name, role: 'cashier', is_active: true } });
  });

  r.patch('/users/:id', requireAuth, requireOwner, mw.limiters.admin,
    validate({ params: idParam, body: userUpdate }), async (req, res) => {
      const { id } = req.valid.params;
      const { full_name, is_active } = req.valid.body;
      if (id === req.user.id && is_active === false) {
        throw new AppError(400, 'CANNOT_DISABLE_SELF', 'You cannot disable your own account.');
      }
      const patch = {};
      if (full_name !== undefined) patch.full_name = full_name;
      if (is_active !== undefined) patch.is_active = is_active;
      const { data, error } = await db.from('profiles').update(patch).eq('id', id).select('id, full_name, role, is_active').maybeSingle();
      unwrap({ error });
      if (!data) throw new AppError(404, 'NOT_FOUND', 'Account not found.');
      if (is_active !== undefined) {
        // Also stop the account from signing in again. Requests are already blocked by the is_active check.
        await Promise.resolve(auth.setBanned(id, !is_active)).catch((e) => logger.error('[users] ban update failed', e?.message));
      }
      res.json({ data });
    });

  return r;
}

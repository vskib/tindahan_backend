import { Router } from 'express';
import { AppError, unwrap } from '../errors.js';
import { fetchAll, fetchByIds } from '../bulk.js';
import { addDays, dayStart, manilaToday } from '../cashDays.js';
import { SALE_COST } from '../saleCost.js';
import { checkPin, hashPin } from '../pins.js';
import { validate, idParam, userCreate, userUpdate, pinBody, pinSwitchBody, backupParam, backupQuery } from '../validation.js';


const BACKUP_ROWS = 1000;
export const BACKUP_TABLES = {   // name: [unique column used to continue, columns]
  products: ['id', '*'], product_costs: ['product_id', '*'], product_categories: ['id', '*'],
  sales: ['id', '*'], sale_items: ['id', '*'], sale_item_costs: ['sale_item_id', '*'], sale_voids: ['sale_id', '*'],
  customers: ['id', '*'], credit_ledger: ['id', '*'], inventory_movements: ['id', '*'],
  business_expenses: ['id', '*'], cash_drawers: ['business_date', '*'], cash_movements: ['id', '*'],
  profiles: ['id', 'id, full_name, role, is_active, created_at'],
};

export function adminRoutes({ db, auth, mw, config, logger }) {
  const r = Router();
  const { requireAuth, requireOwner } = mw;

  r.get('/me', requireAuth, (req, res) => {
    const { id, full_name, role } = req.user;
    res.json({ data: { id, full_name, role, store_name: config.storeName } });
  });

  r.get('/dashboard', requireAuth, requireOwner, async (req, res) => {
    const today = manilaToday();
    const [daily, activeProducts, low, outOfStock, recent, allToday, todayHulog, todayVoids] = await Promise.all([
      db.rpc('daily_sales_summary', { p_actor: req.user.id, p_from: today, p_to: today }),
      db.from('products').select('id', { count: 'exact', head: true }).eq('is_active', true),
      db.from('low_stock_products').select('*', { count: 'exact' }).order('stock_qty').order('name').limit(10),
      db.from('products').select('id', { count: 'exact', head: true }).eq('is_active', true).eq('stock_qty', 0),
      db.from('sales').select('id, txn_no, created_at, total_centavos, cashier:profiles(full_name), void:sale_voids(voided_at)')
        .order('created_at', { ascending: false }).limit(10),
      fetchAll(() => db.from('sales').select('id, total_centavos, payment_method, void:sale_voids(voided_at)')
        .gte('created_at', dayStart(today)).lt('created_at', dayStart(addDays(today, 1))).order('id')),
      db.from('credit_ledger').select('entry_type, payment_method, amount_centavos')
        .eq('entry_type', 'payment').gte('created_at', dayStart(today)).lt('created_at', dayStart(addDays(today, 1))),
      db.from('sale_voids').select('refund_method, refund_centavos')
        .gte('voided_at', dayStart(today)).lt('voided_at', dayStart(addDays(today, 1))),
    ]);
    const todayRow = unwrap(daily)[0];
    unwrap({ error: activeProducts.error }); unwrap({ error: low.error });
    unwrap({ error: outOfStock.error }); unwrap({ error: recent.error });
    unwrap({ error: todayHulog.error });
    const todayRows = allToday.filter((sale) => !sale.void);
    const saleIds = todayRows.map((sale) => sale.id);
    const saleItems = await fetchByIds(saleIds, (ids) => db.from('sale_items')
      .select(`sale_id, qty, units_per_sale, line_total_centavos, ${SALE_COST}`).in('sale_id', ids).order('id'));
    let profit = 0;         // items whose cost is known
    let costedSales = 0;    // the sales amount that profit covers
    for (const item of saleItems) {
      const cost = item.cost?.unit_cost_centavos;
      if (cost != null) {
        costedSales += Number(item.line_total_centavos);
        profit += Number(item.line_total_centavos) - Number(cost) * Number(item.qty) * Number(item.units_per_sale ?? 1);
      }
    }
    const todaySalesTotal = todayRows.reduce((sum, sale) => sum + Number(sale.total_centavos), 0);
    const uncostedSales = todaySalesTotal - costedSales;
    const profitComplete = uncostedSales === 0;
    const paymentTotals = { cash: 0, ewallet: 0, utang: 0 };
    // Money that came in, less money given back today. Voided Utang was never money, so it is left out.
    for (const sale of allToday) {
      if (sale.void && sale.payment_method === 'utang') continue;
      const method = sale.payment_method ?? 'cash';
      paymentTotals[method] = (paymentTotals[method] ?? 0) + Number(sale.total_centavos);
    }
    for (const payment of todayHulog.data ?? []) {
      paymentTotals[payment.payment_method] = (paymentTotals[payment.payment_method] ?? 0) + Number(payment.amount_centavos);
    }
    for (const refund of unwrap(todayVoids)) paymentTotals[refund.refund_method] -= Number(refund.refund_centavos);
    const activeCount = activeProducts.count ?? 0;
    const lowCount = low.count ?? 0;
    const outOfStockCount = outOfStock.count ?? 0;
    res.json({ data: {
      date: today,
      today_total_centavos: Number(todayRow?.total_centavos ?? 0),
      today_estimated_gross_profit_centavos: profitComplete || costedSales > 0 ? profit : null,
      today_uncosted_sales_centavos: uncostedSales,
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

  // ---- Staff PINs: quick cashier switching on a shared phone, and owner approval of voids ----
  r.get('/staff/pins', requireAuth, async (req, res) => {
    const pins = unwrap(await db.from('staff_pins').select('profile_id'));
    const rows = pins.length ? unwrap(await db.from('profiles').select('id, full_name, role')
      .in('id', pins.map((p) => p.profile_id)).eq('is_active', true).order('full_name')) : [];
    res.json({ data: {
      has_pin: rows.some((p) => p.id === req.user.id),
      owner_has_pin: rows.some((p) => p.role === 'owner'),
      cashiers: rows.filter((p) => p.role === 'cashier' && p.id !== req.user.id).map(({ id, full_name }) => ({ id, full_name })),
    } });
  });

  r.put('/me/pin', requireAuth, mw.limiters.admin, validate({ body: pinBody }), async (req, res) => {
    unwrap(await db.from('staff_pins').upsert({
      profile_id: req.user.id, pin_hash: await hashPin(req.valid.body.pin),
      failed_attempts: 0, locked_until: null, updated_at: new Date().toISOString(),
    }));
    res.status(204).send();
  });

  // Only from a device where staff are already signed in, and only INTO a cashier account: the owner always uses the password.
  r.post('/staff/switch', requireAuth, mw.limiters.admin, validate({ body: pinSwitchBody }), async (req, res) => {
    const { profile_id, pin } = req.valid.body;
    const target = unwrap(await db.from('profiles').select('id, pin:staff_pins(profile_id)')
      .eq('id', profile_id).eq('role', 'cashier').eq('is_active', true).maybeSingle());
    if (!target?.pin) throw new AppError(404, 'NOT_FOUND', 'That cashier has no PIN yet. They can set one in My account.');
    await checkPin(db, [target.id], pin);
    const email = await auth.getEmail(target.id);
    if (!email) throw new AppError(404, 'NOT_FOUND', 'Account not found.');
    res.json({ data: { token_hash: await auth.createLoginToken(email) } });
  });

  // ---- Backup: one table at a time, in parts. PINs, emails and passwords are never included. ----
  r.get('/backup/:table', requireAuth, requireOwner, validate({ params: backupParam, query: backupQuery }), async (req, res) => {
    const [key, columns] = BACKUP_TABLES[req.valid.params.table];
    let query = db.from(req.valid.params.table).select(columns).order(key).limit(BACKUP_ROWS);
    if (req.valid.query.after) query = query.gt(key, req.valid.query.after);   // sales made meanwhile cannot shift the parts
    const data = unwrap(await query);
    res.json({ data, next: data.length === BACKUP_ROWS ? data.at(-1)[key] : null });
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
      throw new AppError(500, 'INTERNAL_ERROR', 'The account was not created. Please try again.');
    }
    res.status(201).json({ data: { id, email, full_name, role: 'cashier', is_active: true } });
  });

  r.patch('/users/:id', requireAuth, requireOwner, mw.limiters.admin,
    validate({ params: idParam, body: userUpdate }), async (req, res) => {
      const { id } = req.valid.params;
      const { full_name, is_active, email, password } = req.valid.body;
      if (id === req.user.id && is_active === false) {
        throw new AppError(400, 'CANNOT_DISABLE_SELF', 'You cannot turn off your own account.');
      }
      if (password !== undefined || email !== undefined) {
        const target = unwrap(await db.from('profiles').select('role').eq('id', id).maybeSingle());
        if (target?.role !== 'cashier') throw new AppError(400, 'NOT_A_CASHIER', 'Only a cashier’s email and password can be changed here.');
        if (email !== undefined) await auth.setEmail(id, email);
        if (password !== undefined) await auth.setPassword(id, password);
        if (full_name === undefined && is_active === undefined) return res.status(204).send();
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

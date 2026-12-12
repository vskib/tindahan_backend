import { unwrap } from './errors.js';
import { fetchAll } from './bulk.js';

// Business days are Philippine local days (UTC+8, no DST).
export const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const dayStart = (ymd) => `${ymd}T00:00:00+08:00`;
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' });
export const manilaDate = (iso) => dayFormat.format(new Date(iso));
export const manilaToday = () => dayFormat.format(new Date());

const emptyDay = (date) => ({
  date, opening_cash_centavos: 0, counted_cash_centavos: null,
  cash_sales_centavos: 0, ewallet_sales_centavos: 0, utang_charged_centavos: 0,
  hulog_cash_centavos: 0, hulog_ewallet_centavos: 0, cash_refunds_centavos: 0,
  cash_expenses_centavos: 0, cash_taken_centavos: 0, cash_added_centavos: 0,
});

/**
 * The cash drawer of each day, oldest first. Only days with something in them are returned.
 * Every day is worked out by itself: its own opening cash, its own movements and its own count.
 */
export async function loadCashDays(db, from, to) {
  const start = dayStart(from);
  const end = dayStart(addDays(to, 1));
  const [drawers, sales, payments, expenses, voids, movements] = await Promise.all([
    fetchAll(() => db.from('cash_drawers').select('business_date, opening_cash_centavos, counted_cash_centavos')
      .gte('business_date', from).lte('business_date', to).order('business_date')),
    fetchAll(() => db.from('sales').select('created_at, total_centavos, payment_method, void:sale_voids(voided_at)')
      .gte('created_at', start).lt('created_at', end).order('id')),
    fetchAll(() => db.from('credit_ledger').select('created_at, payment_method, amount_centavos')
      .eq('entry_type', 'payment').gte('created_at', start).lt('created_at', end).order('id')),
    fetchAll(() => db.from('business_expenses').select('expense_date, amount_centavos')
      .gte('expense_date', from).lte('expense_date', to).order('id')),
    fetchAll(() => db.from('sale_voids').select('voided_at, refund_method, refund_centavos')
      .gte('voided_at', start).lt('voided_at', end).order('sale_id')),
    fetchAll(() => db.from('cash_movements').select('business_date, kind, amount_centavos')
      .gte('business_date', from).lte('business_date', to).order('id')),
  ]);
  const days = new Map();
  const dayOf = (date) => {
    if (!days.has(date)) days.set(date, emptyDay(date));
    return days.get(date);
  };
  for (const drawer of drawers) {
    const day = dayOf(drawer.business_date);
    day.opening_cash_centavos = Number(drawer.opening_cash_centavos);
    day.counted_cash_centavos = drawer.counted_cash_centavos == null ? null : Number(drawer.counted_cash_centavos);
  }
  for (const sale of sales) {
    const method = sale.payment_method ?? 'cash';
    if (sale.void && method === 'utang') continue;   // never was money
    const field = method === 'cash' ? 'cash_sales_centavos' : method === 'ewallet' ? 'ewallet_sales_centavos' : 'utang_charged_centavos';
    dayOf(manilaDate(sale.created_at))[field] += Number(sale.total_centavos);
  }
  // A voided sale stays in the day its money came in; the refund leaves the drawer on the day it was given.
  for (const refund of voids) {
    const day = dayOf(manilaDate(refund.voided_at));
    if (refund.refund_method === 'cash') day.cash_refunds_centavos += Number(refund.refund_centavos);
    else day.ewallet_sales_centavos -= Number(refund.refund_centavos);
  }
  for (const payment of payments) {
    dayOf(manilaDate(payment.created_at))[payment.payment_method === 'cash' ? 'hulog_cash_centavos' : 'hulog_ewallet_centavos'] += Number(payment.amount_centavos);
  }
  for (const expense of expenses) dayOf(expense.expense_date).cash_expenses_centavos += Number(expense.amount_centavos);
  for (const move of movements) {
    dayOf(move.business_date)[move.kind === 'added' ? 'cash_added_centavos' : 'cash_taken_centavos'] += Number(move.amount_centavos);
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).map(withExpected);
}

const withExpected = (day) => ({
  ...day,
  expected_cash_centavos: day.opening_cash_centavos + day.cash_sales_centavos + day.hulog_cash_centavos + day.cash_added_centavos
    - day.cash_refunds_centavos - day.cash_expenses_centavos - day.cash_taken_centavos,
});

export async function loadCashDay(db, date) {
  const [days, movements] = await Promise.all([
    loadCashDays(db, date, date),
    db.from('cash_movements').select('id, kind, amount_centavos, note, created_at, by:profiles(full_name)')
      .eq('business_date', date).order('created_at'),
  ]);
  return { ...(days[0] ?? withExpected(emptyDay(date))), movements: unwrap(movements) };
}

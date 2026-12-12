export class AppError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const peso = (centavos) => '₱' + (Number(centavos) / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function parseDetail(error) {
  try { return JSON.parse(error.details ?? ''); } catch { return {}; }
}

// Business error codes raised by the database functions (SQLSTATE P0001, code in the message).
const BUSINESS = {
  FORBIDDEN: () => [403, 'You are not allowed to do that.'],
  INVALID_CART: () => [400, 'Something is wrong with this order. Clear it and add the items again.'],
  INVALID_CASH: () => [400, 'Check the cash received. Enter an amount such as 100 or 100.50.'],
  INVALID_PAYMENT_METHOD: () => [400, 'Choose Cash, GCash / Maya, or Utang.'],
  INVALID_CUSTOMER: () => [404, 'Choose a customer from the Utang list.'],
  CUSTOMER_NOT_FOUND: () => [404, 'This customer is no longer on the list. Refresh the page.'],
  CUSTOMER_HAS_BALANCE: (d) => [409, `This customer still owes ${peso(d.outstanding_centavos)}. Record the payment first.`],
  SALE_NOT_FOUND: () => [404, 'Sale not found.'],
  INVALID_VOID: () => [400, 'Add a reason and choose how the money was returned.'],
  INVALID_OFFLINE_SALE: () => [400, 'This sale is more than 60 days old, so it can no longer be added.'],
  INVALID_CREDIT_SALE: () => [404, 'This Utang was already paid or removed. Refresh the page.'],
  INVALID_PAYMENT: () => [400, 'Enter how much was paid, such as 100 or 100.50.'],
  INVALID_QUANTITY: () => [400, 'Check the quantity and enter it again.'],
  INVALID_REASON: () => [400, 'Choose a reason from the list.'],
  NOTE_REQUIRED: () => [400, 'Add a short note that says why.'],
  INVALID_NOTE: () => [400, 'The note is too long. Make it shorter.'],
  INVALID_PRODUCT_DATA: () => [400, 'Some product details are wrong. Check them, then try again.'],
  INVALID_DATE_RANGE: () => [400, 'Check the dates. The end date must be after the start date.'],
  INVALID_PRODUCT: () => [404, 'This product is no longer for sale. Remove it, or refresh the page.'],
  DUPLICATE_BARCODE: () => [409, 'Another product already uses this barcode.'],
  IDEMPOTENCY_KEY_REUSED: () => [409, 'This sale was already saved with different items. Check Sales history, then start a new sale.'],
  INSUFFICIENT_STOCK: (d) => {
    const available = d.sale_unit === 'pack'
      ? `${d.available} ${Number(d.available) === 1 ? 'bundle' : 'bundles'}`
      : d.available;
    return [409, d.name
      ? `Not enough ${d.name}. You have ${available}, but the order needs ${d.requested}.`
      : 'Not enough stock to complete this sale.'];
  },
  NEGATIVE_STOCK: (d) => [409, `You only have ${d.available} in stock.`],
  INSUFFICIENT_CASH: (d) => [422, d.total_centavos
    ? `Cash received (${peso(d.cash_received_centavos)}) is less than the total (${peso(d.total_centavos)}).`
    : 'Cash received is less than the total.'],
  CREDIT_LIMIT_EXCEEDED: (d) => [422, `This is over the customer’s Utang limit of ${peso(d.credit_limit_centavos)}. They already owe ${peso(d.outstanding_centavos)}.`],
  PAYMENT_EXCEEDS_BALANCE: (d) => [422, `That is more than they owe. The remaining balance is ${peso(d.balance_centavos)}.`],
};

/** Convert a Supabase/PostgREST error into an AppError if it is a known business error, else null. */
export function fromDbError(error) {
  if (!error || error.code !== 'P0001') return null;
  const build = BUSINESS[error.message];
  if (!build) return null;
  const detail = parseDetail(error);
  const [status, message] = build(detail);
  const extra = { ...(detail.product_id ? { product_id: detail.product_id } : {}) };
  return new AppError(status, error.message, message, extra);
}

/** Throw a safe AppError for any database error; unknown errors become a generic 500 (logged, never shown). */
export function unwrap({ data, error }) {
  if (error) {
    const known = fromDbError(error);
    if (known) throw known;
    const e = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong on our side. Wait a minute, then try again.');
    e.cause = error;
    throw e;
  }
  return data;
}

export function errorHandler(logger) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    if (err instanceof AppError) {
      if (err.status >= 500) logger.error('[api]', err.code, err.cause?.message ?? err.message);
      return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'BAD_JSON', message: 'Something went wrong. Refresh the page, then try again.' } });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: { code: 'TOO_LARGE', message: 'That is too much to save at once. Make it shorter, then try again.' } });
    }
    logger.error('[api] unhandled', err?.stack ?? err);          // stack stays in server logs only
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong on our side. Wait a minute, then try again.' } });
  };
}

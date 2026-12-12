import { z } from 'zod';
import { AppError } from './errors.js';

// Plain words for mistakes that have no message of their own; the built-in ones are written for programmers.
z.config({ customError: (issue) => {
  if (issue.code === 'too_small') return issue.origin === 'string' ? `Enter at least ${issue.minimum} characters.` : `Enter ${issue.minimum} or more.`;
  if (issue.code === 'too_big') return issue.origin === 'string' ? `Too long. Use ${issue.maximum} characters or fewer.` : 'That number is too big.';
  if (issue.code === 'invalid_format' && issue.format === 'email') return 'Enter an email address, such as name@gmail.com.';
  return 'Check this and enter it again.';
} });

export const validate = (schemas) => (req, res, next) => {
  req.valid = {};
  for (const part of ['params', 'query', 'body']) {
    if (!schemas[part]) continue;
    const input = part === 'body' ? (req.body ?? {}) : req[part];
    const r = schemas[part].safeParse(input);
    if (!r.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Some details are missing or wrong. Check them, then try again.', {
        fields: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    req.valid[part] = r.data;
  }
  next();
};

const id = z.guid();
const int = (min, max) => z.number().int().min(min).max(max);       // no coercion: "5" and 5.5 are rejected
const centavos = int(1, 100_000_000);                                // up to PHP 1,000,000.00
const name = z.string().trim().min(1, 'Required').max(120);
const barcode = z.string().trim().max(64).nullable().transform((v) => (v ? v : null));
const category = z.string().trim().min(1, 'Required').max(50).nullable();
const categoryOptional = z.string().trim().min(1, 'Required').max(50).nullable().optional();
const imagePath = z.string().max(100).regex(/^products\/[a-z0-9-]+\.(jpg|png|webp)$/i).nullable();
const packSize = int(2, 9999).nullable().optional();
const packPrice = int(1, 100_000_000).nullable().optional();
const saleMode = z.enum(['individual', 'bundle']);
const validSaleMode = ({ sale_mode, price_centavos, pack_size, pack_price_centavos }) => {
  if (sale_mode === 'bundle') {
    return pack_size != null && pack_price_centavos === price_centavos;
  }
  return pack_size == null && pack_price_centavos == null;
};
const pin = z.string().regex(/^\d{4,6}$/, 'Use 4 to 6 numbers.');
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a date.').refine((s) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}, 'That date does not exist. Choose another date.');

export const idParam = z.object({ id });
export const keyParam = z.object({ key: id });

export const pageQuery = {
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
};
export const productListQuery = z.object({
  ...pageQuery,
  search: z.string().trim().max(100).optional(),
  status: z.enum(['active', 'archived', 'all']).default('active'),
  category: z.string().trim().max(50).optional(),
});
export const barcodeLookupQuery = z.object({ barcode: z.string().trim().min(1).max(64) });
export const movementsQuery = z.object({ ...pageQuery, productId: id.optional() });
export const salesQuery = z.object({ ...pageQuery, from: ymd.optional(), to: ymd.optional() });
export const rangeQuery = z.object({ from: ymd, to: ymd });
export const cashDrawerQuery = z.object({ date: ymd });
export const cashDrawerUpdate = z.strictObject({
  opening_cash_centavos: int(0, 100_000_000_000).optional(),
  counted_cash_centavos: int(0, 100_000_000_000).nullable().optional(),
}).refine((value) => Object.keys(value).length > 0, 'Nothing to update');
export const cashMovementCreate = z.strictObject({
  id,
  kind: z.enum(['owner_take', 'supplier', 'added']),
  amount_centavos: centavos,
  note: z.string().trim().max(160).default(''),
});
export const periodSalesQuery = z.object({ from: ymd, to: ymd, period: z.enum(['day', 'week', 'month']) });

export const productCreate = z.strictObject({
  name,
  barcode: barcode.optional(),
  category: category.optional().nullable(),
  image_path: imagePath.optional(),
  price_centavos: centavos,
  sale_mode: saleMode.default('individual'),
  pack_size: packSize,
  pack_price_centavos: packPrice,
  cost_centavos: int(0, 100_000_000),
  initial_stock: int(0, 1_000_000).default(0),
  low_stock_threshold: int(0, 1_000_000).default(5),
  expiry_date: ymd.nullable().optional(),
}).refine(validSaleMode, {
  path: ['sale_mode'],
  message: 'Bundle products need a pack size and a pack price equal to the sale price; individual products cannot have pack fields.',
});
// PUT is a full replace of these fields. Stock is NOT editable here; use stock adjustments.
export const productUpdate = z.strictObject({
  name,
  barcode,
  category: categoryOptional,
  image_path: imagePath.optional(),
  price_centavos: centavos,
  sale_mode: saleMode.optional(),
  pack_size: packSize,
  pack_price_centavos: packPrice,
  cost_centavos: int(0, 100_000_000).optional(),
  low_stock_threshold: int(0, 1_000_000),
  expiry_date: ymd.nullable().optional(),
}).refine((value) => {
  if (value.sale_mode === undefined && value.pack_size === undefined && value.pack_price_centavos === undefined) return true;
  return validSaleMode(value);
}, {
  path: ['sale_mode'],
  message: 'Bundle products need a pack size and a pack price equal to the sale price; individual products cannot have pack fields.',
});
export const stockAdjustment = z.strictObject({
  delta: int(-1_000_000, 1_000_000).refine((n) => n !== 0, 'Cannot be zero'),
  reason: z.enum(['new_delivery', 'damaged', 'expired', 'stock_count_correction', 'other']),
  note: z.string().trim().max(500).optional(),
  expiry_date: ymd.nullable().optional(),   // earliest expiry on the shelf after this change; null clears it
});

export const categoryCreate = z.strictObject({
  name: z.string().trim().min(1, 'Required').max(50, 'Category is too long (50 characters max).'),
});

export const expenseCreate = z.strictObject({
  expense_date: ymd,
  description: name,
  amount_centavos: centavos,
});

// Strict on purpose: prices or totals sent by the browser are rejected, not silently ignored.
export const checkoutBody = z.strictObject({
  idempotency_key: id,
  items: z.array(z.union([
    z.strictObject({ product_id: id, qty: int(1, 9999) }),
    z.strictObject({ custom_name: name, custom_amount_centavos: int(1, 100_000_000) }),
  ])).min(1).max(100),
  cash_received_centavos: int(1, 100_000_000_000),
  payment_method: z.enum(['cash', 'ewallet', 'utang']).default('cash'),
  customer_id: id.nullable().optional(),
}).refine((value) => (value.payment_method === 'utang') === Boolean(value.customer_id), {
  path: ['customer_id'],
  message: 'Choose a customer for an Utang sale.',
});
// A sale that already happened without internet. Unlike checkout it carries the prices the customer was charged.
export const offlineSaleBody = z.strictObject({
  idempotency_key: id,
  sold_at: z.iso.datetime(),
  items: z.array(z.strictObject({
    product_id: id.nullable(), name, unit_price_centavos: centavos, qty: int(1, 9999), units_per_sale: int(1, 9999),
  })).min(1).max(100),
  cash_received_centavos: int(1, 100_000_000_000),
  payment_method: z.enum(['cash', 'ewallet', 'utang']),
  customer_id: id.nullable(),
});
export const voidBody = z.strictObject({
  reason: z.string().trim().min(1, 'Required').max(200),
  refund_method: z.enum(['cash', 'ewallet']),
  restock: z.boolean(),
  owner_pin: pin.optional(),
});
export const customerCreate = z.strictObject({
  name,
  nickname_address: z.string().trim().max(160).default(''),
  credit_limit_centavos: int(0, 100_000_000).nullable().default(null),
});
export const customerUpdate = z.strictObject({
  name: name.optional(),
  nickname_address: z.string().trim().max(160).optional(),
  credit_limit_centavos: int(0, 100_000_000).nullable().optional(),
}).refine((value) => Object.keys(value).length > 0, 'Nothing to update');
export const creditPayment = z.strictObject({
  sale_id: id.optional(),   // left out: pays everything the customer owes, oldest sale first
  amount_centavos: int(1, 100_000_000),
  payment_method: z.enum(['cash', 'ewallet']).default('cash'),
  idempotency_key: id,
});

export const userCreate = z.strictObject({
  email: z.email().max(254),
  password: z.string().min(10, 'At least 10 characters').max(72),
  full_name: z.string().trim().min(1).max(100),
});
export const userUpdate = z.strictObject({
  full_name: z.string().trim().min(1).max(100).optional(),
  is_active: z.boolean().optional(),
  email: z.email().max(254).optional(),
  password: z.string().min(10, 'At least 10 characters').max(72).optional(),
}).refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export const backupParam = z.object({ table: z.enum([
  'products', 'product_costs', 'product_categories', 'sales', 'sale_items', 'sale_item_costs', 'sale_voids', 'customers',
  'credit_ledger', 'inventory_movements', 'business_expenses', 'cash_drawers', 'cash_movements', 'profiles',
]) });
export const backupQuery = z.object({ after: z.union([id, ymd]).optional() });
export const pinBody = z.strictObject({ pin });
export const pinSwitchBody = z.strictObject({ profile_id: id, pin });

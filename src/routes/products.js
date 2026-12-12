import { Router } from 'express';
import { AppError, unwrap } from '../errors.js';
import { paged } from '../paging.js';
import {
  validate, idParam, productListQuery, barcodeLookupQuery, movementsQuery, productCreate, productUpdate, stockAdjustment, categoryCreate,
} from '../validation.js';

const manilaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
const EXPIRY_WARNING_DAYS = 30;
const PRODUCT_COLS = 'id, name, barcode, category, image_path, price_centavos, sale_mode, pack_size, pack_price_centavos, stock_qty, low_stock_threshold, expiry_date, is_active, created_at, updated_at';

/** Keep only characters that are safe inside a PostgREST filter value (no commas, parens, quotes, wildcards). */
export const cleanSearch = (s) => s.replace(/[^\p{L}\p{N} .\-'&/#]/gu, '').trim();

export function productRoutes({ db, mw }) {
  const r = Router();
  const { requireAuth, requireOwner } = mw;

  async function withCosts(rows) {
    if (rows.length === 0) return rows;
    const costs = unwrap(await db.from('product_costs').select('product_id, cost_centavos')
      .in('product_id', rows.map((p) => p.id)));
    const map = new Map(costs.map((c) => [c.product_id, c.cost_centavos]));
    return rows.map((p) => ({ ...p, cost_centavos: map.get(p.id) ?? null }));
  }

  r.get('/product-categories', requireAuth, async (req, res) => {
    const rows = unwrap(await db.from('product_categories').select('id, name').order('name'));
    res.json({ data: rows });
  });

  r.post('/product-categories', requireAuth, requireOwner,
    validate({ body: categoryCreate }), async (req, res) => {
      const name = req.valid.body.name;
      const existing = unwrap(await db.from('product_categories').select('id')
        .ilike('name', name).maybeSingle());
      if (existing) throw new AppError(409, 'DUPLICATE_CATEGORY', 'A category with this name already exists.');
      const row = unwrap(await db.from('product_categories').insert({ name }).select('id, name').single());
      res.status(201).json({ data: row });
    });

  r.delete('/product-categories/:id', requireAuth, requireOwner,
    validate({ params: idParam }), async (req, res) => {
      const category = unwrap(await db.from('product_categories').select('id, name')
        .eq('id', req.valid.params.id).maybeSingle());
      if (!category) throw new AppError(404, 'NOT_FOUND', 'Category not found.');
      unwrap(await db.from('products').update({ category: null }).eq('category', category.name));
      unwrap(await db.from('product_categories').delete().eq('id', category.id));
      res.json({ data: { id: category.id, name: category.name } });
    });

  r.get('/products', requireAuth, validate({ query: productListQuery }), async (req, res) => {
    const { page, pageSize, search, status, category } = req.valid.query;
    const owner = req.user.role === 'owner';
    const effective = owner ? status : 'active';          // cashiers never see archived products
    const term = search ? cleanSearch(search) : '';
    const build = () => {
      let q = db.from('products').select(PRODUCT_COLS, { count: 'exact' });
      if (effective === 'active') q = q.eq('is_active', true);
      if (effective === 'archived') q = q.eq('is_active', false);
      if (category) q = q.eq('category', category);
      if (term) q = q.or(`name.ilike."*${term}*",barcode.ilike."*${term}*",category.ilike."*${term}*"`);
      return q.order('name').order('id');
    };
    const { data, total } = await paged(build, page, pageSize);
    res.json({ data: owner ? await withCosts(data) : data, page, pageSize, total });
  });

  r.get('/products/by-barcode', requireAuth, validate({ query: barcodeLookupQuery }), async (req, res) => {
    const row = unwrap(await db.from('products').select(PRODUCT_COLS)
      .eq('barcode', req.valid.query.barcode).eq('is_active', true).maybeSingle());
    if (!row) throw new AppError(404, 'NOT_FOUND', 'No active product has that barcode.');
    res.json({ data: req.user.role === 'owner' ? (await withCosts([row]))[0] : row });
  });

  r.get('/products/:id', requireAuth, validate({ params: idParam }), async (req, res) => {
    const owner = req.user.role === 'owner';
    let q = db.from('products').select(PRODUCT_COLS).eq('id', req.valid.params.id);
    if (!owner) q = q.eq('is_active', true);
    const row = unwrap(await q.maybeSingle());
    if (!row) throw new AppError(404, 'NOT_FOUND', 'Product not found.');
    res.json({ data: owner ? (await withCosts([row]))[0] : row });
  });

  r.post('/products', requireAuth, requireOwner, validate({ body: productCreate }), async (req, res) => {
    const b = req.valid.body;
    const out = unwrap(await db.rpc('create_product', {
      p_actor: req.user.id, p_name: b.name, p_barcode: b.barcode ?? null, p_price_centavos: b.price_centavos,
      p_cost_centavos: b.cost_centavos, p_initial_stock: b.initial_stock, p_low_stock_threshold: b.low_stock_threshold,
    }));
    unwrap(await db.from('products').update({
      category: b.category,
      image_path: b.image_path ?? null,
      expiry_date: b.expiry_date ?? null,
      sale_mode: b.sale_mode,
      pack_size: b.pack_size ?? null,
      pack_price_centavos: b.pack_price_centavos ?? null,
    }).eq('id', out.id));
    const row = unwrap(await db.from('products').select(PRODUCT_COLS).eq('id', out.id).single());
    res.status(201).json({ data: (await withCosts([row]))[0] });
  });

  r.put('/products/:id', requireAuth, requireOwner, validate({ params: idParam, body: productUpdate }), async (req, res) => {
    const b = req.valid.body;
    const { id } = req.valid.params;
    unwrap(await db.rpc('update_product', {
      p_actor: req.user.id, p_product_id: id, p_name: b.name, p_barcode: b.barcode, p_price_centavos: b.price_centavos,
      p_cost_centavos: b.cost_centavos ?? null, p_low_stock_threshold: b.low_stock_threshold, p_is_active: null,
    }));
    if (Object.hasOwn(b, 'image_path')) {
      unwrap(await db.from('products').update({ image_path: b.image_path }).eq('id', id));
    }
    if (Object.hasOwn(b, 'expiry_date')) {
      unwrap(await db.from('products').update({ expiry_date: b.expiry_date }).eq('id', id));
    }
    if (Object.hasOwn(b, 'category')) {
      unwrap(await db.from('products').update({ category: b.category }).eq('id', id));
    }
    if (Object.hasOwn(b, 'sale_mode') || Object.hasOwn(b, 'pack_size') || Object.hasOwn(b, 'pack_price_centavos')) {
      unwrap(await db.from('products').update({
        sale_mode: b.sale_mode ?? 'individual',
        pack_size: b.pack_size ?? null,
        pack_price_centavos: b.pack_price_centavos ?? null,
      }).eq('id', id));
    }
    const row = unwrap(await db.from('products').select(PRODUCT_COLS).eq('id', id).single());
    res.json({ data: (await withCosts([row]))[0] });
  });

  for (const [path, active] of [['archive', false], ['restore', true]]) {
    r.post(`/products/:id/${path}`, requireAuth, requireOwner, validate({ params: idParam }), async (req, res) => {
      const out = unwrap(await db.rpc('set_product_active', {
        p_actor: req.user.id, p_product_id: req.valid.params.id, p_is_active: active }));
      res.json({ data: out });
    });
  }

  r.post('/products/:id/stock-adjustments', requireAuth, requireOwner,
    validate({ params: idParam, body: stockAdjustment }), async (req, res) => {
      const b = req.valid.body;
      const out = unwrap(await db.rpc('adjust_stock', {
        p_actor: req.user.id, p_product_id: req.valid.params.id, p_delta: b.delta, p_reason: b.reason, p_note: b.note ?? null }));
      if (Object.hasOwn(b, 'expiry_date')) {
        unwrap(await db.from('products').update({ expiry_date: b.expiry_date }).eq('id', req.valid.params.id));
      }
      res.status(201).json({ data: out });
    });

  r.get('/inventory/movements', requireAuth, requireOwner, validate({ query: movementsQuery }), async (req, res) => {
    const { page, pageSize, productId } = req.valid.query;
    const build = () => {
      let q = db.from('inventory_movements').select(
        'id, delta, qty_after, reason, note, sale_id, created_at, product:products(id, name), user:profiles(full_name)',
        { count: 'exact' });
      if (productId) q = q.eq('product_id', productId);
      return q.order('created_at', { ascending: false }).order('id');
    };
    const { data, total } = await paged(build, page, pageSize);
    res.json({ data, page, pageSize, total });
  });

  r.get('/inventory/expiring', requireAuth, requireOwner, async (req, res) => {
    const today = manilaToday();
    const until = new Date(Date.parse(`${today}T00:00:00Z`) + EXPIRY_WARNING_DAYS * 86_400_000).toISOString().slice(0, 10);
    const rows = unwrap(await db.from('products').select('id, name, stock_qty, expiry_date')
      .eq('is_active', true).gt('stock_qty', 0).lte('expiry_date', until)
      .order('expiry_date').order('name').limit(200));
    res.json({ data: rows.map((p) => ({ ...p, expired: p.expiry_date < today })) });
  });

  r.get('/inventory/low-stock', requireAuth, requireOwner, async (req, res) => {
    const { data, error, count } = await db.from('low_stock_products').select('*', { count: 'exact' })
      .order('stock_qty').order('name').limit(200);
    unwrap({ error });
    res.json({ data, total: count ?? 0 });
  });

  return r;
}

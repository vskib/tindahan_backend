import { unwrap } from './errors.js';

const ROWS = 1000;   // Supabase never returns more than this in one answer, and does not say when it left rows out
const IDS = 100;     // ids are sent in the web address, which stops working when it gets too long

/** Every row of a query, page by page. `build` must return a fresh query with a fixed order each time. */
export async function fetchAll(build) {
  const rows = [];
  for (let from = 0; ; from += ROWS) {
    const page = unwrap(await build().range(from, from + ROWS - 1));
    rows.push(...page);
    if (page.length < ROWS) return rows;
  }
}

/** Every row that belongs to these ids, however many there are. `build` receives one group of ids at a time. */
export async function fetchByIds(ids, build) {
  const rows = [];
  for (let i = 0; i < ids.length; i += IDS) rows.push(...await fetchAll(() => build(ids.slice(i, i + IDS))));
  return rows;
}

import { isDeepStrictEqual } from "node:util";

// This isolated global fixture has no tenant data or auth block.
const field = (name, type, extra = {}) => ({ name, type, ...extra });
export const fixture = {
  version: 2,
  entities: [
    {
      name: "Gadget",
      fields: [
        field("name", "text"),
        field("qty", "integer"),
        field("active", "boolean"),
        field("price", "decimal", { nullable: true }),
        field("sku", "text", { nullable: true }),
        field("released", "date"),
      ],
    },
    ...["Category", "Tag", "Note"].map((name) => ({
      name,
      fields: [field("name", "text")],
    })),
    { name: "Step", fields: [field("name", "text")] },
  ],
  relationships: [
    { from: "Category", to: "Gadget", type: "OneToMany", bi_directional: true },
    { from: "Gadget", to: "Note", type: "OneToMany", bi_directional: true },
    { from: "Note", to: "Step", type: "OneToMany", bi_directional: true },
    { from: "Gadget", to: "Tag", type: "ManyToMany", bi_directional: true },
  ],
};
export const seed = [
  ["Alpha", 1, true, 1, null, "2023-01-01"],
  ["Beta", 5, false, 5, "B-1", "2023-06-01"],
  ["Charlie", 10, true, 10, null, "2024-01-01"],
  ["Delta, comma", 20, false, 20, "D-1", "2024-06-01"],
  ["Echo", 20, true, null, null, "2025-01-01"],
  ["Zeta", 50, false, 50, "Z-1", "2025-06-01"],
  ["eta", 60, true, 60, null, "2026-01-01"],
].map(([name, qty, active, price, sku, released]) => ({
  name,
  qty,
  active,
  price,
  sku,
  released,
}));
export const orderCategory = { name: "Accessories", gadgetIndex: 6 };

export function makeCases(ids = seed.map((_, i) => i + 1), categoryId = 1, orderCategoryId) {
  const category = (index) =>
    orderCategoryId !== undefined && index === orderCategory.gadgetIndex
      ? { id: orderCategoryId, name: orderCategory.name }
      : { id: categoryId, name: "Tools" };
  const full = seed.map((row, i) => ({ id: ids[i], ...row, categoryId: category(i).id }));
  const names = (indexes) =>
    indexes.map((i) => ({ id: ids[i], name: seed[i].name }));
  const all = [0, 1, 2, 3, 4, 5, 6];
  const list = [];
  const add = (id, query, indexes = all, extra = {}) =>
    list.push({
      id,
      query: Object.entries({
        select: "id,name",
        order: "name.asc",
        limit: "100",
        ...query,
      }),
      expected: { status: 200, body: names(indexes), ...extra },
    });
  const filtered = (id, query, predicate) =>
    add(
      id,
      query,
      all.filter((i) => predicate(seed[i]))
    );
  for (const [op, predicate] of Object.entries({
    eq: (n) => n === 10,
    neq: (n) => n !== 10,
    gt: (n) => n > 10,
    gte: (n) => n >= 10,
    lt: (n) => n < 10,
    lte: (n) => n <= 10,
  }))
    filtered("filter-" + op, { qty: op + ".10" }, (r) => predicate(r.qty));
  add("filter-like", { name: "like.Al*" }, [0]);
  add("filter-ilike", { name: "ilike.ETA" }, [6]);
  add("filter-in", { qty: "in.(1,5)" }, [0, 1]);
  add("filter-in-quoted", { name: 'in.("Delta, comma",Zeta)' }, [3, 5]);
  filtered("filter-null", { sku: "is.null" }, (r) => r.sku === null);
  filtered("filter-not-null", { sku: "is.not_null" }, (r) => r.sku !== null);
  filtered("filter-not-is-null", { sku: "not.is.null" }, (r) => r.sku !== null);
  for (const [op, predicate] of Object.entries({
    eq: (n) => n !== 10,
    in: (n) => ![1, 5].includes(n),
    gt: (n) => n <= 10,
    gte: (n) => n < 10,
    lt: (n) => n >= 10,
    lte: (n) => n > 10,
  }))
    filtered(
      "filter-not-" + op,
      { qty: op === "in" ? "not.in.(1,5)" : "not." + op + ".10" },
      (r) => predicate(r.qty)
    );
  add("filter-not-like", { name: "not.like.Al*" }, [1, 2, 3, 4, 5, 6]);
  add("filter-not-ilike", { name: "not.ilike.ETA" }, [0, 1, 2, 3, 4, 5]);
  filtered("filter-boolean", { active: "is.true" }, (r) => r.active);
  filtered("filter-false", { active: "eq.false" }, (r) => !r.active);
  filtered("filter-decimal", { price: "gt.10" }, (r) => r.price > 10);
  filtered(
    "filter-date",
    { released: "gte.2024-01-01" },
    (r) => r.released >= "2024-01-01"
  );
  filtered(
    "filter-columns",
    { qty: "gte.10", active: "is.true" },
    (r) => r.qty >= 10 && r.active
  );
  add("filter-repeated", {}, [1, 2]);
  list.at(-1).query.push(["qty", "gte.5"], ["qty", "lte.10"]);
  add("group-or", { or: "(qty.lt.5,qty.gt.20)" }, [0, 5, 6]);
  add("group-and", { and: "(qty.gte.5,qty.lte.10)" }, [1, 2]);
  add(
    "group-nested",
    { or: "(qty.eq.1,and(qty.gte.10,active.is.false))" },
    [0, 3, 5]
  );
  add("group-in", { or: "(qty.in.(1,5),qty.eq.50)" }, [0, 1, 5]);
  add(
    "group-column",
    { active: "is.true", or: "(qty.lt.5,qty.gt.20)" },
    [0, 6]
  );
  add("group-negated", { or: "(qty.not.gte.5,qty.eq.50)" }, [0, 5]);
  add("group-quoted", { or: '(name.eq."Delta, comma",qty.eq.1)' }, [0, 3]);
  add("select-columns", { select: "id,name" });
  list.at(-1).expected.body = full.map(({ id, name }) => ({ id, name }));
  add("select-no-primary-key", { select: "name" });
  list.at(-1).expected.body = seed.map((r) => ({ name: r.name }));
  add("select-star", { select: "*" });
  list.at(-1).expected.body = full;
  add("select-alias", { select: "id,label:name" });
  list.at(-1).expected.body = full.map(({ id, name }) => ({ id, label: name }));
  add("order-multiple", { order: "qty.desc,name.asc" }, [6, 5, 3, 4, 2, 1, 0]);
  add("order-default", { order: "qty,name" }, [0, 1, 2, 3, 4, 5, 6]);
  add(
    "order-nulls-first",
    { order: "price.asc.nullsfirst" },
    [4, 0, 1, 2, 3, 5, 6]
  );
  add(
    "order-nulls-last",
    { order: "price.desc.nullslast" },
    [6, 5, 3, 2, 1, 0, 4]
  );
  add("page-no-count", { offset: "2", limit: "2" }, [2, 3], {
    headers: { "content-range": "2-3/*" },
  });
  add("page-count", { offset: "2", limit: "2" }, [2, 3], {
    status: 206,
    headers: { "content-range": "2-3/7", "preference-applied": "count=exact" },
  });
  list.at(-1).headers = { Prefer: "count=exact" };
  add("page-empty", { offset: "20", limit: "2" }, []);
  add("embed-to-one", { name: "eq.Alpha", select: "name,category(name)" }, [0]);
  list.at(-1).expected.body = [{ name: "Alpha", category: { name: "Tools" } }];
  add("embed-to-many", { name: "eq.Alpha", select: "name,notes(name)" }, [0]);
  list.at(-1).expected.body = [
    { name: "Alpha", notes: [{ name: "first" }, { name: "second" }] },
  ];
  add(
    "embed-nested",
    { name: "eq.Alpha", select: "name,notes(name,steps(name))" },
    [0]
  );
  list.at(-1).expected.body = [
    {
      name: "Alpha",
      notes: [
        { name: "first", steps: [{ name: "detail" }] },
        { name: "second", steps: [] },
      ],
    },
  ];
  add("embed-many-to-many", { name: "eq.Alpha", select: "name,tags(name)" }, [
    0,
  ]);
  list.at(-1).expected.body = [
    { name: "Alpha", tags: [{ name: "red" }, { name: "blue" }] },
  ];
  add("embed-by-id", { select: "name,category(name)" }, [0]);
  list.at(-1).path = "/" + ids[0];
  list.at(-1).expected.body = { name: "Alpha", category: { name: "Tools" } };
  add("embed-filter", { select: "name,notes(name)", "notes.name": "eq.first" });
  list.at(-1).expected.body = seed.map((r, i) => ({
    name: r.name,
    notes: i === 0 ? [{ name: "first" }] : [],
  }));
  add(
    "embed-inner",
    { select: "name,notes!inner(name)", "notes.name": "eq.first" },
    [0]
  );
  list.at(-1).expected.body = [{ name: "Alpha", notes: [{ name: "first" }] }];
  const relatedOrder = orderCategoryId === undefined
    ? all
    : [orderCategory.gadgetIndex, ...all.filter((i) => i !== orderCategory.gadgetIndex)];
  const relatedSort = "category(name).asc,name.asc";
  add("order-related", { select: "name,category(name)", order: relatedSort }, relatedOrder);
  list.at(-1).expected.body = relatedOrder.map((i) => ({
    name: seed[i].name,
    category: { name: category(i).name },
  }));
  add("order-related-without-embed", { order: relatedSort }, relatedOrder);
  add("embed-inner-no-filter", { select: "name,notes!inner(name)" });
  list.at(-1).expected = { status: 400 };
  const unsupported = {
    match: { name: "match.^[AB]" },
    imatch: { name: "imatch.^[ab]" },
    isdistinct: { sku: "isdistinct.A-1" },
    fts: { name: "fts(english).gears" },
    contains: { qty: "cs.{1,2}" },
    range: { qty: "ov.{1,2}" },
    any: { name: "like(any).{Alpha*,Beta*}" },
    "unknown-column": { nope: "eq.1" },
    "unknown-operator": { qty: "foo.1" },
    "negated-group": { "not.and": "(qty.gt.1,qty.lt.10)" },
    cast: { select: "id,qty::text" },
    "json-select": { select: "id,meta->>color" },
    "json-filter": { "meta->>color": "eq.red" },
    "unknown-select": { select: "id,nope" },
    "unknown-order": { order: "nope.desc" },
    "embed-alias": { select: "name,items:notes(name)" },
    "embed-order": { select: "name,notes(name)", "notes.order": "name.desc" },
    "embed-null": { notes: "is.null" },
    "embed-empty": { select: "name,notes()" },
    spread: { select: "name,...category(label:name)" },
    "unknown-relation": { select: "name,nope(*)" },
    aggregate: { select: "qty.sum()" },
  };
  for (const [id, query] of Object.entries(unsupported)) {
    add("unsupported-" + id, query, []);
    list.at(-1).expected = { status: 400 };
  }
  return list;
}
export const cases = makeCases();
function canonical(value, nested = false) {
  if (Array.isArray(value)) {
    const items = value.map((v) => canonical(v, true));
    return nested
      ? items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
      : items;
  }
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k], true)])
    );
  return value;
}
export function classify(registry, gaps, results) {
  const errors = [],
    knownGaps = [],
    unexpectedFailures = [],
    unexpectedPasses = [];
  const ids = new Set();
  for (const c of registry) {
    if (ids.has(c.id)) errors.push("duplicate case " + c.id);
    ids.add(c.id);
  }
  const gapIds = new Set();
  for (const g of gaps) {
    if (!ids.has(g.id) || gapIds.has(g.id) || !g.reason)
      errors.push("invalid gap " + g.id);
    gapIds.add(g.id);
  }
  for (const c of registry) {
    const matches = results.filter((r) => r.id === c.id),
      observed = matches[0];
    if (matches.length !== 1) {
      errors.push("expected one result for " + c.id);
      continue;
    }
    if (observed.error)
      errors.push(
        "request infrastructure failure " + c.id + ": " + observed.error
      );
    const expected = c.expected;
    const pass =
      !observed.error &&
      observed.status === expected.status &&
      (!("body" in expected) ||
        isDeepStrictEqual(
          canonical(observed.body),
          canonical(expected.body)
        )) &&
      Object.entries(expected.headers ?? {}).every(
        ([k, v]) => observed.headers?.[k.toLowerCase()] === v
      );
    const entry = { id: c.id, expected, observed };
    if (pass && gapIds.has(c.id)) unexpectedPasses.push(entry);
    if (!pass) (gapIds.has(c.id) ? knownGaps : unexpectedFailures).push(entry);
  }
  for (const r of results)
    if (!ids.has(r.id)) errors.push("unknown result " + r.id);
  return {
    count: registry.length,
    knownGaps,
    unexpectedFailures,
    unexpectedPasses,
    errors,
    exitCode:
      errors.length || unexpectedFailures.length || unexpectedPasses.length
        ? 1
        : 0,
  };
}
export async function executeCases(registry, request) {
  const results = [];
  for (const c of registry) {
    try {
      results.push({ id: c.id, ...(await request(c)) });
    } catch (error) {
      results.push({ id: c.id, error: String(error) });
    }
  }
  return results;
}
export async function runSuite({ registry, gaps, start, request }) {
  try {
    await start();
  } catch (error) {
    return { exitCode: 1, errors: ["startup: " + String(error)] };
  }
  return classify(registry, gaps, await executeCases(registry, request));
}

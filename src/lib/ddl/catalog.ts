/**
 * Read a database's schema back out of Postgres's own catalog, in a form two
 * databases can be compared by. Postgres normalizes what it stores (types,
 * defaults, constraint definitions), so two databases built by different SQL
 * compare equal when they ended up the same.
 */

export interface Catalog {
  columns: string[];
  constraints: string[];
  indexes: string[];
  enums: string[];
  partitions: string[];
}

interface Queryable {
  query<T>(sql: string): Promise<{ rows: T[] }>;
}

const COLUMNS = `
SELECT table_name || '.' || column_name || ' ' || format_type(a.atttypid, a.atttypmod)
       || CASE WHEN c.is_nullable = 'NO' THEN ' NOT NULL' ELSE '' END
       || COALESCE(' DEFAULT ' || c.column_default, '')
       || CASE WHEN c.is_generated = 'ALWAYS' THEN ' GENERATED ' || c.generation_expression ELSE '' END AS line
FROM information_schema.columns c
JOIN pg_attribute a ON a.attrelid = ('"' || c.table_name || '"')::regclass AND a.attname = c.column_name
WHERE c.table_schema = 'public'
  -- TypeORM's bookkeeping table, written by its schema sync.
  AND c.table_name <> 'typeorm_metadata'`;

const CONSTRAINTS = `
SELECT conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) AS line
FROM pg_constraint
WHERE connamespace = 'public'::regnamespace AND contype IN ('p', 'u', 'f', 'c')`;

const INDEXES = `
SELECT indexdef AS line FROM pg_indexes
WHERE schemaname = 'public'
  AND indexname NOT IN (SELECT conname FROM pg_constraint WHERE connamespace = 'public'::regnamespace)`;

const ENUMS = `
SELECT t.typname || ' ' || string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) AS line
FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
WHERE t.typnamespace = 'public'::regnamespace
GROUP BY t.typname`;

const PARTITIONS = `
SELECT format('%I.%I PARTITION BY %s', ns.nspname, c.relname, pg_get_partkeydef(c.oid)) AS line
FROM pg_class c
JOIN pg_namespace ns ON ns.oid = c.relnamespace
WHERE ns.nspname = 'public' AND c.relkind = 'p'
UNION ALL
SELECT format('%I.%I PARTITION OF %I.%I %s',
              ns.nspname, c.relname, parent_ns.nspname, parent.relname,
              pg_get_expr(c.relpartbound, c.oid)) AS line
FROM pg_class c
JOIN pg_namespace ns ON ns.oid = c.relnamespace
JOIN pg_inherits i ON i.inhrelid = c.oid
JOIN pg_class parent ON parent.oid = i.inhparent
JOIN pg_namespace parent_ns ON parent_ns.oid = parent.relnamespace
WHERE ns.nspname = 'public' AND c.relispartition AND c.relpartbound IS NOT NULL`;

const lines = async (db: Queryable, sql: string) => {
  const result = await db.query<{ line: string }>(sql);
  return result.rows.map((r) => r.line).sort();
};

export async function readCatalog(db: Queryable): Promise<Catalog> {
  return {
    columns: await lines(db, COLUMNS),
    constraints: await lines(db, CONSTRAINTS),
    indexes: await lines(db, INDEXES),
    enums: await lines(db, ENUMS),
    partitions: await lines(db, PARTITIONS),
  };
}

/** Lines present in one catalog and not the other, prefixed - or +. */
export function catalogDiff(a: Catalog, b: Catalog): string[] {
  const out: string[] = [];
  for (const key of Object.keys(a) as (keyof Catalog)[]) {
    const left = new Set(a[key]);
    const right = new Set(b[key]);
    for (const l of a[key]) if (!right.has(l)) out.push(`- ${key}: ${l}`);
    for (const l of b[key]) if (!left.has(l)) out.push(`+ ${key}: ${l}`);
  }
  return out;
}

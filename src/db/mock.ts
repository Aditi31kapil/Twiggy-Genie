import fs from 'node:fs';
import path from 'node:path';
import { getTableColumns, getTableName, is, SQL, type Table } from 'drizzle-orm';
import { DEFAULT_GST_RATE, deriveBaseName } from '../domain/commerce.ts';

type Row = Record<string, unknown>;
type JoinedContext = Record<string, Row>;

interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description?: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

interface ColumnRef {
  name: string;
  table: Table;
}

function isColumnRef(value: unknown): value is ColumnRef {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    'name' in (value as object) &&
    'table' in (value as object) &&
    typeof (value as ColumnRef).name === 'string' &&
    Boolean((value as ColumnRef).table)
  );
}

function isDrizzleTable(value: unknown): value is Table {
  if (!value || typeof value !== 'object') return false;
  try {
    return typeof getTableName(value as Table) === 'string';
  } catch {
    return false;
  }
}

function isParamChunk(value: unknown): value is { value: unknown } {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    'value' in (value as object) &&
    !Array.isArray((value as { value: unknown }).value) &&
    (value as { constructor?: { name?: string } }).constructor?.name === 'Param'
  );
}

function isStringChunk(value: unknown): value is { value: string[] } {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    'value' in (value as object) &&
    Array.isArray((value as { value: unknown }).value)
  );
}

const columnKeyCache = new Map<string, Map<string, string>>();

function getColumnPropMap(table: Table): Map<string, string> {
  const tableName = getTableName(table);
  const existing = columnKeyCache.get(tableName);
  if (existing) return existing;

  const cols = getTableColumns(table) as Record<string, { name: string }>;
  const map = new Map<string, string>();
  for (const [propKey, col] of Object.entries(cols)) {
    map.set(col.name, propKey);
  }
  columnKeyCache.set(tableName, map);
  return map;
}

function getColumnValue(ctx: JoinedContext, col: ColumnRef): unknown {
  const tableName = getTableName(col.table);
  const row = ctx[tableName];
  if (!row) return undefined;
  const propKey = getColumnPropMap(col.table).get(col.name) ?? col.name;
  return row[propKey];
}

function extractSqlText(node: SQL): string {
  return node.queryChunks
    .map((chunk) => {
      if (isStringChunk(chunk)) return chunk.value.join('');
      if (is(chunk, SQL)) return extractSqlText(chunk);
      if (typeof chunk === 'string') return chunk;
      return '';
    })
    .join('');
}

function evaluateCondition(cond: unknown, ctx: JoinedContext): boolean {
  if (!cond) return true;
  if (!is(cond, SQL)) return true;

  const chunks = cond.queryChunks;
  // Strip empty outer StringChunks for easier matching
  const nonEmpty = chunks.filter((c) => !(isStringChunk(c) && c.value.join('') === ''));
  if (nonEmpty.length === 0) return true;

  // Parenthesized `and(...)` wrapper: ['(', inner, ')']
  if (
    nonEmpty.length === 3 &&
    isStringChunk(nonEmpty[0]) &&
    nonEmpty[0].value.join('').trim() === '(' &&
    isStringChunk(nonEmpty[2]) &&
    nonEmpty[2].value.join('').trim() === ')' &&
    is(nonEmpty[1], SQL)
  ) {
    return evaluateCondition(nonEmpty[1], ctx);
  }

  // Flat `and` chain: SQL, ' and ', SQL, ...
  const hasAnd = nonEmpty.some((c) => isStringChunk(c) && c.value.join('').trim().toLowerCase() === 'and');
  if (hasAnd) {
    let ok = true;
    for (const c of nonEmpty) {
      if (is(c, SQL)) {
        if (!evaluateCondition(c, ctx)) {
          ok = false;
          break;
        }
      }
    }
    return ok;
  }

  // `col is null`
  if (
    nonEmpty.length === 2 &&
    isColumnRef(nonEmpty[0]) &&
    isStringChunk(nonEmpty[1]) &&
    nonEmpty[1].value.join('').trim().toLowerCase() === 'is null'
  ) {
    const val = getColumnValue(ctx, nonEmpty[0]);
    return val === null || val === undefined;
  }

  // `col = val` or `col > val`
  if (nonEmpty.length === 3 && isColumnRef(nonEmpty[0]) && isStringChunk(nonEmpty[1])) {
    const op = nonEmpty[1].value.join('').trim();
    const lhs = getColumnValue(ctx, nonEmpty[0]);
    const rhsChunk = nonEmpty[2];

    if (op === '=') {
      const rhs = isColumnRef(rhsChunk)
        ? getColumnValue(ctx, rhsChunk)
        : isParamChunk(rhsChunk)
          ? rhsChunk.value
          : rhsChunk;
      return lhs === rhs;
    }

    if (op === '>') {
      const rhs = isColumnRef(rhsChunk)
        ? getColumnValue(ctx, rhsChunk)
        : isParamChunk(rhsChunk)
          ? rhsChunk.value
          : rhsChunk;
      if (lhs instanceof Date && rhs instanceof Date) return lhs.getTime() > rhs.getTime();
      return Number(lhs) > Number(rhs);
    }

    if (op.toUpperCase() === '= ANY(' && is(rhsChunk, SQL)) {
      const rawText = extractSqlText(rhsChunk);
      const arrayMatch = rawText.match(/ARRAY\[([\s\S]*)\]/i);
      if (!arrayMatch) return false;
      const items = arrayMatch[1]
        .split(',')
        .map((s) => s.trim().replace(/^'+|'+$/g, ''))
        .filter(Boolean);
      return items.includes(String(lhs));
    }
  }

  // `col = ANY(ARRAY[...]::text[])` (4 non-empty parts with trailing ')')
  if (
    nonEmpty.length === 4 &&
    isColumnRef(nonEmpty[0]) &&
    isStringChunk(nonEmpty[1]) &&
    nonEmpty[1].value.join('').trim().toUpperCase() === '= ANY(' &&
    is(nonEmpty[2], SQL)
  ) {
    const lhs = String(getColumnValue(ctx, nonEmpty[0]));
    const rawText = extractSqlText(nonEmpty[2]);
    const arrayMatch = rawText.match(/ARRAY\[([\s\S]*)\]/i);
    if (!arrayMatch) return false;
    const items = arrayMatch[1]
      .split(',')
      .map((s) => s.trim().replace(/^'+|'+$/g, ''))
      .filter(Boolean);
    return items.includes(lhs);
  }

  // `lower(col) = lower(val)`
  if (
    nonEmpty.length >= 4 &&
    isStringChunk(nonEmpty[0]) &&
    nonEmpty[0].value.join('').trim().toLowerCase() === 'lower(' &&
    isColumnRef(nonEmpty[1]) &&
    isStringChunk(nonEmpty[2]) &&
    nonEmpty[2].value.join('').trim().toLowerCase() === ') = lower('
  ) {
    const lhs = String(getColumnValue(ctx, nonEmpty[1]) ?? '').toLowerCase();
    const rhsRaw = nonEmpty[3];
    const rhs = String(
      isColumnRef(rhsRaw)
        ? getColumnValue(ctx, rhsRaw)
        : isParamChunk(rhsRaw)
          ? rhsRaw.value
          : rhsRaw
    ).toLowerCase();
    return lhs === rhs;
  }

  return true;
}

function projectValue(spec: unknown, ctx: JoinedContext, allRows: JoinedContext[]): unknown {
  if (isColumnRef(spec)) {
    return getColumnValue(ctx, spec);
  }
  if (is(spec, SQL)) {
    const text = extractSqlText(spec).trim().toLowerCase();
    if (text.includes('count(*)')) {
      return allRows.length;
    }
    return null;
  }
  if (isDrizzleTable(spec)) {
    const tableName = getTableName(spec);
    return ctx[tableName] ? { ...ctx[tableName] } : null;
  }
  if (spec && typeof spec === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(spec as Record<string, unknown>)) {
      out[k] = projectValue(v, ctx, allRows);
    }
    return out;
  }
  return spec;
}

function cloneRow(row: Row): Row {
  return { ...row };
}

function tableDefaults(tableName: string, row: Row, nextId: () => number): Row {
  const now = new Date();
  switch (tableName) {
    case 'app_settings':
      return {
        gstRate: '5.00',
        activeModel: 'gemini-3.5-flash-lite',
        highValueThresholdInr: 2000,
        deliveryFeeInr: '0.00',
        minutesPerKm: '3.00',
        updatedAt: now,
        updatedBy: null,
        ...row,
      };
    case 'users':
      return {
        id: row['id'] ?? nextId(),
        displayName: 'Diner',
        role: 'user',
        city: 'Bengaluru',
        address: 'Bengaluru City Centre',
        lat: 12.9716,
        lng: 77.5946,
        diet: 'veg',
        allergens: [],
        defaultBudget: 500,
        budgetIncludesGst: true,
        isEvalUser: false,
        createdAt: now,
        updatedAt: now,
        ...row,
      };
    case 'mcp_tokens':
      return {
        id: row['id'] ?? nextId(),
        label: 'Personal MCP token',
        isEval: false,
        revokedAt: null,
        lastUsedAt: null,
        createdAt: now,
        ...row,
      };
    case 'chat_sessions':
      return {
        title: 'New order',
        sessionConstraints: {
          maxPriceInr: null,
          maxEtaMin: null,
          cuisine: null,
          spice: null,
          extraExcludeAllergens: [],
          tightenDiet: null,
        },
        pendingConfirmationId: null,
        awaitingHighValueConfirm: false,
        pendingWarningOverride: null,
        createdAt: now,
        updatedAt: now,
        ...row,
      };
    case 'chat_messages':
      return {
        id: row['id'] ?? nextId(),
        toolTrace: [],
        previewConfirmationId: null,
        orderId: null,
        promptTokens: 0,
        completionTokens: 0,
        latencyMs: 0,
        createdAt: now,
        ...row,
      };
    case 'carts':
      return {
        id: row['id'] ?? nextId(),
        restaurantId: null,
        city: null,
        version: 1,
        updatedAt: now,
        ...row,
      };
    case 'cart_items':
      return {
        id: row['id'] ?? nextId(),
        acknowledgedWarnings: [],
        createdAt: now,
        updatedAt: now,
        ...row,
      };
    case 'order_confirmations':
      return {
        excludedAllergensSnapshot: [],
        maxTotalPaiseSnapshot: null,
        requiresHighValueConfirm: false,
        usedAt: null,
        invalidatedReason: null,
        createdAt: now,
        ...row,
      };
    case 'orders':
      return {
        placedAt: now,
        cancelledAt: null,
        ...row,
      };
    case 'order_items':
      return {
        id: row['id'] ?? nextId(),
        allergensSnapshot: [],
        acknowledgedWarnings: [],
        ...row,
      };
    case 'eval_runs':
      return {
        id: row['id'] ?? nextId(),
        promptTokens: 0,
        completionTokens: 0,
        estimatedCostUsd: 0,
        startedAt: now,
        completedAt: null,
        ...row,
      };
    case 'eval_results':
      return {
        id: row['id'] ?? nextId(),
        violations: [],
        notes: '',
        toolCalls: 0,
        latencyMs: 0,
        promptTokens: 0,
        completionTokens: 0,
        dbOutcome: {},
        ...row,
      };
    case 'group_orders':
      return {
        restaurantId: null,
        status: 'OPEN',
        orderId: null,
        orderIds: [],
        createdAt: now,
        updatedAt: now,
        ...row,
      };
    case 'group_order_guests':
      return {
        id: row['id'] ?? nextId(),
        isHost: false,
        diet: 'veg',
        allergens: [],
        createdAt: now,
        ...row,
      };
    case 'group_order_items':
      return {
        id: row['id'] ?? nextId(),
        createdAt: now,
        updatedAt: now,
        ...row,
      };
    default:
      return { ...row };
  }
}

function parseOrderBy(expr: unknown): { col: ColumnRef; desc: boolean } | null {
  if (isColumnRef(expr)) return { col: expr, desc: false };
  if (is(expr, SQL)) {
    const col = expr.queryChunks.find((c) => isColumnRef(c)) as ColumnRef | undefined;
    if (!col) return null;
    const isDesc = expr.queryChunks.some(
      (c) => isStringChunk(c) && c.value.join('').trim().toLowerCase() === 'desc'
    );
    return { col, desc: isDesc };
  }
  return null;
}

function compareValues(a: unknown, b: unknown): number {
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a ?? '').localeCompare(String(b ?? ''));
}

function loadBundledDataset() {
  const restaurants: Row[] = [];
  const dishes: Row[] = [];
  try {
    const restPath = path.resolve(process.cwd(), 'public/assets/aistudio/restaurants_4b5456c2.json');
    const dishPath = path.resolve(process.cwd(), 'public/assets/aistudio/dishes_c83e1dea.json');
    if (fs.existsSync(restPath)) {
      const rawRests = JSON.parse(fs.readFileSync(restPath, 'utf-8')) as RawRestaurant[];
      for (const r of rawRests) {
        restaurants.push({
          id: r.id,
          name: r.name,
          city: r.city,
          cuisine: r.cuisine,
          description: r.description ?? '',
          lat: r.lat,
          lng: r.lng,
          rating: r.rating,
          openHours: r.open_hours,
          isOpen: Boolean(r.is_open),
          priceBand: r.price_band,
        });
      }
    }
    if (fs.existsSync(dishPath)) {
      const rawDishes = JSON.parse(fs.readFileSync(dishPath, 'utf-8')) as RawDish[];
      for (const d of rawDishes) {
        dishes.push({
          id: d.id,
          restaurantId: d.restaurant_id,
          name: d.name,
          baseName: deriveBaseName(d.name),
          vegType: d.veg_type,
          jainFriendly: Boolean(d.jain_friendly),
          spiceLevel: d.spice_level,
          allergens: Array.isArray(d.allergens) ? d.allergens : [],
          price: d.price,
          prepMinutes: d.prep_minutes,
          rating: d.rating,
        });
      }
    }
  } catch (err) {
    console.warn('[AI Studio] Failed loading bundled dataset for in-memory database:', err);
  }
  return { restaurants, dishes };
}

export function createMockDb() {
  const bundled = loadBundledDataset();
  const tables = new Map<string, Row[]>([
    [
      'app_settings',
      [
        {
          key: 'global',
          gstRate: DEFAULT_GST_RATE.toFixed(2),
          activeModel: 'gemini-3.5-flash-lite',
          highValueThresholdInr: 2000,
          deliveryFeeInr: '0.00',
          minutesPerKm: '3.00',
          updatedAt: new Date(),
          updatedBy: 'mock-seed',
        },
      ],
    ],
    ['restaurants', bundled.restaurants],
    ['dishes', bundled.dishes],
    ['users', []],
    ['mcp_tokens', []],
    ['chat_sessions', []],
    ['chat_messages', []],
    ['carts', []],
    ['cart_items', []],
    ['order_confirmations', []],
    ['orders', []],
    ['order_items', []],
    ['eval_runs', []],
    ['eval_results', []],
  ]);

  const counters = new Map<string, number>();
  const nextId = (tableName: string) => {
    const val = (counters.get(tableName) ?? 0) + 1;
    counters.set(tableName, val);
    return val;
  };
  const getTableRows = (tableName: string): Row[] => {
    let rows = tables.get(tableName);
    if (!rows) {
      rows = [];
      tables.set(tableName, rows);
    }
    return rows;
  };

  function makeSelectBuilder(projection?: Record<string, unknown>) {
    let baseTable: Table | null = null;
    const joins: Array<{ table: Table; on: unknown }> = [];
    let whereCond: unknown = null;
    const orderBySpecs: Array<{ col: ColumnRef; desc: boolean }> = [];
    let limitNum: number | null = null;

    const execute = (): unknown[] => {
      if (!baseTable) return [];
      const baseName = getTableName(baseTable);
      let contexts: JoinedContext[] = getTableRows(baseName).map((r) => ({ [baseName]: r }));

      for (const j of joins) {
        const joinName = getTableName(j.table);
        const joinRows = getTableRows(joinName);
        const nextContexts: JoinedContext[] = [];
        for (const ctx of contexts) {
          for (const jr of joinRows) {
            const candidate = { ...ctx, [joinName]: jr };
            if (evaluateCondition(j.on, candidate)) {
              nextContexts.push(candidate);
            }
          }
        }
        contexts = nextContexts;
      }

      if (whereCond) {
        contexts = contexts.filter((ctx) => evaluateCondition(whereCond, ctx));
      }

      if (orderBySpecs.length > 0) {
        contexts.sort((a, b) => {
          for (const spec of orderBySpecs) {
            const cmp = compareValues(getColumnValue(a, spec.col), getColumnValue(b, spec.col));
            if (cmp !== 0) return spec.desc ? -cmp : cmp;
          }
          return 0;
        });
      }

      // Check aggregate-only projection (e.g. `select({ count: sql`count(*)::int` }).from(restaurants)`)
      const isCountOnly =
        projection &&
        Object.keys(projection).length === 1 &&
        Object.values(projection).every(
          (v) => is(v, SQL) && extractSqlText(v).toLowerCase().includes('count(*)')
        );
      if (isCountOnly) {
        return [projectValue(projection, {}, contexts)];
      }

      if (limitNum !== null) {
        contexts = contexts.slice(0, limitNum);
      }

      if (projection) {
        return contexts.map((ctx) => projectValue(projection, ctx, contexts));
      }
      return contexts.map((ctx) => cloneRow(ctx[baseName]));
    };

    const builder: Record<string, unknown> = {
      from(table: Table) {
        baseTable = table;
        return builder;
      },
      innerJoin(table: Table, on: unknown) {
        joins.push({ table, on });
        return builder;
      },
      leftJoin(table: Table, on: unknown) {
        joins.push({ table, on });
        return builder;
      },
      where(cond: unknown) {
        whereCond = cond;
        return builder;
      },
      orderBy(...exprs: unknown[]) {
        for (const e of exprs) {
          const parsed = parseOrderBy(e);
          if (parsed) orderBySpecs.push(parsed);
        }
        return builder;
      },
      limit(n: number) {
        limitNum = n;
        return builder;
      },
      then(onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
        return Promise.resolve(execute()).then(onFulfilled, onRejected);
      },
      catch(onRejected: (e: unknown) => unknown) {
        return Promise.resolve(execute()).catch(onRejected);
      },
    };
    return builder;
  }

  function makeInsertBuilder(table: Table) {
    const tableName = getTableName(table);
    let pendingValues: Row[] = [];
    let conflictMode: 'none' | 'nothing' | 'update' = 'none';
    let conflictTargetCol: ColumnRef | null = null;
    let conflictSet: Row = {};
    let returnProjection: Record<string, unknown> | null | undefined = undefined;

    const execute = (): unknown[] => {
      const rows = getTableRows(tableName);
      const affected: Row[] = [];

      for (const raw of pendingValues) {
        const record = tableDefaults(tableName, raw, () => nextId(tableName));
        if (conflictMode !== 'none' && conflictTargetCol) {
          const propKey = getColumnPropMap(table).get(conflictTargetCol.name) ?? conflictTargetCol.name;
          const match = rows.find((r) => r[propKey] === record[propKey]);
          if (match) {
            if (conflictMode === 'update') {
              Object.assign(match, conflictSet);
              affected.push(cloneRow(match));
            }
            continue;
          }
        }
        rows.push(record);
        affected.push(cloneRow(record));
      }

      if (returnProjection === undefined) return affected;
      if (returnProjection === null) return affected;
      return affected.map((r) => projectValue(returnProjection!, { [tableName]: r }, []));
    };

    const builder: Record<string, unknown> = {
      values(vals: Row | Row[]) {
        pendingValues = Array.isArray(vals) ? vals : [vals];
        return builder;
      },
      onConflictDoNothing(opts?: { target?: unknown }) {
        conflictMode = 'nothing';
        if (opts?.target && isColumnRef(opts.target)) {
          conflictTargetCol = opts.target;
        }
        return builder;
      },
      onConflictDoUpdate(opts: { target: unknown; set: Row }) {
        conflictMode = 'update';
        if (isColumnRef(opts.target)) {
          conflictTargetCol = opts.target;
        }
        conflictSet = opts.set;
        return builder;
      },
      returning(proj?: Record<string, unknown>) {
        returnProjection = proj ?? null;
        return builder;
      },
      then(onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
        return Promise.resolve(execute()).then(onFulfilled, onRejected);
      },
      catch(onRejected: (e: unknown) => unknown) {
        return Promise.resolve(execute()).catch(onRejected);
      },
    };
    return builder;
  }

  function makeUpdateBuilder(table: Table) {
    const tableName = getTableName(table);
    let patch: Row = {};
    let whereCond: unknown = null;
    let returnProjection: Record<string, unknown> | null | undefined = undefined;

    const execute = (): unknown[] => {
      const rows = getTableRows(tableName);
      const updated: Row[] = [];
      for (const r of rows) {
        if (!whereCond || evaluateCondition(whereCond, { [tableName]: r })) {
          Object.assign(r, patch);
          updated.push(cloneRow(r));
        }
      }
      if (returnProjection === undefined || returnProjection === null) return updated;
      return updated.map((r) => projectValue(returnProjection!, { [tableName]: r }, []));
    };

    const builder: Record<string, unknown> = {
      set(vals: Row) {
        patch = vals;
        return builder;
      },
      where(cond: unknown) {
        whereCond = cond;
        return builder;
      },
      returning(proj?: Record<string, unknown>) {
        returnProjection = proj ?? null;
        return builder;
      },
      then(onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
        return Promise.resolve(execute()).then(onFulfilled, onRejected);
      },
      catch(onRejected: (e: unknown) => unknown) {
        return Promise.resolve(execute()).catch(onRejected);
      },
    };
    return builder;
  }

  function makeDeleteBuilder(table: Table) {
    const tableName = getTableName(table);
    let whereCond: unknown = null;

    const execute = (): unknown[] => {
      const rows = getTableRows(tableName);
      const kept: Row[] = [];
      const removed: Row[] = [];
      for (const r of rows) {
        if (!whereCond || evaluateCondition(whereCond, { [tableName]: r })) {
          removed.push(cloneRow(r));
        } else {
          kept.push(r);
        }
      }
      tables.set(tableName, kept);
      return removed;
    };

    const builder: Record<string, unknown> = {
      where(cond: unknown) {
        whereCond = cond;
        return builder;
      },
      then(onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
        return Promise.resolve(execute()).then(onFulfilled, onRejected);
      },
      catch(onRejected: (e: unknown) => unknown) {
        return Promise.resolve(execute()).catch(onRejected);
      },
    };
    return builder;
  }

  interface MockDbClient {
    select: (projection?: Record<string, unknown>) => ReturnType<typeof makeSelectBuilder>;
    insert: (table: Table) => ReturnType<typeof makeInsertBuilder>;
    update: (table: Table) => ReturnType<typeof makeUpdateBuilder>;
    delete: (table: Table) => ReturnType<typeof makeDeleteBuilder>;
    transaction: <T>(fn: (tx: MockDbClient) => Promise<T>) => Promise<T>;
  }

  const client: MockDbClient = {
    select: (projection?: Record<string, unknown>) => makeSelectBuilder(projection),
    insert: (table: Table) => makeInsertBuilder(table),
    update: (table: Table) => makeUpdateBuilder(table),
    delete: (table: Table) => makeDeleteBuilder(table),
    transaction: async <T>(fn: (tx: MockDbClient) => Promise<T>): Promise<T> => fn(client),
  };

  return client;
}

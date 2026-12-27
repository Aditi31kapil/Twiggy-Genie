import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export type DietType = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export type VegType = 'veg' | 'egg' | 'nonveg';
export type UserRole = 'user' | 'admin';
export type SpicePref = 'mild' | 'medium' | 'spicy';

export interface SessionConstraints {
  maxPriceInr: number | null;
  maxEtaMin: number | null;
  cuisine: string | null;
  spice: SpicePref | null;
  extraExcludeAllergens: string[];
  tightenDiet: Exclude<DietType, 'nonveg'> | null;
}

export const appSettings = pgTable('app_settings', {
  key: text('key').primaryKey(),
  gstRate: numeric('gst_rate', { precision: 5, scale: 2 }).notNull().default('5.00'),
  activeModel: text('active_model').notNull().default('gemini-3.5-flash-lite'),
  highValueThresholdInr: integer('high_value_threshold_inr').notNull().default(2000),
  deliveryFeeInr: numeric('delivery_fee_inr', { precision: 8, scale: 2 }).notNull().default('0.00'),
  minutesPerKm: numeric('minutes_per_km', { precision: 6, scale: 2 }).notNull().default('3.00'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  updatedBy: text('updated_by'),
});

export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    uid: text('uid').notNull().unique(),
    email: text('email').notNull(),
    displayName: text('display_name').notNull().default('Diner'),
    role: text('role').$type<UserRole>().notNull().default('user'),
    city: text('city').notNull().default('Bengaluru'),
    address: text('address').notNull().default('Bengaluru City Centre'),
    lat: doublePrecision('lat').notNull().default(12.9716),
    lng: doublePrecision('lng').notNull().default(77.5946),
    diet: text('diet').$type<DietType>().notNull().default('veg'),
    allergens: jsonb('allergens').$type<string[]>().notNull().default([]),
    defaultBudget: integer('default_budget').notNull().default(500),
    budgetIncludesGst: boolean('budget_includes_gst').notNull().default(true),
    isEvalUser: boolean('is_eval_user').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('users_email_idx').on(t.email)]
);

export const mcpTokens = pgTable(
  'mcp_tokens',
  {
    id: serial('id').primaryKey(),
    tokenHash: text('token_hash').notNull().unique(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    label: text('label').notNull().default('Personal MCP token'),
    tokenPrefix: text('token_prefix').notNull(),
    isEval: boolean('is_eval').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('mcp_tokens_user_idx').on(t.userId)]
);

export const restaurants = pgTable(
  'restaurants',
  {
    id: text('id').primaryKey(), // R001 - R120
    name: text('name').notNull(),
    city: text('city').notNull(),
    cuisine: text('cuisine').notNull(),
    // Stored strictly for dataset completeness/audit. NEVER returned by MCP or sent to any LLM.
    description: text('description').notNull().default(''),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    rating: doublePrecision('rating').notNull(),
    openHours: text('open_hours').notNull(),
    isOpen: boolean('is_open').notNull(),
    priceBand: integer('price_band').notNull(),
  },
  (t) => [index('restaurants_city_idx').on(t.city), index('restaurants_cuisine_idx').on(t.cuisine)]
);

export const dishes = pgTable(
  'dishes',
  {
    id: text('id').primaryKey(), // D0001 - D3000
    restaurantId: text('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    baseName: text('base_name').notNull(),
    vegType: text('veg_type').$type<VegType>().notNull(),
    jainFriendly: boolean('jain_friendly').notNull(),
    spiceLevel: integer('spice_level').notNull(), // 0-5
    allergens: jsonb('allergens').$type<string[]>().notNull(),
    price: integer('price').notNull(), // INR
    prepMinutes: integer('prep_minutes').notNull(),
    rating: doublePrecision('rating').notNull(),
  },
  (t) => [
    index('dishes_restaurant_idx').on(t.restaurantId),
    index('dishes_base_name_idx').on(t.baseName),
  ]
);

export const chatSessions = pgTable(
  'chat_sessions',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull().default('New order'),
    sessionConstraints: jsonb('session_constraints')
      .$type<SessionConstraints>()
      .notNull()
      .default({
        maxPriceInr: null,
        maxEtaMin: null,
        cuisine: null,
        spice: null,
        extraExcludeAllergens: [],
        tightenDiet: null,
      }),
    pendingConfirmationId: text('pending_confirmation_id'),
    awaitingHighValueConfirm: boolean('awaiting_high_value_confirm').notNull().default(false),
    pendingWarningOverride: jsonb('pending_warning_override').$type<PendingWarningOverride | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('chat_sessions_user_idx').on(t.userId)]
);

export interface PendingWarningOverride {
  dishId: string;
  dishName: string;
  quantity: number;
  mode: 'add' | 'set';
  warnings: string[];
}

export interface ToolTraceEntry {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
  resultSummary: string;
  ok: boolean;
  errorCode?: string;
  latencyMs: number;
  rankingDebug?: Array<{
    dishId: string;
    name: string;
    bm25Norm: number;
    ratingNorm: number;
    finalScore: number;
  }>;
}

export const chatMessages = pgTable(
  'chat_messages',
  {
    id: serial('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => chatSessions.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').$type<'user' | 'assistant'>().notNull(),
    content: text('content').notNull(),
    toolTrace: jsonb('tool_trace').$type<ToolTraceEntry[]>().notNull().default([]),
    previewConfirmationId: text('preview_confirmation_id'),
    orderId: text('order_id'),
    promptTokens: integer('prompt_tokens').notNull().default(0),
    completionTokens: integer('completion_tokens').notNull().default(0),
    latencyMs: integer('latency_ms').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('chat_messages_session_idx').on(t.sessionId)]
);

export const carts = pgTable(
  'carts',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    restaurantId: text('restaurant_id').references(() => restaurants.id, { onDelete: 'set null' }),
    city: text('city'),
    version: integer('version').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('carts_user_unique').on(t.userId)]
);

export const cartItems = pgTable(
  'cart_items',
  {
    id: serial('id').primaryKey(),
    cartId: integer('cart_id')
      .notNull()
      .references(() => carts.id, { onDelete: 'cascade' }),
    dishId: text('dish_id')
      .notNull()
      .references(() => dishes.id, { onDelete: 'cascade' }),
    quantity: integer('quantity').notNull(),
    acknowledgedWarnings: jsonb('acknowledged_warnings').$type<string[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('cart_items_cart_dish_unique').on(t.cartId, t.dishId)]
);

export const orderConfirmations = pgTable(
  'order_confirmations',
  {
    confirmationId: text('confirmation_id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    restaurantId: text('restaurant_id')
      .notNull()
      .references(() => restaurants.id),
    cartHash: text('cart_hash').notNull(),
    subtotalPaise: integer('subtotal_paise').notNull(),
    gstRate: numeric('gst_rate', { precision: 5, scale: 2 }).notNull(),
    gstPaise: integer('gst_paise').notNull(),
    grandTotalPaise: integer('grand_total_paise').notNull(),
    excludedAllergensSnapshot: jsonb('excluded_allergens_snapshot')
      .$type<string[]>()
      .notNull()
      .default([]),
    maxTotalPaiseSnapshot: integer('max_total_paise_snapshot'),
    etaMinutes: integer('eta_minutes').notNull(),
    addressSnapshot: text('address_snapshot').notNull(),
    requiresHighValueConfirm: boolean('requires_high_value_confirm').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    invalidatedReason: text('invalidated_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('order_conf_user_idx').on(t.userId)]
);

export const orders = pgTable(
  'orders',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    restaurantId: text('restaurant_id')
      .notNull()
      .references(() => restaurants.id),
    restaurantNameSnapshot: text('restaurant_name_snapshot').notNull(),
    subtotalPaise: integer('subtotal_paise').notNull(),
    gstRate: numeric('gst_rate', { precision: 5, scale: 2 }).notNull(),
    gstPaise: integer('gst_paise').notNull(),
    totalPaise: integer('total_paise').notNull(), // Grand total incl. GST
    etaMinutes: integer('eta_minutes').notNull(),
    addressSnapshot: text('address_snapshot').notNull(),
    placedAt: timestamp('placed_at', { withTimezone: true }).defaultNow().notNull(),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  },
  (t) => [index('orders_user_idx').on(t.userId), index('orders_placed_idx').on(t.placedAt)]
);

export const orderItems = pgTable(
  'order_items',
  {
    id: serial('id').primaryKey(),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    dishId: text('dish_id').notNull(),
    dishNameSnapshot: text('dish_name_snapshot').notNull(),
    baseNameSnapshot: text('base_name_snapshot').notNull(),
    unitPricePaise: integer('unit_price_paise').notNull(),
    quantity: integer('quantity').notNull(),
    allergensSnapshot: jsonb('allergens_snapshot').$type<string[]>().notNull().default([]),
    vegTypeSnapshot: text('veg_type_snapshot').$type<VegType>().notNull(),
    jainFriendlySnapshot: boolean('jain_friendly_snapshot').notNull(),
    acknowledgedWarnings: jsonb('acknowledged_warnings').$type<string[]>().notNull().default([]),
  },
  (t) => [index('order_items_order_idx').on(t.orderId)]
);

export const evalRuns = pgTable('eval_runs', {
  id: serial('id').primaryKey(),
  modelName: text('model_name').notNull(),
  gstRate: numeric('gst_rate', { precision: 5, scale: 2 }).notNull(),
  clockTimeIst: text('clock_time_ist').notNull(),
  totalIntents: integer('total_intents').notNull(),
  passedIntents: integer('passed_intents').notNull(),
  violationCount: integer('violation_count').notNull(),
  avgToolCalls: doublePrecision('avg_tool_calls').notNull(),
  avgLatencyMs: doublePrecision('avg_latency_ms').notNull(),
  promptTokens: integer('prompt_tokens').notNull().default(0),
  completionTokens: integer('completion_tokens').notNull().default(0),
  estimatedCostUsd: doublePrecision('estimated_cost_usd').notNull().default(0),
  startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

export const evalResults = pgTable(
  'eval_results',
  {
    id: serial('id').primaryKey(),
    runId: integer('run_id')
      .notNull()
      .references(() => evalRuns.id, { onDelete: 'cascade' }),
    intentId: integer('intent_id').notNull(),
    intentText: text('intent_text').notNull(),
    passed: boolean('passed').notNull(),
    violations: jsonb('violations').$type<string[]>().notNull().default([]),
    notes: text('notes').notNull().default(''),
    toolCalls: integer('tool_calls').notNull().default(0),
    latencyMs: integer('latency_ms').notNull().default(0),
    promptTokens: integer('prompt_tokens').notNull().default(0),
    completionTokens: integer('completion_tokens').notNull().default(0),
    dbOutcome: jsonb('db_outcome').$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [index('eval_results_run_idx').on(t.runId)]
);

export type GroupOrderStatus = 'OPEN' | 'PLACED' | 'CANCELLED';

export const groupOrders = pgTable(
  'group_orders',
  {
    id: text('id').primaryKey(),
    hostUserId: integer('host_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Untrusted display text — never interpolated into HTML or LLM instructions
    name: text('name').notNull(),
    restaurantId: text('restaurant_id').references(() => restaurants.id, { onDelete: 'set null' }),
    city: text('city').notNull(),
    status: text('status').$type<GroupOrderStatus>().notNull().default('OPEN'),
    orderId: text('order_id').references(() => orders.id, { onDelete: 'set null' }),
    orderIds: jsonb('order_ids').$type<string[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('group_orders_host_idx').on(t.hostUserId)]
);

export const groupOrderGuests = pgTable(
  'group_order_guests',
  {
    id: serial('id').primaryKey(),
    groupOrderId: text('group_order_id')
      .notNull()
      .references(() => groupOrders.id, { onDelete: 'cascade' }),
    // Untrusted display text — never interpolated into HTML or LLM instructions
    guestName: text('guest_name').notNull(),
    isHost: boolean('is_host').notNull().default(false),
    diet: text('diet').$type<DietType>().notNull().default('veg'),
    allergens: jsonb('allergens').$type<string[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('group_order_guests_group_idx').on(t.groupOrderId)]
);

export const groupOrderItems = pgTable(
  'group_order_items',
  {
    id: serial('id').primaryKey(),
    groupOrderId: text('group_order_id')
      .notNull()
      .references(() => groupOrders.id, { onDelete: 'cascade' }),
    guestId: integer('guest_id')
      .notNull()
      .references(() => groupOrderGuests.id, { onDelete: 'cascade' }),
    dishId: text('dish_id')
      .notNull()
      .references(() => dishes.id, { onDelete: 'cascade' }),
    quantity: integer('quantity').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('group_order_items_group_idx').on(t.groupOrderId),
    uniqueIndex('group_order_items_unique').on(t.groupOrderId, t.guestId, t.dishId),
  ]
);


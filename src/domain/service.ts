import crypto from 'node:crypto';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  appSettings,
  cartItems,
  carts,
  chatSessions,
  dishes,
  orderConfirmations,
  orderItems,
  orders,
  restaurants,
  type DietType,
  type SessionConstraints,
  type SpicePref,
  type ToolTraceEntry,
} from '../db/schema.ts';
import {
  CONFIRMATION_TTL_MS,
  CommerceError,
  DEFAULT_GST_RATE,
  ERROR_CODES,
  HIGH_VALUE_THRESHOLD_PAISE,
  MAX_GST_RATE,
  MIN_GST_RATE,
  calculateOrderTotals,
  checkAllergensAllowed,
  checkDietAllowed,
  checkRestaurantOpen,
  computeCartEta,
  computeNormalizedBm25,
  computeTravelMinutes,
  deriveOrderStatus,
  emptySessionConstraints,
  formatInr,
  getCurrentIstMinutes,
  normalizeAllergens,
  spiceLabel,
  spiceMatchesPreference,
  stricterDiet,
  tokenizeSearchQuery,
  validateDishAllergens,
} from './commerce.ts';
import type { UserRecord } from './auth-tokens.ts';
import { emitOrderEvent } from './events.ts';

export type AiProviderId = 'gemini' | 'anthropic' | 'openrouter';

export interface ModelCatalogEntry {
  id: string;
  label: string;
  provider: AiProviderId;
  modelName: string;
  envVar: string;
}

export interface ProviderCatalogGroup {
  id: AiProviderId;
  label: string;
  envVar: string;
  models: ModelCatalogEntry[];
}

export const MODEL_PROVIDER_GROUPS: readonly ProviderCatalogGroup[] = [
  {
    id: 'gemini',
    label: 'Google Gemini',
    envVar: 'GEMINI_API_KEY',
    models: [
      {
        id: 'gemini-3.5-flash-lite',
        label: 'Gemini 3.5 Flash-Lite (fast, default)',
        provider: 'gemini',
        modelName: 'gemini-3.5-flash-lite',
        envVar: 'GEMINI_API_KEY',
      },
      {
        id: 'gemini-3.5-flash',
        label: 'Gemini 3.5 Flash',
        provider: 'gemini',
        modelName: 'gemini-3.5-flash',
        envVar: 'GEMINI_API_KEY',
      },
      {
        id: 'gemini-helium',
        label: 'Gemini Helium',
        provider: 'gemini',
        modelName: 'gemini-helium',
        envVar: 'GEMINI_API_KEY',
      },
    ],
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    envVar: 'ANTHROPIC_API_KEY',
    models: [
      {
        id: 'anthropic:claude-sonnet-4-5',
        label: 'Claude Sonnet 4.5',
        provider: 'anthropic',
        modelName: 'claude-sonnet-4-5',
        envVar: 'ANTHROPIC_API_KEY',
      },
      {
        id: 'anthropic:claude-haiku-4-5',
        label: 'Claude Haiku 4.5',
        provider: 'anthropic',
        modelName: 'claude-haiku-4-5',
        envVar: 'ANTHROPIC_API_KEY',
      },
      {
        id: 'anthropic:claude-opus-4-1',
        label: 'Claude Opus 4.1',
        provider: 'anthropic',
        modelName: 'claude-opus-4-1',
        envVar: 'ANTHROPIC_API_KEY',
      },
    ],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    envVar: 'OPENROUTER_API_KEY',
    models: [
      {
        id: 'openrouter:openai/gpt-4o-mini',
        label: 'GPT-4o mini (OpenRouter)',
        provider: 'openrouter',
        modelName: 'openai/gpt-4o-mini',
        envVar: 'OPENROUTER_API_KEY',
      },
      {
        id: 'openrouter:anthropic/claude-sonnet-4.5',
        label: 'Claude Sonnet 4.5 (OpenRouter)',
        provider: 'openrouter',
        modelName: 'anthropic/claude-sonnet-4.5',
        envVar: 'OPENROUTER_API_KEY',
      },
      {
        id: 'openrouter:meta-llama/llama-3.3-70b-instruct',
        label: 'Llama 3.3 70B Instruct (OpenRouter)',
        provider: 'openrouter',
        modelName: 'meta-llama/llama-3.3-70b-instruct',
        envVar: 'OPENROUTER_API_KEY',
      },
    ],
  },
] as const;

export const MODEL_CATALOG: readonly ModelCatalogEntry[] = MODEL_PROVIDER_GROUPS.flatMap(
  (group) => group.models
);

export const ALLOWED_MODEL_IDS: readonly string[] = MODEL_CATALOG.map((m) => m.id);

export const DEFAULT_MODEL_ID = 'gemini-3.5-flash-lite';

export function getModelCatalog(): readonly ProviderCatalogGroup[] {
  return MODEL_PROVIDER_GROUPS;
}

export function isProviderKeyConfigured(provider: AiProviderId): boolean {
  if (provider === 'anthropic') return Boolean(process.env['ANTHROPIC_API_KEY']?.trim());
  if (provider === 'openrouter') return Boolean(process.env['OPENROUTER_API_KEY']?.trim());
  return Boolean(process.env['GEMINI_API_KEY']?.trim());
}

export function sanitizeModelId(raw: string | undefined | null): string {
  const candidate = (raw ?? '').trim();
  if (
    !candidate ||
    candidate.length > 80 ||
    /^AQ\./i.test(candidate) ||
    /^AIza/i.test(candidate) ||
    /^sk-/i.test(candidate) ||
    /^gsk_/i.test(candidate) ||
    !ALLOWED_MODEL_IDS.includes(candidate)
  ) {
    return DEFAULT_MODEL_ID;
  }
  return candidate;
}

export function parseModelSpec(raw: string | undefined | null): ModelCatalogEntry {
  const safeId = sanitizeModelId(raw);
  return MODEL_CATALOG.find((m) => m.id === safeId) ?? MODEL_CATALOG[0];
}

export interface GlobalCommerceSettings {
  gstRate: number;
  activeModel: string;
  highValueThresholdInr: number;
  deliveryFeeInr: number;
  minutesPerKm: number;
}

export async function getGlobalCommerceSettings(): Promise<GlobalCommerceSettings> {
  const defaultThreshold = HIGH_VALUE_THRESHOLD_PAISE / 100;
  const envSpeed = Number(process.env['MINUTES_PER_KM'] ?? '3');
  const defaultSpeed = Number.isFinite(envSpeed) && envSpeed > 0 ? envSpeed : 3;
  try {
    const rows = await db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, 'global'))
      .limit(1);
    if (rows.length === 0) {
      return {
        gstRate: DEFAULT_GST_RATE,
        activeModel: sanitizeModelId(process.env['GEMINI_MODEL']),
        highValueThresholdInr: defaultThreshold,
        deliveryFeeInr: 0,
        minutesPerKm: defaultSpeed,
      };
    }
    const row = rows[0];
    const gst = Number(row.gstRate);
    const threshold = Number(row.highValueThresholdInr);
    const fee = Number(row.deliveryFeeInr);
    const speed = Number(row.minutesPerKm);
    return {
      gstRate: Number.isFinite(gst) && gst >= MIN_GST_RATE && gst <= MAX_GST_RATE ? Number(gst.toFixed(2)) : DEFAULT_GST_RATE,
      activeModel: sanitizeModelId(row.activeModel),
      highValueThresholdInr: Number.isFinite(threshold) && threshold >= 100 && threshold <= 100000 ? Math.round(threshold) : defaultThreshold,
      deliveryFeeInr: Number.isFinite(fee) && fee >= 0 && fee <= 500 ? Number(fee.toFixed(2)) : 0,
      minutesPerKm: Number.isFinite(speed) && speed >= 0.5 && speed <= 20 ? Number(speed.toFixed(2)) : defaultSpeed,
    };
  } catch {
    return {
      gstRate: DEFAULT_GST_RATE,
      activeModel: sanitizeModelId(process.env['GEMINI_MODEL']),
      highValueThresholdInr: defaultThreshold,
      deliveryFeeInr: 0,
      minutesPerKm: defaultSpeed,
    };
  }
}

export async function updateCommerceSettings(
  input: {
    highValueThresholdInr?: number;
    deliveryFeeInr?: number;
    minutesPerKm?: number;
  },
  updatedBy: string
): Promise<{
  highValueThresholdInr: number;
  deliveryFeeInr: number;
  minutesPerKm: number;
  cancelledPreviews: number;
}> {
  const current = await getGlobalCommerceSettings();
  const nextThreshold =
    input.highValueThresholdInr !== undefined ? Math.round(input.highValueThresholdInr) : current.highValueThresholdInr;
  const nextFee =
    input.deliveryFeeInr !== undefined ? Number(input.deliveryFeeInr.toFixed(2)) : current.deliveryFeeInr;
  const nextSpeed =
    input.minutesPerKm !== undefined ? Number(input.minutesPerKm.toFixed(2)) : current.minutesPerKm;

  if (!Number.isFinite(nextThreshold) || nextThreshold < 100 || nextThreshold > 100000) {
    throw new CommerceError(
      ERROR_CODES.INVALID_INPUT,
      'High-value confirmation gate must be between ₹100 and ₹1,00,000.',
      400
    );
  }
  if (!Number.isFinite(nextFee) || nextFee < 0 || nextFee > 500) {
    throw new CommerceError(
      ERROR_CODES.INVALID_INPUT,
      'Delivery fee must be between ₹0 and ₹500.',
      400
    );
  }
  if (!Number.isFinite(nextSpeed) || nextSpeed < 0.5 || nextSpeed > 20) {
    throw new CommerceError(
      ERROR_CODES.INVALID_INPUT,
      'Travel speed must be between 0.5 and 20 min/km.',
      400
    );
  }

  return db.transaction(async (tx) => {
    await tx
      .insert(appSettings)
      .values({
        key: 'global',
        gstRate: current.gstRate.toFixed(2),
        activeModel: current.activeModel,
        highValueThresholdInr: nextThreshold,
        deliveryFeeInr: nextFee.toFixed(2),
        minutesPerKm: nextSpeed.toFixed(2),
        updatedAt: new Date(),
        updatedBy,
      })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: {
          highValueThresholdInr: nextThreshold,
          deliveryFeeInr: nextFee.toFixed(2),
          minutesPerKm: nextSpeed.toFixed(2),
          updatedAt: new Date(),
          updatedBy,
        },
      });

    const invalidated = await tx
      .update(orderConfirmations)
      .set({ invalidatedReason: 'COMMERCE_SETTINGS_CHANGED' })
      .where(and(isNull(orderConfirmations.usedAt), isNull(orderConfirmations.invalidatedReason)))
      .returning({ id: orderConfirmations.confirmationId });

    await tx
      .update(chatSessions)
      .set({ pendingConfirmationId: null, awaitingHighValueConfirm: false });

    return {
      highValueThresholdInr: nextThreshold,
      deliveryFeeInr: nextFee,
      minutesPerKm: nextSpeed,
      cancelledPreviews: invalidated.length,
    };
  });
}

export async function getCurrentGstRate(): Promise<number> {
  const settings = await getGlobalCommerceSettings();
  return settings.gstRate;
}

export async function getActiveModel(): Promise<string> {
  try {
    const rows = await db
      .select({ activeModel: appSettings.activeModel })
      .from(appSettings)
      .where(eq(appSettings.key, 'global'))
      .limit(1);
    if (rows.length > 0 && rows[0].activeModel) {
      return sanitizeModelId(rows[0].activeModel);
    }
  } catch {
    // fallback cleanly
  }
  return sanitizeModelId(process.env['GEMINI_MODEL']);
}

export async function updateActiveModel(modelId: string, updatedBy: string): Promise<string> {
  if (!ALLOWED_MODEL_IDS.includes(modelId)) {
    throw new CommerceError(
      ERROR_CODES.INVALID_INPUT,
      `Unsupported model "${modelId}". Choose one of: ${ALLOWED_MODEL_IDS.join(', ')}.`,
      400
    );
  }
  await db
    .insert(appSettings)
    .values({
      key: 'global',
      gstRate: DEFAULT_GST_RATE.toFixed(2),
      activeModel: modelId,
      updatedAt: new Date(),
      updatedBy,
    })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: {
        activeModel: modelId,
        updatedAt: new Date(),
        updatedBy,
      },
    });
  return modelId;
}

/**
 * Admin-only GST update (0%–18%). Atomically updates app_settings AND invalidates
 * all pending unused order_confirmations so stale tax quotes can never be placed.
 */
export async function updateGstRate(
  newRate: number,
  updatedBy: string
): Promise<{ gstRate: number; cancelledPreviews: number }> {
  if (!Number.isFinite(newRate) || newRate < MIN_GST_RATE || newRate > MAX_GST_RATE) {
    throw new CommerceError(
      ERROR_CODES.INVALID_INPUT,
      `GST rate must be between ${MIN_GST_RATE}% and ${MAX_GST_RATE}%.`,
      400
    );
  }
  const rounded = Number(newRate.toFixed(2));

  return db.transaction(async (tx) => {
    await tx
      .insert(appSettings)
      .values({
        key: 'global',
        gstRate: rounded.toFixed(2),
        updatedAt: new Date(),
        updatedBy,
      })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: {
          gstRate: rounded.toFixed(2),
          updatedAt: new Date(),
          updatedBy,
        },
      });

    const invalidated = await tx
      .update(orderConfirmations)
      .set({ invalidatedReason: 'GST_RATE_CHANGED' })
      .where(
        and(isNull(orderConfirmations.usedAt), isNull(orderConfirmations.invalidatedReason))
      )
      .returning({ id: orderConfirmations.confirmationId });

    // Clear pending confirmation pointers on chat sessions so users re-preview cleanly
    await tx
      .update(chatSessions)
      .set({ pendingConfirmationId: null, awaitingHighValueConfirm: false });

    return { gstRate: rounded, cancelledPreviews: invalidated.length };
  });
}

function combineExcludedAllergens(
  userAllergens: string[],
  sessionAllergens: string[] = [],
  extraAllergens: string[] = []
): { canonical: string[]; unverifiable: string[] } {
  const combined = [...userAllergens, ...sessionAllergens, ...extraAllergens];
  return normalizeAllergens(combined);
}

function computeCartHash(
  restaurantId: string,
  items: Array<{ dishId: string; quantity: number; price: number }>
): string {
  const sorted = [...items]
    .sort((a, b) => a.dishId.localeCompare(b.dishId))
    .map((i) => `${i.dishId}:${i.quantity}:${i.price}`)
    .join('|');
  return crypto.createHash('sha256').update(`${restaurantId}#${sorted}`).digest('hex').slice(0, 24);
}

export interface SafeRestaurantSummary {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  rating: number;
  openHours: string;
  isOpenNow: boolean;
  priceBand: number;
  travelMinutes: number;
  // NOTE: `description` is intentionally OMITTED to eliminate prompt-injection surface.
}

export interface SafeDishSummary {
  id: string;
  restaurantId: string;
  restaurantName: string;
  cuisine: string;
  name: string;
  baseName: string;
  vegType: string;
  jainFriendly: boolean;
  spiceLevel: number;
  spiceLabel: SpicePref;
  listedAllergens: string[];
  priceInr: number;
  priceWithGstInr: number;
  prepMinutes: number;
  etaMinutes: number;
  rating: number;
}

export async function searchRestaurantsAndDishes(
  user: UserRecord,
  params: {
    query?: string;
    cuisine?: string;
    spice?: SpicePref;
    maxPriceInr?: number;
    maxEtaMin?: number;
    extraExcludeAllergens?: string[];
    limit?: number;
  },
  sessionConstraints: SessionConstraints = emptySessionConstraints(),
  clockOverride?: Date | string
) {
  const effectiveDiet: DietType = stricterDiet(user.diet, sessionConstraints.tightenDiet);
  const allergenCheck = combineExcludedAllergens(
    user.allergens ?? [],
    sessionConstraints.extraExcludeAllergens ?? [],
    params.extraExcludeAllergens ?? []
  );
  const gstRate = await getCurrentGstRate();

  const cityRestaurants = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      city: restaurants.city,
      cuisine: restaurants.cuisine,
      lat: restaurants.lat,
      lng: restaurants.lng,
      rating: restaurants.rating,
      openHours: restaurants.openHours,
      isOpen: restaurants.isOpen,
      priceBand: restaurants.priceBand,
    })
    .from(restaurants)
    .where(sql`lower(${restaurants.city}) = lower(${user.city})`);

  const openRestaurants = cityRestaurants.filter(
    (r) => checkRestaurantOpen(r, { nowOverride: clockOverride }).open
  );

  const restMap = new Map(openRestaurants.map((r) => [r.id, r]));
  const openIds = openRestaurants.map((r) => r.id);

  const maxTotalInr = (() => {
    const candidates = [params.maxPriceInr, sessionConstraints.maxPriceInr].filter(
      (n): n is number => typeof n === 'number' && n > 0
    );
    return candidates.length > 0 ? Math.min(...candidates) : null;
  })();

  const maxEtaMin = (() => {
    const candidates = [params.maxEtaMin, sessionConstraints.maxEtaMin].filter(
      (n): n is number => typeof n === 'number' && n > 0
    );
    return candidates.length > 0 ? Math.min(...candidates) : null;
  })();

  if (openIds.length === 0) {
    return {
      city: user.city,
      gstRate,
      clockIst: getCurrentIstMinutes(clockOverride).formatted,
      effectiveDiet,
      excludedAllergens: allergenCheck.canonical,
      unverifiableAllergens: allergenCheck.unverifiable,
      restaurants: [] as SafeRestaurantSummary[],
      dishes: [] as SafeDishSummary[],
      rankingDebug: [] as ToolTraceEntry['rankingDebug'],
      note: 'No restaurants are currently open in your city.',
    };
  }

  const allDishes = await db
    .select()
    .from(dishes)
    .where(sql`${dishes.restaurantId} = ANY(${sql.raw(`ARRAY[${openIds.map((id) => `'${id.replace(/'/g, '')}'`).join(',')}]::text[]`)})`);

  const settings = await getGlobalCommerceSettings();
  const travelMap = new Map<string, number>();
  for (const r of openRestaurants) {
    travelMap.set(r.id, computeTravelMinutes(user.lat, user.lng, r.lat, r.lng, settings.minutesPerKm));
  }

  const preferredCuisine = (params.cuisine ?? sessionConstraints.cuisine ?? '').trim().toLowerCase();
  const preferredSpice = params.spice ?? sessionConstraints.spice ?? null;

  const allowedDishes: SafeDishSummary[] = [];
  for (const d of allDishes) {
    const rest = restMap.get(d.restaurantId);
    if (!rest) continue;

    if (!checkDietAllowed(d.vegType, d.jainFriendly, effectiveDiet).allowed) continue;
    if (!checkAllergensAllowed(d.allergens, allergenCheck.canonical).allowed) continue;

    // Cuisine and spice are search preferences ONLY (never block cart/order).
    if (preferredCuisine && !rest.cuisine.toLowerCase().includes(preferredCuisine) && !d.name.toLowerCase().includes(preferredCuisine)) {
      continue;
    }
    if (preferredSpice && !spiceMatchesPreference(d.spiceLevel, preferredSpice)) {
      continue;
    }

    const travelMin = travelMap.get(rest.id) ?? 15;
    const etaMinutes = d.prepMinutes + travelMin;
    if (maxEtaMin !== null && etaMinutes > maxEtaMin) continue;

    const priced = calculateOrderTotals([{ priceInr: d.price, quantity: 1 }], gstRate);
    // Honor user's budgetIncludesGst setting (defaults true per Revision 2)
    const comparablePriceInr = user.budgetIncludesGst === false ? priced.subtotalInr : priced.grandTotalInr;
    if (maxTotalInr !== null && comparablePriceInr > maxTotalInr) continue;

    allowedDishes.push({
      id: d.id,
      restaurantId: d.restaurantId,
      restaurantName: rest.name,
      cuisine: rest.cuisine,
      name: d.name,
      baseName: d.baseName,
      vegType: d.vegType,
      jainFriendly: d.jainFriendly,
      spiceLevel: d.spiceLevel,
      spiceLabel: spiceLabel(d.spiceLevel),
      listedAllergens: Array.isArray(d.allergens) ? d.allergens : [],
      priceInr: d.price,
      priceWithGstInr: priced.grandTotalInr,
      prepMinutes: d.prepMinutes,
      etaMinutes,
      rating: d.rating,
    });
  }

  const queryText = (params.query ?? '').trim();
  const queryTerms = tokenizeSearchQuery(queryText);

  // Track dishes matching query terms that were hidden by diet/allergen/price/ETA filters
  // so Genie explains honestly WHY (e.g., "24 Chocolate Brownies exist but contain egg/dairy/gluten")
  // instead of claiming the dish does not exist.
  const DESSERT_REGEX =
    /\b(brownie|gulab|jamun|rasmalai|custard|halwa|kheer|cake|ice\s*cream|kulfi|ladoo|laddu|jalebi|payasam|mysore\s*pak|tiramisu|mousse|pastry|sweet|dessert|falooda|barfi|rasgulla|shrikhand|phirni)\b/i;
  const isDessertQuery = /\b(dessert|desserts|sweet|sweets|mithai|meetha)\b/i.test(queryText);
  const dishMatchesQueryText = (dName: string, dBase: string) => {
    if (isDessertQuery && DESSERT_REGEX.test(dName)) return true;
    if (queryTerms.length === 0) return false;
    const hay = `${dName} ${dBase}`.toLowerCase();
    return queryTerms.every((t) => hay.includes(t));
  };

  let blockedByDiet = 0;
  let blockedByAllergens = new Set<string>();
  let blockedByAllergenCount = 0;
  let blockedByPriceOrEta = 0;
  let blockedTotal = 0;

  if (queryTerms.length > 0) {
    for (const d of allDishes) {
      if (!restMap.has(d.restaurantId)) continue;
      if (!dishMatchesQueryText(d.name, d.baseName)) continue;
      const dietCheck = checkDietAllowed(d.vegType, d.jainFriendly, effectiveDiet);
      const algCheck = checkAllergensAllowed(d.allergens, allergenCheck.canonical);
      const rest = restMap.get(d.restaurantId)!;
      const travelMin = travelMap.get(rest.id) ?? 15;
      const etaMinutes = d.prepMinutes + travelMin;
      const priced = calculateOrderTotals([{ priceInr: d.price, quantity: 1 }], gstRate);
      const comparablePriceInr = user.budgetIncludesGst === false ? priced.subtotalInr : priced.grandTotalInr;
      const priceBlocked = maxTotalInr !== null && comparablePriceInr > maxTotalInr;
      const etaBlocked = maxEtaMin !== null && etaMinutes > maxEtaMin;

      if (!dietCheck.allowed || !algCheck.allowed || priceBlocked || etaBlocked) {
        blockedTotal += 1;
        if (!dietCheck.allowed) blockedByDiet += 1;
        if (!algCheck.allowed) {
          blockedByAllergenCount += 1;
          for (const a of Array.isArray(d.allergens) ? d.allergens : []) {
            if (allergenCheck.canonical.includes(String(a).toLowerCase() as never)) {
              blockedByAllergens.add(String(a).toLowerCase());
            }
          }
        }
        if (priceBlocked || etaBlocked) blockedByPriceOrEta += 1;
      }
    }
  }

  const bm25Scores = computeNormalizedBm25(
    allowedDishes.map((d) => ({
      id: d.id,
      text: `${d.name} ${d.baseName} ${d.restaurantName} ${d.cuisine} ${d.spiceLabel}${DESSERT_REGEX.test(d.name) ? ' dessert sweet mithai' : ''}`,
    })),
    queryTerms
  );

  // If user typed a specific query and matches exist with BM25 > 0, prioritize those strongly
  const scored = allowedDishes.map((d) => {
    const bm25Norm = bm25Scores.get(d.id) ?? 0;
    const ratingNorm = Math.max(0, Math.min(1, (d.rating - 1) / 4));
    const finalScore =
      queryTerms.length > 0
        ? Number((0.75 * bm25Norm + 0.25 * ratingNorm).toFixed(4))
        : Number(ratingNorm.toFixed(4));
    return { dish: d, bm25Norm, ratingNorm, finalScore };
  });

  scored.sort((a, b) => {
    if (queryTerms.length > 0) {
      if ((a.bm25Norm > 0) !== (b.bm25Norm > 0)) return a.bm25Norm > 0 ? -1 : 1;
    }
    if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
    return a.dish.priceWithGstInr - b.dish.priceWithGstInr;
  });

  const limit = Math.min(Math.max(params.limit ?? 12, 1), 40);
  const hasBm25Match = scored.some((s) => s.bm25Norm > 0);
  const topScored =
    queryTerms.length > 0
      ? hasBm25Match
        ? scored.filter((s) => s.bm25Norm > 0).slice(0, limit)
        : blockedTotal > 0 || !preferredCuisine
          ? []
          : scored.slice(0, limit)
      : scored.slice(0, limit);

  const blockedReasons: string[] = [];
  if (blockedByDiet > 0) {
    blockedReasons.push(`${blockedByDiet} hidden by your diet (${effectiveDiet})`);
  }
  if (blockedByAllergenCount > 0) {
    blockedReasons.push(
      `${blockedByAllergenCount} hidden by allergen filter (${Array.from(blockedByAllergens).join(', ')})`
    );
  }
  if (blockedByPriceOrEta > 0) {
    blockedReasons.push(`${blockedByPriceOrEta} hidden by price/ETA limit`);
  }
  const blockedSummary =
    blockedTotal > 0
      ? {
          count: blockedTotal,
          reasons: blockedReasons,
          note: `${blockedTotal} matching dish(es) exist in open ${user.city} restaurants but were filtered out: ${blockedReasons.join('; ')}.`,
        }
      : null;

  const matchingRestIds = new Set(topScored.map((s) => s.dish.restaurantId));
  const safeRestaurants: SafeRestaurantSummary[] = openRestaurants
    .filter((r) =>
      matchingRestIds.size > 0
        ? matchingRestIds.has(r.id)
        : !preferredCuisine || r.cuisine.toLowerCase().includes(preferredCuisine)
    )
    .sort((a, b) => b.rating - a.rating)
    .slice(0, 8)
    .map((r) => ({
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      rating: r.rating,
      openHours: r.openHours,
      isOpenNow: true,
      priceBand: r.priceBand,
      travelMinutes: travelMap.get(r.id) ?? 15,
    }));

  // Exact match check for requested restaurant name in user's city (helps prevent silent substitution)
  const exactRestaurantFound =
    queryText.length === 0
      ? null
      : openRestaurants.some((r) => r.name.toLowerCase().includes(queryText.toLowerCase()));

  return {
    city: user.city,
    gstRate,
    clockIst: getCurrentIstMinutes(clockOverride).formatted,
    effectiveDiet,
    excludedAllergens: allergenCheck.canonical,
    unverifiableAllergens: allergenCheck.unverifiable,
    exactRestaurantFound,
    appliedFilters: {
      cuisine: preferredCuisine || null,
      spice: preferredSpice,
      maxTotalInr,
      maxEtaMin,
    },
    totalMatchingDishes: queryTerms.length > 0 ? scored.filter((s) => s.bm25Norm > 0).length : scored.length,
    blockedSummary,
    restaurants: safeRestaurants,
    dishes: topScored.map((s) => s.dish),
    rankingDebug: topScored.slice(0, 6).map((s) => ({
      dishId: s.dish.id,
      name: s.dish.name,
      bm25Norm: s.bm25Norm,
      ratingNorm: Number(s.ratingNorm.toFixed(4)),
      finalScore: s.finalScore,
    })),
    safetyNote:
      'Listed allergens come from dataset records; kitchen cross-contact is not covered by the data. Prices shown with GST use the current admin rate.',
  };
}

export async function getRestaurantMenu(
  user: UserRecord,
  restaurantId: string,
  extraExcludeAllergens: string[] = [],
  sessionConstraints: SessionConstraints = emptySessionConstraints(),
  clockOverride?: Date | string
) {
  const rows = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      city: restaurants.city,
      cuisine: restaurants.cuisine,
      lat: restaurants.lat,
      lng: restaurants.lng,
      rating: restaurants.rating,
      openHours: restaurants.openHours,
      isOpen: restaurants.isOpen,
      priceBand: restaurants.priceBand,
    })
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId))
    .limit(1);

  if (rows.length === 0) {
    throw new CommerceError(ERROR_CODES.NOT_FOUND, `Restaurant "${restaurantId}" was not found.`, 404);
  }
  const rest = rows[0];
  if (rest.city.toLowerCase() !== user.city.toLowerCase()) {
    throw new CommerceError(
      ERROR_CODES.NOT_FOUND,
      `Restaurant "${rest.name}" is in ${rest.city}, not your selected city (${user.city}).`,
      404
    );
  }
  const openCheck = checkRestaurantOpen(rest, { nowOverride: clockOverride });
  if (!openCheck.open) {
    throw new CommerceError(ERROR_CODES.RESTAURANT_CLOSED, openCheck.reason ?? 'Restaurant is closed.', 400);
  }

  const gstRate = await getCurrentGstRate();
  const effectiveDiet = stricterDiet(user.diet, sessionConstraints.tightenDiet);
  const allergenCheck = combineExcludedAllergens(
    user.allergens ?? [],
    sessionConstraints.extraExcludeAllergens ?? [],
    extraExcludeAllergens
  );
  const restSettings = await getGlobalCommerceSettings();
  const travelMinutes = computeTravelMinutes(user.lat, user.lng, rest.lat, rest.lng, restSettings.minutesPerKm);

  const restDishes = await db
    .select()
    .from(dishes)
    .where(eq(dishes.restaurantId, rest.id));

  const allowedDishes: SafeDishSummary[] = [];
  let filteredOutCount = 0;

  for (const d of restDishes) {
    const dOk = checkDietAllowed(d.vegType, d.jainFriendly, effectiveDiet).allowed;
    const aOk = checkAllergensAllowed(d.allergens, allergenCheck.canonical).allowed;
    if (!dOk || !aOk) {
      filteredOutCount++;
      continue;
    }
    const priced = calculateOrderTotals([{ priceInr: d.price, quantity: 1 }], gstRate);
    allowedDishes.push({
      id: d.id,
      restaurantId: d.restaurantId,
      restaurantName: rest.name,
      cuisine: rest.cuisine,
      name: d.name,
      baseName: d.baseName,
      vegType: d.vegType,
      jainFriendly: d.jainFriendly,
      spiceLevel: d.spiceLevel,
      spiceLabel: spiceLabel(d.spiceLevel),
      listedAllergens: Array.isArray(d.allergens) ? d.allergens : [],
      priceInr: d.price,
      priceWithGstInr: priced.grandTotalInr,
      prepMinutes: d.prepMinutes,
      etaMinutes: d.prepMinutes + travelMinutes,
      rating: d.rating,
    });
  }

  allowedDishes.sort((a, b) => b.rating - a.rating);

  return {
    restaurant: {
      id: rest.id,
      name: rest.name,
      city: rest.city,
      cuisine: rest.cuisine,
      rating: rest.rating,
      openHours: rest.openHours,
      isOpenNow: true,
      priceBand: rest.priceBand,
      travelMinutes,
    },
    gstRate,
    effectiveDiet,
    excludedAllergens: allergenCheck.canonical,
    unverifiableAllergens: allergenCheck.unverifiable,
    filteredOutCount,
    dishes: allowedDishes,
    safetyNote:
      'Listed allergens come from dataset records; kitchen cross-contact is not covered by the data.',
  };
}

export async function viewCart(user: UserRecord) {
  const settings = await getGlobalCommerceSettings();
  const gstRate = settings.gstRate;
  const deliveryFeePaiseDefault = Math.round(settings.deliveryFeeInr * 100);
  const cartRows = await db.select().from(carts).where(eq(carts.userId, user.id)).limit(1);
  if (cartRows.length === 0) {
    return {
      restaurantId: null,
      restaurantName: null,
      city: user.city,
      version: 0,
      cartHash: '',
      items: [],
      subtotalPaise: 0,
      gstRate,
      gstPaise: 0,
      deliveryFeePaise: 0,
      grandTotalPaise: 0,
      subtotalInr: 0,
      gstInr: 0,
      deliveryFeeInr: settings.deliveryFeeInr,
      grandTotalInr: 0,
      highValueThresholdInr: settings.highValueThresholdInr,
      etaMinutes: 0,
      requiresHighValueConfirm: false,
      formatted: {
        subtotal: '₹0',
        gst: '₹0',
        deliveryFee: formatInr(deliveryFeePaiseDefault),
        grandTotal: '₹0',
      },
    };
  }

  const cart = cartRows[0];
  const joined = await db
    .select({
      quantity: cartItems.quantity,
      acknowledgedWarnings: cartItems.acknowledgedWarnings,
      dish: dishes,
      restaurant: {
        id: restaurants.id,
        name: restaurants.name,
        city: restaurants.city,
        lat: restaurants.lat,
        lng: restaurants.lng,
        openHours: restaurants.openHours,
        isOpen: restaurants.isOpen,
      },
    })
    .from(cartItems)
    .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(eq(cartItems.cartId, cart.id));

  if (joined.length === 0) {
    return {
      restaurantId: null,
      restaurantName: null,
      city: user.city,
      version: cart.version,
      cartHash: '',
      items: [],
      subtotalPaise: 0,
      gstRate,
      gstPaise: 0,
      deliveryFeePaise: 0,
      grandTotalPaise: 0,
      subtotalInr: 0,
      gstInr: 0,
      deliveryFeeInr: settings.deliveryFeeInr,
      grandTotalInr: 0,
      highValueThresholdInr: settings.highValueThresholdInr,
      etaMinutes: 0,
      requiresHighValueConfirm: false,
      formatted: {
        subtotal: '₹0',
        gst: '₹0',
        deliveryFee: formatInr(deliveryFeePaiseDefault),
        grandTotal: '₹0',
      },
    };
  }

  const rest = joined[0].restaurant;
  const travelMinutes = computeTravelMinutes(
    user.lat,
    user.lng,
    rest.lat,
    rest.lng,
    settings.minutesPerKm
  );
  const etaMinutes = computeCartEta(
    joined.map((r) => r.dish.prepMinutes),
    travelMinutes
  );

  const totals = calculateOrderTotals(
    joined.map((r) => ({ priceInr: r.dish.price, quantity: r.quantity })),
    gstRate,
    {
      deliveryFeeInr: settings.deliveryFeeInr,
      highValueThresholdInr: settings.highValueThresholdInr,
    }
  );
  const cartHash = computeCartHash(
    rest.id,
    joined.map((r) => ({ dishId: r.dish.id, quantity: r.quantity, price: r.dish.price }))
  );

  return {
    restaurantId: rest.id,
    restaurantName: rest.name,
    city: rest.city,
    version: cart.version,
    cartHash,
    items: joined.map((r) => ({
      dishId: r.dish.id,
      name: r.dish.name,
      baseName: r.dish.baseName,
      vegType: r.dish.vegType,
      jainFriendly: r.dish.jainFriendly,
      spiceLevel: r.dish.spiceLevel,
      listedAllergens: Array.isArray(r.dish.allergens) ? r.dish.allergens : [],
      unitPriceInr: r.dish.price,
      quantity: r.quantity,
      lineTotalInr: r.dish.price * r.quantity,
      prepMinutes: r.dish.prepMinutes,
      acknowledgedWarnings: Array.isArray(r.acknowledgedWarnings) ? r.acknowledgedWarnings : [],
    })),
    subtotalPaise: totals.subtotalPaise,
    gstRate: totals.gstRate,
    gstPaise: totals.gstPaise,
    deliveryFeePaise: totals.deliveryFeePaise,
    grandTotalPaise: totals.grandTotalPaise,
    subtotalInr: totals.subtotalInr,
    gstInr: totals.gstInr,
    deliveryFeeInr: totals.deliveryFeeInr,
    grandTotalInr: totals.grandTotalInr,
    highValueThresholdInr: totals.highValueThresholdInr,
    etaMinutes,
    requiresHighValueConfirm: totals.requiresHighValueConfirm,
    formatted: {
      subtotal: formatInr(totals.subtotalPaise),
      gst: formatInr(totals.gstPaise),
      deliveryFee: formatInr(totals.deliveryFeePaise),
      grandTotal: formatInr(totals.grandTotalPaise),
    },
  };
}

export function evaluateDishWarnings(
  dish: {
    vegType: string;
    jainFriendly: boolean;
    allergens: unknown;
  },
  effectiveDiet: DietType,
  excludedAllergens: string[]
): {
  hardBlocked: boolean;
  hardReason?: string;
  warnings: string[];
  dietBlocked: boolean;
  blockedBy: string[];
} {
  const allergenValidity = validateDishAllergens(dish.allergens);
  if (!allergenValidity.valid) {
    return {
      hardBlocked: true,
      hardReason: allergenValidity.reason ?? 'Dish allergen data is missing or invalid.',
      warnings: [],
      dietBlocked: false,
      blockedBy: [],
    };
  }
  const warnings: string[] = [];
  const dietResult = checkDietAllowed(dish.vegType, dish.jainFriendly, effectiveDiet);
  const dietBlocked = !dietResult.allowed;
  if (dietBlocked) {
    if (effectiveDiet === 'veg') {
      warnings.push(
        dish.vegType === 'egg'
          ? 'contains egg (your profile is veg)'
          : 'contains non-veg ingredients (your profile is veg)'
      );
    } else if (effectiveDiet === 'jain') {
      warnings.push('not Jain-friendly (your profile is Jain)');
    } else {
      warnings.push(
        dish.vegType === 'nonveg'
          ? 'contains non-veg ingredients (your profile is eggetarian)'
          : (dietResult.reason ?? 'conflicts with your diet preference')
      );
    }
  }
  const allergyResult = checkAllergensAllowed(dish.allergens, excludedAllergens);
  const blockedBy = allergyResult.blockedBy ?? [];
  if (!allergyResult.allowed && blockedBy.length > 0) {
    const label = blockedBy.map((a) => a.replace(/_/g, ' ')).join(', ');
    warnings.push(`contains ${label} (excluded allergen)`);
  }
  return { hardBlocked: false, warnings, dietBlocked, blockedBy };
}

export async function addToCart(
  user: UserRecord,
  input: {
    dishId: string;
    quantity: number;
    mode?: 'add' | 'set';
    extraExcludeAllergens?: string[];
    acknowledgeWarnings?: boolean;
  },
  sessionConstraints: SessionConstraints = emptySessionConstraints(),
  clockOverride?: Date | string
) {
  const mode = input.mode ?? 'add';
  const qty = Math.floor(input.quantity);
  if (!Number.isFinite(qty) || qty < 0 || qty > 50) {
    throw new CommerceError(ERROR_CODES.INVALID_INPUT, 'Quantity must be between 0 and 50.', 400);
  }

  // Handle removal (`mode: 'set', quantity: 0`) cleanly before strict dish checks
  if (mode === 'set' && qty === 0) {
    const existingCart = await db.select().from(carts).where(eq(carts.userId, user.id)).limit(1);
    if (existingCart.length > 0) {
      await db
        .delete(cartItems)
        .where(and(eq(cartItems.cartId, existingCart[0].id), eq(cartItems.dishId, input.dishId)));
      const remaining = await db
        .select({ id: cartItems.id })
        .from(cartItems)
        .where(eq(cartItems.cartId, existingCart[0].id));
      await db
        .update(carts)
        .set({
          restaurantId: remaining.length === 0 ? null : existingCart[0].restaurantId,
          city: remaining.length === 0 ? null : existingCart[0].city,
          version: existingCart[0].version + 1,
          updatedAt: new Date(),
        })
        .where(eq(carts.id, existingCart[0].id));
    }
    return viewCart(user);
  }

  if (qty === 0 && mode === 'add') {
    return viewCart(user);
  }

  const dishRows = await db
    .select({
      dish: dishes,
      restaurant: restaurants,
    })
    .from(dishes)
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(eq(dishes.id, input.dishId))
    .limit(1);

  if (dishRows.length === 0) {
    throw new CommerceError(ERROR_CODES.NOT_FOUND, `Dish "${input.dishId}" was not found.`, 404);
  }

  const { dish, restaurant } = dishRows[0];

  if (restaurant.city.toLowerCase() !== user.city.toLowerCase()) {
    throw new CommerceError(
      ERROR_CODES.RESTAURANT_CONFLICT,
      `"${dish.name}" is from ${restaurant.city}, which does not match your city (${user.city}).`,
      400
    );
  }

  const openCheck = checkRestaurantOpen(restaurant, { nowOverride: clockOverride });
  if (!openCheck.open) {
    throw new CommerceError(ERROR_CODES.RESTAURANT_CLOSED, openCheck.reason ?? 'Restaurant is closed.', 400);
  }

  // Evaluate diet & allergens (cuisine & spice remain search prefs only)
  const effectiveDiet = stricterDiet(user.diet, sessionConstraints.tightenDiet);
  const allergenCheck = combineExcludedAllergens(
    user.allergens ?? [],
    sessionConstraints.extraExcludeAllergens ?? [],
    input.extraExcludeAllergens ?? []
  );
  const warningEval = evaluateDishWarnings(dish, effectiveDiet, allergenCheck.canonical);
  if (warningEval.hardBlocked) {
    throw new CommerceError(
      ERROR_CODES.ALLERGEN_BLOCKED,
      warningEval.hardReason ?? 'Dish allergen data is missing or invalid.',
      400,
      { canOverride: false, dishId: dish.id, dishName: dish.name }
    );
  }

  if (warningEval.warnings.length > 0 && !input.acknowledgeWarnings) {
    const code = warningEval.dietBlocked ? ERROR_CODES.DIET_BLOCKED : ERROR_CODES.ALLERGEN_BLOCKED;
    const summary = warningEval.warnings.join('; ');
    throw new CommerceError(
      code,
      `${dish.name} ${summary}. Do you still want to add it?`,
      409,
      {
        canOverride: true,
        dishId: dish.id,
        dishName: dish.name,
        quantity: qty,
        mode,
        warnings: warningEval.warnings,
        blockedBy: warningEval.blockedBy,
        diet: effectiveDiet,
      }
    );
  }

  await db.transaction(async (tx) => {
    let [cart] = await tx.select().from(carts).where(eq(carts.userId, user.id)).limit(1);
    if (!cart) {
      [cart] = await tx
        .insert(carts)
        .values({
          userId: user.id,
          restaurantId: restaurant.id,
          city: restaurant.city,
          version: 1,
        })
        .returning();
    } else if (cart.restaurantId && cart.restaurantId !== restaurant.id) {
      throw new CommerceError(
        ERROR_CODES.RESTAURANT_CONFLICT,
        'Your cart already contains items from another restaurant. Remove those items before switching restaurants.',
        400,
        { currentRestaurantId: cart.restaurantId, requestedRestaurantId: restaurant.id }
      );
    }

    const existingItem = await tx
      .select()
      .from(cartItems)
      .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, dish.id)))
      .limit(1);

    const newQty =
      mode === 'set' ? qty : existingItem.length > 0 ? existingItem[0].quantity + qty : qty;

    if (newQty > 50) {
      throw new CommerceError(ERROR_CODES.INVALID_INPUT, 'Maximum quantity per dish is 50.', 400);
    }

    const existingWarnings =
      existingItem.length > 0 && Array.isArray(existingItem[0].acknowledgedWarnings)
        ? existingItem[0].acknowledgedWarnings
        : [];
    const mergedWarnings = Array.from(new Set([...existingWarnings, ...warningEval.warnings]));

    if (existingItem.length > 0) {
      await tx
        .update(cartItems)
        .set({
          quantity: newQty,
          acknowledgedWarnings: mergedWarnings,
          updatedAt: new Date(),
        })
        .where(eq(cartItems.id, existingItem[0].id));
    } else {
      await tx.insert(cartItems).values({
        cartId: cart.id,
        dishId: dish.id,
        quantity: newQty,
        acknowledgedWarnings: mergedWarnings,
      });
    }

    await tx
      .update(carts)
      .set({
        restaurantId: restaurant.id,
        city: restaurant.city,
        version: cart.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(carts.id, cart.id));
  });

  return viewCart(user);
}

export async function clearCart(user: UserRecord) {
  const existing = await db.select().from(carts).where(eq(carts.userId, user.id)).limit(1);
  if (existing.length > 0) {
    await db.delete(cartItems).where(eq(cartItems.cartId, existing[0].id));
    await db
      .update(carts)
      .set({ restaurantId: null, city: null, version: existing[0].version + 1, updatedAt: new Date() })
      .where(eq(carts.id, existing[0].id));
  }
  return viewCart(user);
}

export async function previewOrder(
  user: UserRecord,
  input: {
    extraExcludeAllergens?: string[];
    maxTotalInr?: number;
  } = {},
  sessionConstraints: SessionConstraints = emptySessionConstraints(),
  clockOverride?: Date | string
) {
  const cart = await viewCart(user);
  if (cart.items.length === 0 || !cart.restaurantId) {
    throw new CommerceError(ERROR_CODES.INVALID_INPUT, 'Your cart is empty.', 400);
  }

  const restRows = await db
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, cart.restaurantId))
    .limit(1);
  if (restRows.length === 0) {
    throw new CommerceError(ERROR_CODES.NOT_FOUND, 'Cart restaurant no longer exists.', 404);
  }
  const rest = restRows[0];
  const openCheck = checkRestaurantOpen(rest, { nowOverride: clockOverride });
  if (!openCheck.open) {
    throw new CommerceError(ERROR_CODES.RESTAURANT_CLOSED, openCheck.reason ?? 'Restaurant is closed.', 400);
  }

  const effectiveDiet = stricterDiet(user.diet, sessionConstraints.tightenDiet);
  const allergenCheck = combineExcludedAllergens(
    user.allergens ?? [],
    sessionConstraints.extraExcludeAllergens ?? [],
    input.extraExcludeAllergens ?? []
  );

  // Re-validate every item in the cart against diet & allergens, allowing items whose warnings the user explicitly acknowledged
  for (const item of cart.items) {
    const evalRes = evaluateDishWarnings(
      {
        vegType: item.vegType,
        jainFriendly: item.jainFriendly,
        allergens: item.listedAllergens,
      },
      effectiveDiet,
      allergenCheck.canonical
    );
    if (evalRes.hardBlocked) {
      throw new CommerceError(ERROR_CODES.ALLERGEN_BLOCKED, `${item.name}: ${evalRes.hardReason}`, 400, {
        dishId: item.dishId,
      });
    }
    const acked = new Set(item.acknowledgedWarnings ?? []);
    const unacked = evalRes.warnings.filter((w) => !acked.has(w));
    if (unacked.length > 0) {
      throw new CommerceError(
        evalRes.dietBlocked ? ERROR_CODES.DIET_BLOCKED : ERROR_CODES.ALLERGEN_BLOCKED,
        `${item.name} ${unacked.join('; ')}. Please confirm before previewing.`,
        409,
        { canOverride: true, dishId: item.dishId, dishName: item.name, warnings: unacked }
      );
    }
  }

  // Determine effective maxTotal (narrow-only across input and sessionConstraints)
  const capCandidates = [input.maxTotalInr, sessionConstraints.maxPriceInr].filter(
    (n): n is number => typeof n === 'number' && n > 0
  );
  const maxTotalInr = capCandidates.length > 0 ? Math.min(...capCandidates) : null;
  const maxTotalPaise = maxTotalInr !== null ? Math.round(maxTotalInr * 100) : null;
  const inclGst = user.budgetIncludesGst !== false;
  const comparedPaise = inclGst ? cart.grandTotalPaise : cart.subtotalPaise;

  if (maxTotalPaise !== null && comparedPaise > maxTotalPaise) {
    const cameFromSession =
      sessionConstraints.maxPriceInr !== null && sessionConstraints.maxPriceInr === maxTotalInr;
    const modeLabel = inclGst ? `incl. ${cart.gstRate}% GST` : 'excl. GST subtotal';
    const sourceLabel = cameFromSession
      ? `your chat limit of ${formatInr(maxTotalPaise)} (profile default budget is ₹${user.defaultBudget} ${inclGst ? 'incl. GST' : 'excl. GST'})`
      : `your limit of ${formatInr(maxTotalPaise)}`;
    throw new CommerceError(
      ERROR_CODES.BUDGET_EXCEEDED,
      `Cart total ${formatInr(comparedPaise)} (${modeLabel}) exceeds ${sourceLabel}. Clear the chat limit or adjust your cart to continue.`,
      400,
      {
        comparedInr: comparedPaise / 100,
        grandTotalInr: cart.grandTotalInr,
        subtotalInr: cart.subtotalInr,
        maxTotalInr,
        gstRate: cart.gstRate,
        budgetIncludesGst: inclGst,
        cameFromSession,
        profileDefaultBudget: user.defaultBudget,
      }
    );
  }

  const confirmationId = `conf_${crypto.randomBytes(12).toString('hex')}`;
  const expiresAt = new Date(Date.now() + CONFIRMATION_TTL_MS);

  await db.insert(orderConfirmations).values({
    confirmationId,
    userId: user.id,
    restaurantId: rest.id,
    cartHash: cart.cartHash,
    subtotalPaise: cart.subtotalPaise,
    gstRate: cart.gstRate.toFixed(2),
    gstPaise: cart.gstPaise,
    grandTotalPaise: cart.grandTotalPaise,
    excludedAllergensSnapshot: allergenCheck.canonical,
    maxTotalPaiseSnapshot: maxTotalPaise,
    etaMinutes: cart.etaMinutes,
    addressSnapshot: user.address,
    requiresHighValueConfirm: cart.requiresHighValueConfirm,
    expiresAt,
  });

  return {
    confirmationId,
    restaurantId: rest.id,
    restaurantName: rest.name,
    cartHash: cart.cartHash,
    items: cart.items,
    subtotalPaise: cart.subtotalPaise,
    gstRate: cart.gstRate,
    gstPaise: cart.gstPaise,
    grandTotalPaise: cart.grandTotalPaise,
    subtotalInr: cart.subtotalInr,
    gstInr: cart.gstInr,
    grandTotalInr: cart.grandTotalInr,
    etaMinutes: cart.etaMinutes,
    address: user.address,
    excludedAllergens: allergenCheck.canonical,
    maxTotalInr,
    requiresHighValueConfirm: cart.requiresHighValueConfirm,
    deliveryFeeInr: cart.deliveryFeeInr,
    highValueThresholdInr: cart.highValueThresholdInr,
    expiresAt: expiresAt.toISOString(),
    formatted: cart.formatted,
    safetyNote:
      'Listed allergens come from dataset records; kitchen cross-contact is not covered by the data.',
  };
}

/**
 * Atomic order placement:
 * - Verifies owner, expiry, unused status, invalidated_reason, cart hash, current GST rate
 * - Re-runs diet, allergen (user + session + preview snapshot), open hours, max total, >₹2,000 gate
 * - Consumes confirmationId atomically in the same PostgreSQL transaction
 */
export async function placeOrder(
  user: UserRecord,
  input: {
    confirmationId: string;
    highValueConfirmed?: boolean;
  },
  sessionConstraints: SessionConstraints = emptySessionConstraints(),
  clockOverride?: Date | string
) {
  const confirmationId = input.confirmationId?.trim();
  if (!confirmationId) {
    throw new CommerceError(
      ERROR_CODES.CONFIRMATION_INVALID,
      'A valid confirmationId from preview_order is required.',
      400
    );
  }

  const orderResult = await db.transaction(async (tx) => {
    const confRows = await tx
      .select()
      .from(orderConfirmations)
      .where(
        and(
          eq(orderConfirmations.confirmationId, confirmationId),
          eq(orderConfirmations.userId, user.id)
        )
      )
      .limit(1);

    if (confRows.length === 0) {
      throw new CommerceError(
        ERROR_CODES.CONFIRMATION_INVALID,
        'Confirmation ID was not found for your account.',
        400
      );
    }

    const conf = confRows[0];
    if (conf.usedAt) {
      throw new CommerceError(
        ERROR_CODES.CONFIRMATION_INVALID,
        'This confirmation ID has already been used. Please request a new preview.',
        400
      );
    }
    if (conf.invalidatedReason) {
      throw new CommerceError(
        ERROR_CODES.CONFIRMATION_INVALID,
        `This preview was invalidated (${conf.invalidatedReason}). Please preview your order again.`,
        400
      );
    }
    if (conf.expiresAt.getTime() <= Date.now()) {
      throw new CommerceError(
        ERROR_CODES.CONFIRMATION_INVALID,
        'This preview has expired (5-minute limit). Please preview your order again.',
        400
      );
    }

    // Verify GST rate & commerce settings inside transaction
    const settingsRows = await tx
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, 'global'))
      .limit(1);
    const liveGstRate = settingsRows.length > 0 ? Number(settingsRows[0].gstRate) : DEFAULT_GST_RATE;
    const liveDeliveryFeeInr =
      settingsRows.length > 0 ? Number(settingsRows[0].deliveryFeeInr) : 0;
    const liveHighValueThresholdInr =
      settingsRows.length > 0
        ? Number(settingsRows[0].highValueThresholdInr)
        : HIGH_VALUE_THRESHOLD_PAISE / 100;
    const liveMinutesPerKm =
      settingsRows.length > 0 ? Number(settingsRows[0].minutesPerKm) : 3;
    if (Math.abs(liveGstRate - Number(conf.gstRate)) > 0.001) {
      throw new CommerceError(
        ERROR_CODES.CONFIRMATION_INVALID,
        'The GST rate changed after your preview. Please preview your order again.',
        400
      );
    }

    // Load current cart inside transaction
    const cartRows = await tx.select().from(carts).where(eq(carts.userId, user.id)).limit(1);
    if (cartRows.length === 0) {
      throw new CommerceError(ERROR_CODES.CONFIRMATION_INVALID, 'Cart is empty.', 400);
    }
    const cart = cartRows[0];

    const joined = await tx
      .select({
        quantity: cartItems.quantity,
        acknowledgedWarnings: cartItems.acknowledgedWarnings,
        dish: dishes,
        restaurant: restaurants,
      })
      .from(cartItems)
      .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
      .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
      .where(eq(cartItems.cartId, cart.id));

    if (joined.length === 0) {
      throw new CommerceError(ERROR_CODES.CONFIRMATION_INVALID, 'Cart is empty.', 400);
    }

    const rest = joined[0].restaurant;
    if (rest.id !== conf.restaurantId) {
      throw new CommerceError(
        ERROR_CODES.CONFIRMATION_INVALID,
        'Cart restaurant changed since preview. Please preview again.',
        400
      );
    }

    // Verify every item belongs to the same restaurant & city
    if (joined.some((j) => j.restaurant.id !== rest.id || j.restaurant.city.toLowerCase() !== user.city.toLowerCase())) {
      throw new CommerceError(
        ERROR_CODES.RESTAURANT_CONFLICT,
        'Cart must contain items from a single restaurant in your city.',
        400
      );
    }

    const currentHash = computeCartHash(
      rest.id,
      joined.map((j) => ({ dishId: j.dish.id, quantity: j.quantity, price: j.dish.price }))
    );
    if (currentHash !== conf.cartHash) {
      throw new CommerceError(
        ERROR_CODES.CONFIRMATION_INVALID,
        'Cart contents changed since preview. Please preview your order again.',
        400
      );
    }

    // Re-check restaurant open status
    const openCheck = checkRestaurantOpen(rest, { nowOverride: clockOverride });
    if (!openCheck.open) {
      throw new CommerceError(ERROR_CODES.RESTAURANT_CLOSED, openCheck.reason ?? 'Restaurant is closed.', 400);
    }

    // Re-check diet & allergens (union of profile, session constraints, and preview snapshot!)
    const effectiveDiet = stricterDiet(user.diet, sessionConstraints.tightenDiet);
    const allExcluded = combineExcludedAllergens(
      user.allergens ?? [],
      sessionConstraints.extraExcludeAllergens ?? [],
      conf.excludedAllergensSnapshot ?? []
    );

    for (const j of joined) {
      const evalRes = evaluateDishWarnings(j.dish, effectiveDiet, allExcluded.canonical);
      if (evalRes.hardBlocked) {
        throw new CommerceError(ERROR_CODES.ALLERGEN_BLOCKED, `${j.dish.name}: ${evalRes.hardReason}`, 400);
      }
      const acked = new Set(Array.isArray(j.acknowledgedWarnings) ? j.acknowledgedWarnings : []);
      const unacked = evalRes.warnings.filter((w) => !acked.has(w));
      if (unacked.length > 0) {
        throw new CommerceError(
          evalRes.dietBlocked ? ERROR_CODES.DIET_BLOCKED : ERROR_CODES.ALLERGEN_BLOCKED,
          `${j.dish.name} ${unacked.join('; ')}. Please confirm again before placing this order.`,
          409
        );
      }
    }

    // Recompute totals using authoritative DB dish prices, live GST rate & admin settings
    const totals = calculateOrderTotals(
      joined.map((j) => ({ priceInr: j.dish.price, quantity: j.quantity })),
      liveGstRate,
      {
        deliveryFeeInr: liveDeliveryFeeInr,
        highValueThresholdInr: liveHighValueThresholdInr,
      }
    );
    if (totals.grandTotalPaise !== conf.grandTotalPaise) {
      throw new CommerceError(
        ERROR_CODES.CONFIRMATION_INVALID,
        'Order pricing changed after your preview. Please preview your order again.',
        400
      );
    }

    // Re-check maxTotal limit (snapshot & active session limit) respecting user's budgetIncludesGst mode
    const inclGst = user.budgetIncludesGst !== false;
    const comparedPaise = inclGst ? totals.grandTotalPaise : totals.subtotalPaise;
    const maxCapPaiseCandidates = [
      conf.maxTotalPaiseSnapshot,
      sessionConstraints.maxPriceInr !== null ? Math.round(sessionConstraints.maxPriceInr * 100) : null,
    ].filter((n): n is number => typeof n === 'number' && n > 0);
    const maxCapPaise = maxCapPaiseCandidates.length > 0 ? Math.min(...maxCapPaiseCandidates) : null;
    if (maxCapPaise !== null && comparedPaise > maxCapPaise) {
      throw new CommerceError(
        ERROR_CODES.BUDGET_EXCEEDED,
        `Order ${inclGst ? 'grand total' : 'subtotal (excl. GST)'} ${formatInr(comparedPaise)} exceeds your limit of ${formatInr(maxCapPaise)}.`,
        400
      );
    }

    // Configurable high-value grand-total confirmation gate
    if (totals.requiresHighValueConfirm && !input.highValueConfirmed) {
      throw new CommerceError(
        ERROR_CODES.HIGH_VALUE_CONFIRM_REQUIRED,
        `This order's grand total (${formatInr(totals.grandTotalPaise)}) exceeds ${formatInr(Math.round(totals.highValueThresholdInr * 100))}. Please confirm a second time before placing.`,
        409,
        { grandTotalInr: totals.grandTotalInr, thresholdInr: totals.highValueThresholdInr }
      );
    }

    // Atomically consume confirmation ID
    const consumed = await tx
      .update(orderConfirmations)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(orderConfirmations.confirmationId, confirmationId),
          eq(orderConfirmations.userId, user.id),
          isNull(orderConfirmations.usedAt),
          isNull(orderConfirmations.invalidatedReason)
        )
      )
      .returning({ id: orderConfirmations.confirmationId });

    if (consumed.length === 0) {
      throw new CommerceError(
        ERROR_CODES.CONFIRMATION_INVALID,
        'Confirmation ID was already consumed or invalidated.',
        400
      );
    }

    const orderId = `ord_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const travelMinutes = computeTravelMinutes(
      user.lat,
      user.lng,
      rest.lat,
      rest.lng,
      liveMinutesPerKm
    );
    const etaMinutes = computeCartEta(
      joined.map((j) => j.dish.prepMinutes),
      travelMinutes
    );

    const [createdOrder] = await tx
      .insert(orders)
      .values({
        id: orderId,
        userId: user.id,
        restaurantId: rest.id,
        restaurantNameSnapshot: rest.name,
        subtotalPaise: totals.subtotalPaise,
        gstRate: totals.gstRate.toFixed(2),
        gstPaise: totals.gstPaise,
        totalPaise: totals.grandTotalPaise,
        etaMinutes,
        addressSnapshot: conf.addressSnapshot || user.address,
        placedAt: new Date(),
      })
      .returning();

    await tx.insert(orderItems).values(
      joined.map((j) => ({
        orderId,
        dishId: j.dish.id,
        dishNameSnapshot: j.dish.name,
        baseNameSnapshot: j.dish.baseName,
        unitPricePaise: j.dish.price * 100,
        quantity: j.quantity,
        allergensSnapshot: Array.isArray(j.dish.allergens) ? j.dish.allergens : [],
        vegTypeSnapshot: j.dish.vegType,
        jainFriendlySnapshot: j.dish.jainFriendly,
        acknowledgedWarnings: Array.isArray(j.acknowledgedWarnings) ? j.acknowledgedWarnings : [],
      }))
    );

    // Clear cart after successful order placement
    await tx.delete(cartItems).where(eq(cartItems.cartId, cart.id));
    await tx
      .update(carts)
      .set({ restaurantId: null, city: null, version: cart.version + 1, updatedAt: new Date() })
      .where(eq(carts.id, cart.id));

    return {
      orderId: createdOrder.id,
      restaurantId: rest.id,
      restaurantName: rest.name,
      status: 'PLACED' as const,
      subtotalPaise: createdOrder.subtotalPaise,
      gstRate: Number(createdOrder.gstRate),
      gstPaise: createdOrder.gstPaise,
      totalPaise: createdOrder.totalPaise,
      etaMinutes: createdOrder.etaMinutes,
      address: createdOrder.addressSnapshot,
      placedAt: createdOrder.placedAt.toISOString(),
      formatted: {
        subtotal: formatInr(createdOrder.subtotalPaise),
        gst: formatInr(createdOrder.gstPaise),
        grandTotal: formatInr(createdOrder.totalPaise),
      },
      items: joined.map((j) => ({
        dishId: j.dish.id,
        name: j.dish.name,
        quantity: j.quantity,
        unitPriceInr: j.dish.price,
        acknowledgedWarnings: Array.isArray(j.acknowledgedWarnings) ? j.acknowledgedWarnings : [],
      })),
    };
  });

  emitOrderEvent({ userId: user.id, orderId: orderResult.orderId, event: 'placed' });
  return orderResult;
}

export async function trackOrder(user: UserRecord, orderId: string) {
  const rows = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.userId, user.id)))
    .limit(1);

  if (rows.length === 0) {
    throw new CommerceError(ERROR_CODES.NOT_FOUND, `Order "${orderId}" was not found.`, 404);
  }
  const order = rows[0];
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order.id));
  const derived = deriveOrderStatus(order.placedAt, order.cancelledAt);

  return {
    orderId: order.id,
    restaurantId: order.restaurantId,
    restaurantName: order.restaurantNameSnapshot,
    status: derived.status,
    progressPct: derived.progressPct,
    elapsedSec: derived.elapsedSec,
    canCancel: derived.canCancel,
    subtotalPaise: order.subtotalPaise,
    gstRate: Number(order.gstRate),
    gstPaise: order.gstPaise,
    totalPaise: order.totalPaise,
    etaMinutes: order.etaMinutes,
    address: order.addressSnapshot,
    placedAt: order.placedAt.toISOString(),
    cancelledAt: order.cancelledAt ? order.cancelledAt.toISOString() : null,
    formatted: {
      subtotal: formatInr(order.subtotalPaise),
      gst: formatInr(order.gstPaise),
      grandTotal: formatInr(order.totalPaise),
    },
    items: items.map((i) => ({
      dishId: i.dishId,
      name: i.dishNameSnapshot,
      baseName: i.baseNameSnapshot,
      quantity: i.quantity,
      unitPriceInr: i.unitPricePaise / 100,
      acknowledgedWarnings: Array.isArray(i.acknowledgedWarnings) ? i.acknowledgedWarnings : [],
    })),
  };
}

export async function listUserOrders(user: UserRecord, limit = 20) {
  const rows = await db
    .select()
    .from(orders)
    .where(eq(orders.userId, user.id))
    .orderBy(desc(orders.placedAt))
    .limit(limit);

  return Promise.all(rows.map((r) => trackOrder(user, r.id)));
}

export async function cancelOrder(user: UserRecord, orderId: string) {
  const rows = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.userId, user.id)))
    .limit(1);

  if (rows.length === 0) {
    throw new CommerceError(ERROR_CODES.NOT_FOUND, `Order "${orderId}" was not found.`, 404);
  }
  const order = rows[0];
  const derived = deriveOrderStatus(order.placedAt, order.cancelledAt);
  if (derived.status === 'CANCELLED') {
    return trackOrder(user, order.id);
  }
  if (!derived.canCancel) {
    throw new CommerceError(
      ERROR_CODES.CANNOT_CANCEL,
      `Order "${order.id}" is already ${derived.status} and can only be cancelled while PLACED or ACCEPTED.`,
      400
    );
  }

  await db
    .update(orders)
    .set({ cancelledAt: new Date() })
    .where(and(eq(orders.id, order.id), eq(orders.userId, user.id)));

  emitOrderEvent({ userId: user.id, orderId: order.id, event: 'cancelled' });
  return trackOrder(user, order.id);
}

export async function getActiveConfirmationForUser(user: UserRecord, confirmationId: string | null) {
  if (!confirmationId) return null;
  const rows = await db
    .select({
      conf: orderConfirmations,
      restaurantName: restaurants.name,
    })
    .from(orderConfirmations)
    .innerJoin(restaurants, eq(orderConfirmations.restaurantId, restaurants.id))
    .where(
      and(
        eq(orderConfirmations.confirmationId, confirmationId),
        eq(orderConfirmations.userId, user.id)
      )
    )
    .limit(1);

  if (rows.length === 0) return null;
  const { conf, restaurantName } = rows[0];
  const cart = await viewCart(user);
  const gstRate = await getCurrentGstRate();

  const expired = conf.expiresAt.getTime() <= Date.now();
  const used = Boolean(conf.usedAt);
  const invalidated = Boolean(conf.invalidatedReason);
  const cartChanged = cart.cartHash !== conf.cartHash;
  const gstChanged = Math.abs(gstRate - Number(conf.gstRate)) > 0.001;

  return {
    confirmationId: conf.confirmationId,
    restaurantId: conf.restaurantId,
    restaurantName,
    items: cartChanged ? [] : cart.items,
    subtotalPaise: conf.subtotalPaise,
    gstRate: Number(conf.gstRate),
    gstPaise: conf.gstPaise,
    grandTotalPaise: conf.grandTotalPaise,
    etaMinutes: conf.etaMinutes,
    address: conf.addressSnapshot,
    requiresHighValueConfirm: conf.requiresHighValueConfirm,
    deliveryFeeInr: cart.deliveryFeeInr,
    highValueThresholdInr: cart.highValueThresholdInr,
    expiresAt: conf.expiresAt.toISOString(),
    expired,
    used,
    invalidated,
    invalidatedReason: conf.invalidatedReason,
    cartChanged,
    gstChanged,
    canConfirm: !expired && !used && !invalidated && !cartChanged && !gstChanged,
    formatted: {
      subtotal: formatInr(conf.subtotalPaise),
      gst: formatInr(conf.gstPaise),
      deliveryFee: cart.formatted.deliveryFee,
      grandTotal: formatInr(conf.grandTotalPaise),
    },
  };
}

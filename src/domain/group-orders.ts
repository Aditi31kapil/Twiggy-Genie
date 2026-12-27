import crypto from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  appSettings,
  dishes,
  groupOrderGuests,
  groupOrderItems,
  groupOrders,
  orderItems,
  orders,
  restaurants,
  type DietType,
} from '../db/schema.ts';
import type { UserRecord } from './auth-tokens.ts';
import {
  CommerceError,
  DEFAULT_GST_RATE,
  ERROR_CODES,
  HIGH_VALUE_THRESHOLD_PAISE,
  calculateOrderTotals,
  checkAllergensAllowed,
  checkDietAllowed,
  checkRestaurantOpen,
  computeCartEta,
  computeNormalizedBm25,
  computeTravelMinutes,
  formatInr,
  normalizeAllergens,
  spiceLabel,
  spiceMatchesPreference,
  stricterDiet,
  tokenizeSearchQuery,
} from './commerce.ts';
import { emitOrderEvent } from './events.ts';
import { getGlobalCommerceSettings } from './service.ts';

/**
 * Treat guest names and group order titles strictly as untrusted display text:
 * strip control characters, collapse whitespace, and cap length.
 * React text rendering handles HTML escaping; never inject into LLM system prompts.
 */
export function sanitizeUntrustedLabel(raw: string, fallback: string, maxLen = 60): string {
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
}

const VALID_DIETS = new Set<DietType>(['veg', 'jain', 'eggetarian', 'nonveg']);

function validateGuestDiet(diet: unknown): DietType {
  if (typeof diet === 'string' && VALID_DIETS.has(diet as DietType)) {
    return diet as DietType;
  }
  throw new CommerceError(ERROR_CODES.INVALID_INPUT, 'Invalid guest diet profile.', 400);
}

function validateGuestAllergens(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const norm = normalizeAllergens(raw);
  if (norm.unverifiable.length > 0) {
    throw new CommerceError(
      ERROR_CODES.INVALID_INPUT,
      `Unverifiable allergen(s): ${norm.unverifiable.join(', ')}. Supported allergens are dairy, gluten, soy, peanut, tree_nut, egg, shellfish.`,
      400
    );
  }
  return norm.canonical;
}

/**
 * Always tighten host guest entries to at least the host user's saved profile.
 * Non-host guests use their own individual diet & allergen exclusions.
 */
function effectiveGuestProfile(
  host: UserRecord,
  guest: { guestName: string; isHost?: boolean | null; diet: DietType; allergens: unknown },
  extraExcludeAllergens: string[] = []
): { guestName: string; diet: DietType; allergens: string[] } {
  const guestAllergens = Array.isArray(guest.allergens) ? guest.allergens.map(String) : [];
  const extraNorm = normalizeAllergens(extraExcludeAllergens).canonical;
  if (guest.isHost) {
    const hostAllergens = Array.isArray(host.allergens) ? host.allergens.map(String) : [];
    return {
      guestName: guest.guestName,
      diet: stricterDiet(host.diet, guest.diet),
      allergens: Array.from(new Set([...hostAllergens, ...guestAllergens, ...extraNorm])),
    };
  }
  return {
    guestName: guest.guestName,
    diet: guest.diet,
    allergens: Array.from(new Set([...guestAllergens, ...extraNorm])),
  };
}

function checkDishForGuest(
  dish: { name: string; vegType: string; jainFriendly: boolean; allergens: unknown },
  guest: { guestName: string; diet: DietType; allergens: string[] }
): { code: typeof ERROR_CODES.DIET_BLOCKED | typeof ERROR_CODES.ALLERGEN_BLOCKED; message: string } | null {
  const dietRes = checkDietAllowed(dish.vegType, dish.jainFriendly, guest.diet);
  if (!dietRes.allowed) {
    return {
      code: ERROR_CODES.DIET_BLOCKED,
      message: `${dish.name} is blocked for ${guest.guestName} (${guest.diet}): ${dietRes.reason}`,
    };
  }
  const allergenRes = checkAllergensAllowed(dish.allergens, guest.allergens);
  if (!allergenRes.allowed) {
    return {
      code: ERROR_CODES.ALLERGEN_BLOCKED,
      message: `${dish.name} is blocked for ${guest.guestName}: ${allergenRes.reason}`,
    };
  }
  return null;
}

function summarizeRestaurantNames(names: string[]): string | null {
  if (names.length === 0) return null;
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} + ${names[1]}`;
  return `${names.length} restaurants (${names[0]}, ${names[1]} +${names.length - 2})`;
}

async function syncGroupRestaurantPointer(groupOrderId: string) {
  const rows = await db
    .select({ restaurantId: dishes.restaurantId })
    .from(groupOrderItems)
    .innerJoin(dishes, eq(groupOrderItems.dishId, dishes.id))
    .where(eq(groupOrderItems.groupOrderId, groupOrderId));
  const distinct = Array.from(new Set(rows.map((r) => r.restaurantId)));
  await db
    .update(groupOrders)
    .set({
      restaurantId: distinct.length === 1 ? distinct[0] : null,
      updatedAt: new Date(),
    })
    .where(eq(groupOrders.id, groupOrderId));
}

export async function ensureHostGuest(host: UserRecord, groupOrderId: string) {
  await requireOwnedOpenGroup(host, groupOrderId);
  const existing = await db
    .select()
    .from(groupOrderGuests)
    .where(and(eq(groupOrderGuests.groupOrderId, groupOrderId), eq(groupOrderGuests.isHost, true)))
    .limit(1);

  const hostAllergens = Array.isArray(host.allergens) ? host.allergens.map(String) : [];
  if (existing.length > 0) {
    const g = existing[0];
    const tightenedDiet = stricterDiet(host.diet, g.diet);
    const mergedAllergens = Array.from(
      new Set([...(Array.isArray(g.allergens) ? g.allergens.map(String) : []), ...hostAllergens])
    );
    if (
      tightenedDiet !== g.diet ||
      mergedAllergens.length !== (Array.isArray(g.allergens) ? g.allergens.length : 0)
    ) {
      const [updated] = await db
        .update(groupOrderGuests)
        .set({ diet: tightenedDiet, allergens: mergedAllergens })
        .where(eq(groupOrderGuests.id, g.id))
        .returning();
      return updated;
    }
    return g;
  }

  const hostName = sanitizeUntrustedLabel(host.displayName || 'You', 'You', 50);
  const [created] = await db
    .insert(groupOrderGuests)
    .values({
      groupOrderId,
      guestName: hostName,
      isHost: true,
      diet: host.diet,
      allergens: hostAllergens,
    })
    .returning();
  return created;
}

export async function createGroupOrder(
  host: UserRecord,
  input: { name?: string; city?: string; includeHost?: boolean }
) {
  const id = `GRP-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const name = sanitizeUntrustedLabel(input.name ?? '', 'Group Order', 60);
  const city = sanitizeUntrustedLabel(input.city ?? host.city, host.city, 40);

  await db.insert(groupOrders).values({
    id,
    hostUserId: host.id,
    name,
    city,
    restaurantId: null,
    status: 'OPEN',
    orderIds: [],
  });

  if (input.includeHost) {
    await ensureHostGuest(host, id);
  }

  return getGroupOrder(host, id);
}

export async function getGroupOrder(host: UserRecord, groupOrderId: string) {
  const rows = await db
    .select()
    .from(groupOrders)
    .where(and(eq(groupOrders.id, groupOrderId), eq(groupOrders.hostUserId, host.id)))
    .limit(1);

  if (rows.length === 0) {
    throw new CommerceError(ERROR_CODES.NOT_FOUND, `Group order "${groupOrderId}" was not found.`, 404);
  }
  const group = rows[0];
  const settings = await getGlobalCommerceSettings();

  const guests = await db
    .select()
    .from(groupOrderGuests)
    .where(eq(groupOrderGuests.groupOrderId, group.id));

  const joinedItems = await db
    .select({
      item: groupOrderItems,
      dish: dishes,
      restaurant: restaurants,
    })
    .from(groupOrderItems)
    .innerJoin(dishes, eq(groupOrderItems.dishId, dishes.id))
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(eq(groupOrderItems.groupOrderId, group.id));

  const guestMap = new Map(guests.map((g) => [g.id, g]));
  let hasConflicts = false;

  const itemViews = joinedItems.map(({ item, dish, restaurant }) => {
    const guest = guestMap.get(item.guestId);
    const conflict = guest ? checkDishForGuest(dish, effectiveGuestProfile(host, guest)) : null;
    if (conflict) hasConflicts = true;
    return {
      id: item.id,
      guestId: item.guestId,
      guestName: guest?.guestName ?? 'Guest',
      restaurantId: restaurant.id,
      restaurantName: restaurant.name,
      dishId: dish.id,
      name: dish.name,
      vegType: dish.vegType,
      jainFriendly: dish.jainFriendly,
      listedAllergens: Array.isArray(dish.allergens) ? dish.allergens : [],
      unitPriceInr: dish.price,
      quantity: item.quantity,
      lineTotalInr: dish.price * item.quantity,
      prepMinutes: dish.prepMinutes,
      conflictReason: conflict?.message ?? null,
    };
  });

  const guestViews = guests.map((g) => {
    const profile = effectiveGuestProfile(host, g);
    const gItems = itemViews.filter((iv) => iv.guestId === g.id);
    const subtotalInr = gItems.reduce((s, iv) => s + iv.lineTotalInr, 0);
    const itemCount = gItems.reduce((s, iv) => s + iv.quantity, 0);
    return {
      id: g.id,
      guestName: g.guestName,
      isHost: Boolean(g.isHost),
      diet: profile.diet,
      allergens: profile.allergens,
      subtotalInr,
      itemCount,
      items: gItems,
    };
  });

  // Group items by restaurant so multi-restaurant bills & ETAs match real child orders 1:1
  const byRestMap = new Map<
    string,
    {
      restaurant: (typeof joinedItems)[number]['restaurant'];
      items: typeof itemViews;
    }
  >();
  for (let i = 0; i < joinedItems.length; i++) {
    const rest = joinedItems[i].restaurant;
    const iv = itemViews[i];
    const bucket = byRestMap.get(rest.id);
    if (bucket) {
      bucket.items.push(iv);
    } else {
      byRestMap.set(rest.id, { restaurant: rest, items: [iv] });
    }
  }

  let subtotalPaise = 0;
  let gstPaise = 0;
  let deliveryFeePaise = 0;
  let maxEtaMinutes = 0;

  const restaurantGroups = Array.from(byRestMap.values()).map(({ restaurant, items }) => {
    const rTotals = calculateOrderTotals(
      items.map((iv) => ({ priceInr: iv.unitPriceInr, quantity: iv.quantity })),
      settings.gstRate,
      {
        deliveryFeeInr: settings.deliveryFeeInr,
        highValueThresholdInr: settings.highValueThresholdInr,
      }
    );
    const travelMinutes = computeTravelMinutes(
      host.lat,
      host.lng,
      restaurant.lat,
      restaurant.lng,
      settings.minutesPerKm
    );
    const etaMinutes = computeCartEta(
      items.map((iv) => iv.prepMinutes),
      travelMinutes
    );

    subtotalPaise += rTotals.subtotalPaise;
    gstPaise += rTotals.gstPaise;
    deliveryFeePaise += rTotals.deliveryFeePaise;
    if (etaMinutes > maxEtaMinutes) maxEtaMinutes = etaMinutes;

    return {
      restaurantId: restaurant.id,
      restaurantName: restaurant.name,
      subtotalInr: rTotals.subtotalInr,
      gstInr: rTotals.gstInr,
      deliveryFeeInr: rTotals.deliveryFeeInr,
      grandTotalInr: rTotals.grandTotalInr,
      etaMinutes,
      items,
      formatted: {
        subtotal: formatInr(rTotals.subtotalPaise),
        gst: formatInr(rTotals.gstPaise),
        deliveryFee: formatInr(rTotals.deliveryFeePaise),
        grandTotal: formatInr(rTotals.grandTotalPaise),
      },
    };
  });

  const grandTotalPaise = subtotalPaise + gstPaise + deliveryFeePaise;
  const thresholdPaise = Math.round(settings.highValueThresholdInr * 100);
  const rawOrderIds = Array.isArray(group.orderIds) ? group.orderIds.filter(Boolean) : [];
  const orderIds = rawOrderIds.length > 0 ? rawOrderIds : group.orderId ? [group.orderId] : [];
  const restNames = restaurantGroups.map((rg) => rg.restaurantName);

  return {
    id: group.id,
    name: group.name,
    city: group.city,
    restaurantId: restaurantGroups.length === 1 ? restaurantGroups[0].restaurantId : null,
    restaurantName: summarizeRestaurantNames(restNames),
    restaurantCount: restaurantGroups.length,
    restaurantGroups,
    status: group.status,
    orderId: group.orderId ?? orderIds[0] ?? null,
    orderIds,
    guests: guestViews,
    items: itemViews,
    subtotalPaise,
    gstRate: settings.gstRate,
    gstPaise,
    deliveryFeePaise,
    grandTotalPaise,
    subtotalInr: Number((subtotalPaise / 100).toFixed(2)),
    gstInr: Number((gstPaise / 100).toFixed(2)),
    deliveryFeeInr: Number((deliveryFeePaise / 100).toFixed(2)),
    grandTotalInr: Number((grandTotalPaise / 100).toFixed(2)),
    highValueThresholdInr: settings.highValueThresholdInr,
    requiresHighValueConfirm: grandTotalPaise > thresholdPaise,
    etaMinutes: maxEtaMinutes,
    hasConflicts,
    formatted: {
      subtotal: formatInr(subtotalPaise),
      gst: formatInr(gstPaise),
      deliveryFee: formatInr(deliveryFeePaise),
      grandTotal: formatInr(grandTotalPaise),
    },
    createdAt: group.createdAt.toISOString(),
    updatedAt: group.updatedAt.toISOString(),
  };
}

export async function listGroupOrders(host: UserRecord) {
  const rows = await db
    .select()
    .from(groupOrders)
    .where(eq(groupOrders.hostUserId, host.id))
    .orderBy(desc(groupOrders.updatedAt))
    .limit(20);
  return Promise.all(rows.map((r) => getGroupOrder(host, r.id)));
}

async function requireOwnedOpenGroup(host: UserRecord, groupOrderId: string) {
  const rows = await db
    .select()
    .from(groupOrders)
    .where(and(eq(groupOrders.id, groupOrderId), eq(groupOrders.hostUserId, host.id)))
    .limit(1);
  if (rows.length === 0) {
    throw new CommerceError(ERROR_CODES.NOT_FOUND, `Group order "${groupOrderId}" was not found.`, 404);
  }
  if (rows[0].status !== 'OPEN') {
    throw new CommerceError(
      ERROR_CODES.INVALID_INPUT,
      `Group order "${groupOrderId}" is already ${rows[0].status.toLowerCase()} and cannot be modified.`,
      400
    );
  }
  return rows[0];
}

export async function addGroupGuest(
  host: UserRecord,
  groupOrderId: string,
  input: { guestName: string; diet: unknown; allergens?: unknown }
) {
  await requireOwnedOpenGroup(host, groupOrderId);
  const guestName = sanitizeUntrustedLabel(input.guestName, '', 50);
  if (!guestName) {
    throw new CommerceError(ERROR_CODES.INVALID_INPUT, 'Guest name is required.', 400);
  }
  const diet = validateGuestDiet(input.diet);
  const allergens = validateGuestAllergens(input.allergens ?? []);

  await db.insert(groupOrderGuests).values({
    groupOrderId,
    guestName,
    isHost: false,
    diet,
    allergens,
  });
  await db
    .update(groupOrders)
    .set({ updatedAt: new Date() })
    .where(eq(groupOrders.id, groupOrderId));

  return getGroupOrder(host, groupOrderId);
}

export async function updateGroupGuest(
  host: UserRecord,
  groupOrderId: string,
  guestId: number,
  input: { guestName?: string; diet?: unknown; allergens?: unknown }
) {
  await requireOwnedOpenGroup(host, groupOrderId);
  const existing = await db
    .select()
    .from(groupOrderGuests)
    .where(and(eq(groupOrderGuests.id, guestId), eq(groupOrderGuests.groupOrderId, groupOrderId)))
    .limit(1);
  if (existing.length === 0) {
    throw new CommerceError(ERROR_CODES.NOT_FOUND, 'Guest not found in this group order.', 404);
  }

  const nextName =
    input.guestName !== undefined
      ? sanitizeUntrustedLabel(input.guestName, existing[0].guestName, 50)
      : existing[0].guestName;
  let nextDiet = input.diet !== undefined ? validateGuestDiet(input.diet) : existing[0].diet;
  let nextAllergens =
    input.allergens !== undefined
      ? validateGuestAllergens(input.allergens)
      : Array.isArray(existing[0].allergens)
        ? existing[0].allergens.map(String)
        : [];

  // Never allow loosening the host user's saved profile
  if (existing[0].isHost) {
    nextDiet = stricterDiet(host.diet, nextDiet);
    const hostAllergens = Array.isArray(host.allergens) ? host.allergens.map(String) : [];
    nextAllergens = Array.from(new Set([...hostAllergens, ...nextAllergens]));
  }

  await db
    .update(groupOrderGuests)
    .set({ guestName: nextName, diet: nextDiet, allergens: nextAllergens })
    .where(and(eq(groupOrderGuests.id, guestId), eq(groupOrderGuests.groupOrderId, groupOrderId)));
  await db
    .update(groupOrders)
    .set({ updatedAt: new Date() })
    .where(eq(groupOrders.id, groupOrderId));

  return getGroupOrder(host, groupOrderId);
}

export async function removeGroupGuest(host: UserRecord, groupOrderId: string, guestId: number) {
  await requireOwnedOpenGroup(host, groupOrderId);
  await db
    .delete(groupOrderItems)
    .where(
      and(eq(groupOrderItems.groupOrderId, groupOrderId), eq(groupOrderItems.guestId, guestId))
    );
  await db
    .delete(groupOrderGuests)
    .where(and(eq(groupOrderGuests.id, guestId), eq(groupOrderGuests.groupOrderId, groupOrderId)));

  await syncGroupRestaurantPointer(groupOrderId);
  return getGroupOrder(host, groupOrderId);
}

export async function upsertGroupOrderItem(
  host: UserRecord,
  groupOrderId: string,
  input: {
    guestId: number;
    dishId: string;
    quantity: number;
    mode?: 'add' | 'set';
    extraExcludeAllergens?: string[];
    clockOverride?: Date | string;
  }
) {
  const group = await requireOwnedOpenGroup(host, groupOrderId);
  const mode = input.mode ?? 'add';
  const qty = Math.floor(Number(input.quantity));
  if (!Number.isFinite(qty) || qty < 0 || qty > 25) {
    throw new CommerceError(ERROR_CODES.INVALID_INPUT, 'Quantity must be between 0 and 25.', 400);
  }

  const guestRows = await db
    .select()
    .from(groupOrderGuests)
    .where(
      and(eq(groupOrderGuests.id, input.guestId), eq(groupOrderGuests.groupOrderId, group.id))
    )
    .limit(1);
  if (guestRows.length === 0) {
    throw new CommerceError(ERROR_CODES.NOT_FOUND, 'Guest not found in this group order.', 404);
  }
  const guest = guestRows[0];

  const existingRows = await db
    .select()
    .from(groupOrderItems)
    .where(
      and(
        eq(groupOrderItems.groupOrderId, group.id),
        eq(groupOrderItems.guestId, guest.id),
        eq(groupOrderItems.dishId, input.dishId)
      )
    )
    .limit(1);

  if (mode === 'set' && qty === 0) {
    if (existingRows.length > 0) {
      await db.delete(groupOrderItems).where(eq(groupOrderItems.id, existingRows[0].id));
    }
    await syncGroupRestaurantPointer(group.id);
    return getGroupOrder(host, group.id);
  }

  if (qty <= 0) {
    throw new CommerceError(ERROR_CODES.INVALID_INPUT, 'Quantity must be at least 1 when adding.', 400);
  }

  const dishRows = await db
    .select({ dish: dishes, restaurant: restaurants })
    .from(dishes)
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(eq(dishes.id, input.dishId))
    .limit(1);
  if (dishRows.length === 0) {
    throw new CommerceError(ERROR_CODES.NOT_FOUND, `Dish "${input.dishId}" was not found.`, 404);
  }
  const { dish, restaurant } = dishRows[0];

  // Multi-restaurant group orders ARE allowed across different restaurants in the same city;
  // cross-city mixing is always blocked.
  if (restaurant.city.toLowerCase() !== group.city.toLowerCase()) {
    throw new CommerceError(
      ERROR_CODES.RESTAURANT_CONFLICT,
      `${restaurant.name} is in ${restaurant.city}, which does not match this group order's city (${group.city}).`,
      400
    );
  }

  const openCheck = checkRestaurantOpen(restaurant, { nowOverride: input.clockOverride });
  if (!openCheck.open) {
    throw new CommerceError(
      ERROR_CODES.RESTAURANT_CLOSED,
      openCheck.reason ?? 'Restaurant is closed.',
      400
    );
  }

  // Strict per-guest safety check (host guest always locked to at least host's saved profile; NO override)
  const conflict = checkDishForGuest(
    dish,
    effectiveGuestProfile(host, guest, input.extraExcludeAllergens)
  );
  if (conflict) {
    throw new CommerceError(conflict.code, conflict.message, 400, {
      guestId: guest.id,
      dishId: dish.id,
    });
  }

  const targetQty = existingRows.length > 0 && mode === 'add' ? existingRows[0].quantity + qty : qty;
  if (targetQty > 25) {
    throw new CommerceError(ERROR_CODES.INVALID_INPUT, 'Maximum 25 of a single dish per guest.', 400);
  }

  if (existingRows.length > 0) {
    await db
      .update(groupOrderItems)
      .set({ quantity: targetQty, updatedAt: new Date() })
      .where(eq(groupOrderItems.id, existingRows[0].id));
  } else {
    await db.insert(groupOrderItems).values({
      groupOrderId: group.id,
      guestId: guest.id,
      dishId: dish.id,
      quantity: targetQty,
    });
  }

  await syncGroupRestaurantPointer(group.id);
  return getGroupOrder(host, group.id);
}

/**
 * Convenience helper for Genie chat tool calls: resolves a guest by name or uses/creates
 * the host's own locked guest profile (`forSelf: true` or omitted `guestName`).
 */
export async function upsertGroupOrderItemForGuest(
  host: UserRecord,
  groupOrderId: string,
  input: {
    dishId: string;
    quantity: number;
    mode?: 'add' | 'set';
    guestName?: string;
    forSelf?: boolean;
    extraExcludeAllergens?: string[];
    clockOverride?: Date | string;
  }
) {
  await requireOwnedOpenGroup(host, groupOrderId);
  const cleanedName = input.guestName?.trim();
  const useSelf = Boolean(input.forSelf || !cleanedName);

  let guestId: number;
  if (useSelf) {
    const hostGuest = await ensureHostGuest(host, groupOrderId);
    guestId = hostGuest.id;
  } else {
    const guests = await db
      .select()
      .from(groupOrderGuests)
      .where(eq(groupOrderGuests.groupOrderId, groupOrderId));
    const lower = cleanedName!.toLowerCase();
    const match = guests.find((g) => g.guestName.toLowerCase() === lower);
    if (!match) {
      throw new CommerceError(
        ERROR_CODES.NOT_FOUND,
        `Guest "${sanitizeUntrustedLabel(cleanedName!, 'guest', 40)}" is not in group order ${groupOrderId}. Add them first using manage_group_order.`,
        404
      );
    }
    guestId = match.id;
  }

  return upsertGroupOrderItem(host, groupOrderId, {
    guestId,
    dishId: input.dishId,
    quantity: input.quantity,
    mode: input.mode,
    extraExcludeAllergens: input.extraExcludeAllergens,
    clockOverride: input.clockOverride,
  });
}

export async function placeGroupOrder(
  host: UserRecord,
  groupOrderId: string,
  options: { highValueConfirmed?: boolean; clockOverride?: Date | string } = {}
) {
  const placed = await db.transaction(async (tx) => {
    const groupRows = await tx
      .select()
      .from(groupOrders)
      .where(and(eq(groupOrders.id, groupOrderId), eq(groupOrders.hostUserId, host.id)))
      .limit(1);
    if (groupRows.length === 0) {
      throw new CommerceError(ERROR_CODES.NOT_FOUND, `Group order "${groupOrderId}" was not found.`, 404);
    }
    const group = groupRows[0];
    if (group.status !== 'OPEN') {
      throw new CommerceError(
        ERROR_CODES.INVALID_INPUT,
        `Group order "${groupOrderId}" is already ${group.status.toLowerCase()}.`,
        400
      );
    }

    const guests = await tx
      .select()
      .from(groupOrderGuests)
      .where(eq(groupOrderGuests.groupOrderId, group.id));
    const guestMap = new Map(guests.map((g) => [g.id, g]));

    const joined = await tx
      .select({ item: groupOrderItems, dish: dishes, restaurant: restaurants })
      .from(groupOrderItems)
      .innerJoin(dishes, eq(groupOrderItems.dishId, dishes.id))
      .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
      .where(eq(groupOrderItems.groupOrderId, group.id));

    if (joined.length === 0) {
      throw new CommerceError(ERROR_CODES.INVALID_INPUT, 'Add at least one dish before placing.', 400);
    }

    // Group rows by restaurant (same city enforced across all restaurants)
    const buckets = new Map<
      string,
      {
        restaurant: (typeof joined)[number]['restaurant'];
        rows: typeof joined;
      }
    >();

    for (const j of joined) {
      if (j.restaurant.city.toLowerCase() !== group.city.toLowerCase()) {
        throw new CommerceError(
          ERROR_CODES.RESTAURANT_CONFLICT,
          `${j.restaurant.name} is in ${j.restaurant.city}, which does not match this group order's city (${group.city}).`,
          400
        );
      }

      const guest = guestMap.get(j.item.guestId);
      if (!guest) {
        throw new CommerceError(ERROR_CODES.INVALID_INPUT, 'A dish references a removed guest.', 400);
      }
      // Re-check strictly inside transaction (host guest always locked to host's saved profile)
      const conflict = checkDishForGuest(j.dish, effectiveGuestProfile(host, guest));
      if (conflict) {
        throw new CommerceError(conflict.code, conflict.message, 400);
      }

      const existingBucket = buckets.get(j.restaurant.id);
      if (existingBucket) {
        existingBucket.rows.push(j);
      } else {
        buckets.set(j.restaurant.id, { restaurant: j.restaurant, rows: [j] });
      }
    }

    for (const { restaurant } of buckets.values()) {
      const openCheck = checkRestaurantOpen(restaurant, { nowOverride: options.clockOverride });
      if (!openCheck.open) {
        throw new CommerceError(
          ERROR_CODES.RESTAURANT_CLOSED,
          openCheck.reason ?? `${restaurant.name} is closed.`,
          400
        );
      }
    }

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

    // Pre-compute per-restaurant totals and check > ₹2,000 gate on the COMBINED grand total
    let combinedSubtotalPaise = 0;
    let combinedGstPaise = 0;
    let combinedDeliveryFeePaise = 0;
    let maxEtaMinutes = 0;

    const prepared = Array.from(buckets.values()).map(({ restaurant, rows }) => {
      const rTotals = calculateOrderTotals(
        rows.map((j) => ({ priceInr: j.dish.price, quantity: j.item.quantity })),
        liveGstRate,
        {
          deliveryFeeInr: liveDeliveryFeeInr,
          highValueThresholdInr: liveHighValueThresholdInr,
        }
      );
      const travelMinutes = computeTravelMinutes(
        host.lat,
        host.lng,
        restaurant.lat,
        restaurant.lng,
        liveMinutesPerKm
      );
      const etaMinutes = computeCartEta(
        rows.map((j) => j.dish.prepMinutes),
        travelMinutes
      );
      combinedSubtotalPaise += rTotals.subtotalPaise;
      combinedGstPaise += rTotals.gstPaise;
      combinedDeliveryFeePaise += rTotals.deliveryFeePaise;
      if (etaMinutes > maxEtaMinutes) maxEtaMinutes = etaMinutes;
      return { restaurant, rows, rTotals, etaMinutes };
    });

    const combinedGrandTotalPaise =
      combinedSubtotalPaise + combinedGstPaise + combinedDeliveryFeePaise;
    const thresholdPaise = Math.round(liveHighValueThresholdInr * 100);

    if (combinedGrandTotalPaise > thresholdPaise && !options.highValueConfirmed) {
      throw new CommerceError(
        ERROR_CODES.HIGH_VALUE_CONFIRM_REQUIRED,
        `This group order's combined grand total (${formatInr(combinedGrandTotalPaise)}) exceeds ${formatInr(thresholdPaise)}. Please confirm a second time before placing.`,
        409,
        {
          grandTotalInr: Number((combinedGrandTotalPaise / 100).toFixed(2)),
          thresholdInr: liveHighValueThresholdInr,
        }
      );
    }

    const now = new Date();
    const createdOrders: Array<{
      orderId: string;
      restaurantId: string;
      restaurantName: string;
      grandTotalPaise: number;
      gstRate: number;
      etaMinutes: number;
      formatted: { subtotal: string; gst: string; grandTotal: string };
    }> = [];

    // Create one real `orders` + `order_items` row per restaurant so Live Tracking, History, and Cancellation work identically
    for (const { restaurant, rows, rTotals, etaMinutes } of prepared) {
      const orderId = `ord_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
      const [createdOrder] = await tx
        .insert(orders)
        .values({
          id: orderId,
          userId: host.id,
          restaurantId: restaurant.id,
          restaurantNameSnapshot: restaurant.name,
          subtotalPaise: rTotals.subtotalPaise,
          gstRate: rTotals.gstRate.toFixed(2),
          gstPaise: rTotals.gstPaise,
          totalPaise: rTotals.grandTotalPaise,
          etaMinutes,
          addressSnapshot: host.address,
          placedAt: now,
        })
        .returning();

      const dishAgg = new Map<
        string,
        { dish: (typeof rows)[number]['dish']; quantity: number }
      >();
      for (const j of rows) {
        const prev = dishAgg.get(j.dish.id);
        if (prev) {
          prev.quantity += j.item.quantity;
        } else {
          dishAgg.set(j.dish.id, { dish: j.dish, quantity: j.item.quantity });
        }
      }

      await tx.insert(orderItems).values(
        Array.from(dishAgg.values()).map(({ dish, quantity }) => ({
          orderId,
          dishId: dish.id,
          dishNameSnapshot: dish.name,
          baseNameSnapshot: dish.baseName,
          unitPricePaise: dish.price * 100,
          quantity,
          allergensSnapshot: Array.isArray(dish.allergens) ? dish.allergens : [],
          vegTypeSnapshot: dish.vegType,
          jainFriendlySnapshot: dish.jainFriendly,
          acknowledgedWarnings: [],
        }))
      );

      createdOrders.push({
        orderId: createdOrder.id,
        restaurantId: restaurant.id,
        restaurantName: restaurant.name,
        grandTotalPaise: createdOrder.totalPaise,
        gstRate: Number(createdOrder.gstRate),
        etaMinutes: createdOrder.etaMinutes,
        formatted: {
          subtotal: formatInr(createdOrder.subtotalPaise),
          gst: formatInr(createdOrder.gstPaise),
          grandTotal: formatInr(createdOrder.totalPaise),
        },
      });
    }

    const orderIds = createdOrders.map((o) => o.orderId);
    await tx
      .update(groupOrders)
      .set({
        status: 'PLACED',
        orderId: orderIds[0] ?? null,
        orderIds,
        updatedAt: new Date(),
      })
      .where(and(eq(groupOrders.id, group.id), eq(groupOrders.hostUserId, host.id)));

    return {
      orderId: orderIds[0],
      orderIds,
      orders: createdOrders,
      groupOrderId: group.id,
      restaurantCount: createdOrders.length,
      restaurantName: summarizeRestaurantNames(createdOrders.map((o) => o.restaurantName)),
      grandTotalPaise: combinedGrandTotalPaise,
      gstRate: liveGstRate,
      etaMinutes: maxEtaMinutes,
      formatted: {
        subtotal: formatInr(combinedSubtotalPaise),
        gst: formatInr(combinedGstPaise),
        grandTotal: formatInr(combinedGrandTotalPaise),
      },
    };
  });

  for (const oid of placed.orderIds) {
    emitOrderEvent({ userId: host.id, orderId: oid, event: 'placed' });
  }
  return placed;
}

export async function cancelGroupOrder(host: UserRecord, groupOrderId: string) {
  await requireOwnedOpenGroup(host, groupOrderId);
  await db
    .update(groupOrders)
    .set({ status: 'CANCELLED', updatedAt: new Date() })
    .where(and(eq(groupOrders.id, groupOrderId), eq(groupOrders.hostUserId, host.id)));
  return getGroupOrder(host, groupOrderId);
}

const GROUP_DESSERT_REGEX =
  /\b(brownie|gulab|jamun|rasmalai|custard|halwa|kheer|cake|ice\s*cream|kulfi|ladoo|laddu|jalebi|payasam|mysore\s*pak|tiramisu|mousse|pastry|sweet|dessert|falooda|barfi|rasgulla|shrikhand|phirni)\b/i;

/**
 * Search open restaurants & dishes in the group order's city WITHOUT applying the host's
 * personal budget limit (`defaultBudget` / `maxPriceInr`).
 *
 * Security invariants:
 * - For the host (`forSelf: true` or guest `isHost`), always strictly enforce the host's saved diet & allergens.
 * - For a named NON-host guest, enforce that guest's own diet & allergens.
 * - Never returns restaurant `description` (prompt-injection surface).
 * - Reports `blockedSummary` counts/reasons so Genie explains truthfully why matching dishes were filtered out.
 */
export async function searchDishesForGroupGuest(
  host: UserRecord,
  groupOrderId: string,
  input: {
    query?: string;
    cuisine?: string;
    spice?: 'mild' | 'medium' | 'spicy';
    guestName?: string;
    forSelf?: boolean;
    guestDiet?: DietType;
    guestAllergens?: string[];
    limit?: number;
    clockOverride?: Date | string;
  }
) {
  const group = await requireOwnedOpenGroup(host, groupOrderId);
  const settings = await getGlobalCommerceSettings();

  const cleanedGuestName = input.guestName?.trim() ?? '';
  const isHostLookup = Boolean(input.forSelf || !cleanedGuestName);

  let targetProfile: { guestName: string; diet: DietType; allergens: string[] };
  if (isHostLookup) {
    targetProfile = {
      guestName: host.displayName || 'You',
      diet: host.diet,
      allergens: Array.isArray(host.allergens) ? host.allergens.map(String) : [],
    };
  } else {
    const guests = await db
      .select()
      .from(groupOrderGuests)
      .where(eq(groupOrderGuests.groupOrderId, group.id));
    const match = guests.find((g) => g.guestName.toLowerCase() === cleanedGuestName.toLowerCase());
    if (match) {
      targetProfile = effectiveGuestProfile(host, match);
    } else {
      // Guest hasn't been added yet — allow preview search ONLY with explicit non-host diet/allergens
      // (never mutates DB or loosens host's own saved profile).
      const previewDiet = input.guestDiet ? validateGuestDiet(input.guestDiet) : 'nonveg';
      const previewAllergens = input.guestAllergens ? validateGuestAllergens(input.guestAllergens) : [];
      targetProfile = {
        guestName: sanitizeUntrustedLabel(cleanedGuestName, 'Guest', 40),
        diet: previewDiet,
        allergens: previewAllergens,
      };
    }
  }

  const allRests = await db.select().from(restaurants);
  const openRests = allRests.filter(
    (r) =>
      r.city.toLowerCase() === group.city.toLowerCase() &&
      checkRestaurantOpen(r, { nowOverride: input.clockOverride }).open
  );
  const restMap = new Map(openRests.map((r) => [r.id, r]));

  const allDishRows = await db.select().from(dishes);
  const cityDishes = allDishRows.filter((d) => restMap.has(d.restaurantId));

  const queryText = (input.query ?? '').trim();
  const queryTerms = tokenizeSearchQuery(queryText);
  const isDessertQuery = /\b(dessert|desserts|sweet|sweets|mithai|meetha)\b/i.test(queryText);
  const preferredCuisine = (input.cuisine ?? '').trim().toLowerCase();

  const matchesQuery = (dName: string, dBase: string, restName: string, restCuisine: string) => {
    if (isDessertQuery && GROUP_DESSERT_REGEX.test(dName)) return true;
    if (queryTerms.length === 0) return true;
    const hay = `${dName} ${dBase} ${restName} ${restCuisine}`.toLowerCase();
    return queryTerms.every((t) => hay.includes(t));
  };

  let blockedByDiet = 0;
  let blockedByAllergenCount = 0;
  const blockedAllergenNames = new Set<string>();
  let blockedTotal = 0;

  const allowed: Array<{
    id: string;
    restaurantId: string;
    restaurantName: string;
    cuisine: string;
    name: string;
    baseName: string;
    vegType: string;
    jainFriendly: boolean;
    spiceLevel: number;
    spiceLabel: string;
    listedAllergens: string[];
    priceInr: number;
    priceWithGstInr: number;
    prepMinutes: number;
    etaMinutes: number;
    rating: number;
  }> = [];

  for (const d of cityDishes) {
    const rest = restMap.get(d.restaurantId);
    if (!rest) continue;
    if (
      preferredCuisine &&
      !rest.cuisine.toLowerCase().includes(preferredCuisine) &&
      !d.name.toLowerCase().includes(preferredCuisine)
    ) {
      continue;
    }
    if (input.spice && !spiceMatchesPreference(d.spiceLevel, input.spice)) continue;

    const textMatches = matchesQuery(d.name, d.baseName, rest.name, rest.cuisine);
    const dietCheck = checkDietAllowed(d.vegType, d.jainFriendly, targetProfile.diet);
    const algCheck = checkAllergensAllowed(d.allergens, targetProfile.allergens);

    if (!dietCheck.allowed || !algCheck.allowed) {
      if (queryTerms.length > 0 && textMatches) {
        blockedTotal += 1;
        if (!dietCheck.allowed) blockedByDiet += 1;
        if (!algCheck.allowed) {
          blockedByAllergenCount += 1;
          for (const a of Array.isArray(d.allergens) ? d.allergens : []) {
            const lower = String(a).toLowerCase();
            if (targetProfile.allergens.includes(lower)) blockedAllergenNames.add(lower);
          }
        }
      }
      continue;
    }

    const travelMin = computeTravelMinutes(host.lat, host.lng, rest.lat, rest.lng, settings.minutesPerKm);
    const priced = calculateOrderTotals([{ priceInr: d.price, quantity: 1 }], settings.gstRate);

    allowed.push({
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
      etaMinutes: d.prepMinutes + travelMin,
      rating: d.rating,
    });
  }

  const bm25Scores = computeNormalizedBm25(
    allowed.map((d) => ({
      id: d.id,
      text: `${d.name} ${d.baseName} ${d.restaurantName} ${d.cuisine} ${d.spiceLabel}${GROUP_DESSERT_REGEX.test(d.name) ? ' dessert sweet mithai' : ''}`,
    })),
    queryTerms
  );

  const scored = allowed.map((d) => {
    const bm25Norm = bm25Scores.get(d.id) ?? 0;
    const ratingNorm = Math.max(0, Math.min(1, (d.rating - 1) / 4));
    const finalScore = queryTerms.length > 0 ? 0.75 * bm25Norm + 0.25 * ratingNorm : ratingNorm;
    return { dish: d, bm25Norm, finalScore };
  });

  scored.sort((a, b) => {
    if (queryTerms.length > 0 && (a.bm25Norm > 0) !== (b.bm25Norm > 0)) {
      return a.bm25Norm > 0 ? -1 : 1;
    }
    if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
    return a.dish.priceWithGstInr - b.dish.priceWithGstInr;
  });

  const limit = Math.min(Math.max(input.limit ?? 12, 1), 30);
  const hasMatch = scored.some((s) => s.bm25Norm > 0);
  const top =
    queryTerms.length > 0
      ? hasMatch
        ? scored.filter((s) => s.bm25Norm > 0).slice(0, limit)
        : []
      : scored.slice(0, limit);

  const blockedReasons: string[] = [];
  if (blockedByDiet > 0) {
    blockedReasons.push(`${blockedByDiet} hidden by ${targetProfile.guestName}'s diet (${targetProfile.diet})`);
  }
  if (blockedByAllergenCount > 0) {
    blockedReasons.push(
      `${blockedByAllergenCount} hidden by allergen filter (${Array.from(blockedAllergenNames).join(', ')})`
    );
  }

  return {
    groupOrderId: group.id,
    city: group.city,
    forGuest: targetProfile.guestName,
    effectiveDiet: targetProfile.diet,
    excludedAllergens: targetProfile.allergens,
    budgetLimitApplied: false,
    gstRate: settings.gstRate,
    totalMatchingDishes: hasMatch ? scored.filter((s) => s.bm25Norm > 0).length : 0,
    blockedSummary:
      blockedTotal > 0
        ? {
            count: blockedTotal,
            reasons: blockedReasons,
            note: `${blockedTotal} matching dish(es) exist in open ${group.city} restaurants but were hidden: ${blockedReasons.join('; ')}.`,
          }
        : null,
    dishes: top.map((s) => s.dish),
    safetyNote:
      'Listed allergens reflect dataset metadata only; kitchen cross-contact is not covered. No personal budget cap is applied to group-order searches.',
  };
}

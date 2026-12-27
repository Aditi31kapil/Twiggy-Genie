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
  computeTravelMinutes,
  formatInr,
  normalizeAllergens,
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

export async function createGroupOrder(
  host: UserRecord,
  input: { name?: string; city?: string }
) {
  const id = `GRP-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const name = sanitizeUntrustedLabel(input.name ?? '', 'Team Lunch', 60);
  const city = sanitizeUntrustedLabel(input.city ?? host.city, host.city, 40);

  await db.insert(groupOrders).values({
    id,
    hostUserId: host.id,
    name,
    city,
    restaurantId: null,
    status: 'OPEN',
  });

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
    })
    .from(groupOrderItems)
    .innerJoin(dishes, eq(groupOrderItems.dishId, dishes.id))
    .where(eq(groupOrderItems.groupOrderId, group.id));

  let restName: string | null = null;
  let travelMinutes = 0;
  if (group.restaurantId) {
    const restRows = await db
      .select()
      .from(restaurants)
      .where(eq(restaurants.id, group.restaurantId))
      .limit(1);
    if (restRows.length > 0) {
      restName = restRows[0].name;
      travelMinutes = computeTravelMinutes(
        host.lat,
        host.lng,
        restRows[0].lat,
        restRows[0].lng,
        settings.minutesPerKm
      );
    }
  }

  const guestMap = new Map(guests.map((g) => [g.id, g]));
  let hasConflicts = false;

  const itemViews = joinedItems.map(({ item, dish }) => {
    const guest = guestMap.get(item.guestId);
    const conflict = guest
      ? checkDishForGuest(dish, {
          guestName: guest.guestName,
          diet: guest.diet,
          allergens: Array.isArray(guest.allergens) ? guest.allergens : [],
        })
      : null;
    if (conflict) hasConflicts = true;
    return {
      id: item.id,
      guestId: item.guestId,
      guestName: guest?.guestName ?? 'Guest',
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
    const gItems = itemViews.filter((iv) => iv.guestId === g.id);
    const subtotalInr = gItems.reduce((s, iv) => s + iv.lineTotalInr, 0);
    const itemCount = gItems.reduce((s, iv) => s + iv.quantity, 0);
    return {
      id: g.id,
      guestName: g.guestName,
      diet: g.diet,
      allergens: Array.isArray(g.allergens) ? g.allergens : [],
      subtotalInr,
      itemCount,
      items: gItems,
    };
  });

  const totals = calculateOrderTotals(
    itemViews.map((iv) => ({ priceInr: iv.unitPriceInr, quantity: iv.quantity })),
    settings.gstRate,
    {
      deliveryFeeInr: itemViews.length > 0 ? settings.deliveryFeeInr : 0,
      highValueThresholdInr: settings.highValueThresholdInr,
    }
  );
  const etaMinutes =
    itemViews.length > 0
      ? computeCartEta(
          itemViews.map((iv) => iv.prepMinutes),
          travelMinutes
        )
      : 0;

  return {
    id: group.id,
    name: group.name,
    city: group.city,
    restaurantId: group.restaurantId,
    restaurantName: restName,
    status: group.status,
    orderId: group.orderId,
    guests: guestViews,
    items: itemViews,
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
    requiresHighValueConfirm: totals.requiresHighValueConfirm,
    etaMinutes,
    hasConflicts,
    formatted: {
      subtotal: formatInr(totals.subtotalPaise),
      gst: formatInr(totals.gstPaise),
      deliveryFee: formatInr(totals.deliveryFeePaise),
      grandTotal: formatInr(totals.grandTotalPaise),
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
  const nextDiet = input.diet !== undefined ? validateGuestDiet(input.diet) : existing[0].diet;
  const nextAllergens =
    input.allergens !== undefined
      ? validateGuestAllergens(input.allergens)
      : (Array.isArray(existing[0].allergens) ? existing[0].allergens : []);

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

  const remaining = await db
    .select()
    .from(groupOrderItems)
    .where(eq(groupOrderItems.groupOrderId, groupOrderId))
    .limit(1);
  await db
    .update(groupOrders)
    .set({
      ...(remaining.length === 0 ? { restaurantId: null } : {}),
      updatedAt: new Date(),
    })
    .where(eq(groupOrders.id, groupOrderId));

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
    const left = await db
      .select()
      .from(groupOrderItems)
      .where(eq(groupOrderItems.groupOrderId, group.id))
      .limit(1);
    await db
      .update(groupOrders)
      .set({
        ...(left.length === 0 ? { restaurantId: null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(groupOrders.id, group.id));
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

  if (restaurant.city.toLowerCase() !== group.city.toLowerCase()) {
    throw new CommerceError(
      ERROR_CODES.RESTAURANT_CONFLICT,
      `${restaurant.name} is in ${restaurant.city}, which does not match this group order's city (${group.city}).`,
      400
    );
  }
  if (group.restaurantId && group.restaurantId !== restaurant.id) {
    throw new CommerceError(
      ERROR_CODES.RESTAURANT_CONFLICT,
      'A group order can only contain items from a single restaurant.',
      409,
      { currentRestaurantId: group.restaurantId, attemptedRestaurantId: restaurant.id }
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

  // Strict per-guest safety check (NO override allowed in Group Orders)
  const conflict = checkDishForGuest(dish, {
    guestName: guest.guestName,
    diet: guest.diet,
    allergens: Array.isArray(guest.allergens) ? guest.allergens : [],
  });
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

  await db
    .update(groupOrders)
    .set({ restaurantId: restaurant.id, updatedAt: new Date() })
    .where(eq(groupOrders.id, group.id));

  return getGroupOrder(host, group.id);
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

    const rest = joined[0].restaurant;
    if (joined.some((j) => j.restaurant.id !== rest.id || j.restaurant.city.toLowerCase() !== group.city.toLowerCase())) {
      throw new CommerceError(
        ERROR_CODES.RESTAURANT_CONFLICT,
        'Group order must contain dishes from one restaurant in the selected city.',
        400
      );
    }

    const openCheck = checkRestaurantOpen(rest, { nowOverride: options.clockOverride });
    if (!openCheck.open) {
      throw new CommerceError(ERROR_CODES.RESTAURANT_CLOSED, openCheck.reason ?? 'Restaurant is closed.', 400);
    }

    // Re-check every guest's dish strictly against that guest's diet & allergies inside the transaction
    for (const j of joined) {
      const guest = guestMap.get(j.item.guestId);
      if (!guest) {
        throw new CommerceError(ERROR_CODES.INVALID_INPUT, 'A dish references a removed guest.', 400);
      }
      const conflict = checkDishForGuest(j.dish, {
        guestName: guest.guestName,
        diet: guest.diet,
        allergens: Array.isArray(guest.allergens) ? guest.allergens : [],
      });
      if (conflict) {
        throw new CommerceError(conflict.code, conflict.message, 400);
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

    const totals = calculateOrderTotals(
      joined.map((j) => ({ priceInr: j.dish.price, quantity: j.item.quantity })),
      liveGstRate,
      {
        deliveryFeeInr: liveDeliveryFeeInr,
        highValueThresholdInr: liveHighValueThresholdInr,
      }
    );

    if (totals.requiresHighValueConfirm && !options.highValueConfirmed) {
      throw new CommerceError(
        ERROR_CODES.HIGH_VALUE_CONFIRM_REQUIRED,
        `This group order's grand total (${formatInr(totals.grandTotalPaise)}) exceeds ${formatInr(Math.round(totals.highValueThresholdInr * 100))}. Please confirm a second time before placing.`,
        409,
        { grandTotalInr: totals.grandTotalInr, thresholdInr: totals.highValueThresholdInr }
      );
    }

    const travelMinutes = computeTravelMinutes(
      host.lat,
      host.lng,
      rest.lat,
      rest.lng,
      liveMinutesPerKm
    );
    const etaMinutes = computeCartEta(
      joined.map((j) => j.dish.prepMinutes),
      travelMinutes
    );

    const orderId = `ord_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const [createdOrder] = await tx
      .insert(orders)
      .values({
        id: orderId,
        userId: host.id,
        restaurantId: rest.id,
        restaurantNameSnapshot: rest.name,
        subtotalPaise: totals.subtotalPaise,
        gstRate: totals.gstRate.toFixed(2),
        gstPaise: totals.gstPaise,
        totalPaise: totals.grandTotalPaise,
        etaMinutes,
        addressSnapshot: host.address,
        placedAt: new Date(),
      })
      .returning();

    // Aggregate order items by dishId while keeping plain sanitized dish names only
    const dishAgg = new Map<
      string,
      {
        dish: (typeof joined)[number]['dish'];
        quantity: number;
      }
    >();
    for (const j of joined) {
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

    await tx
      .update(groupOrders)
      .set({ status: 'PLACED', orderId: createdOrder.id, updatedAt: new Date() })
      .where(and(eq(groupOrders.id, group.id), eq(groupOrders.hostUserId, host.id)));

    return {
      orderId: createdOrder.id,
      groupOrderId: group.id,
      restaurantName: rest.name,
      grandTotalPaise: createdOrder.totalPaise,
      gstRate: Number(createdOrder.gstRate),
      etaMinutes: createdOrder.etaMinutes,
      formatted: {
        subtotal: formatInr(createdOrder.subtotalPaise),
        gst: formatInr(createdOrder.gstPaise),
        grandTotal: formatInr(createdOrder.totalPaise),
      },
    };
  });

  emitOrderEvent({ userId: host.id, orderId: placed.orderId, event: 'placed' });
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

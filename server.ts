import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { GoogleGenAI } from '@google/genai';
import { createServer as createViteServer } from 'vite';
import { db } from './src/db/index.ts';
import {
  chatMessages,
  chatSessions,
  dishes,
  evalResults,
  evalRuns,
  restaurants,
  users,
  type DietType,
} from './src/db/schema.ts';
import { runSeed } from './src/db/seed.ts';
import {
  checkEvalTokenRateLimit,
  createEvalUserAndToken,
  createPersonalMcpToken,
  getCityCentroid,
  listNonEvalUsers,
  listUserMcpTokens,
  revokeMcpToken,
  setUserRoleByEmail,
} from './src/domain/auth-tokens.ts';
import {
  CommerceError,
  ERROR_CODES,
  MAX_GST_RATE,
  MIN_GST_RATE,
  checkAllergensAllowed,
  checkDietAllowed,
  checkRestaurantOpen,
  getCurrentIstMinutes,
  getMinutesPerKm,
  isOpenHoursEnforced,
  normalizeAllergens,
  spiceLabel,
} from './src/domain/commerce.ts';
import { orderEvents } from './src/domain/events.ts';
import {
  addGroupGuest,
  cancelGroupOrder,
  createGroupOrder,
  getGroupOrder,
  listGroupOrders,
  placeGroupOrder,
  removeGroupGuest,
  updateGroupGuest,
  upsertGroupOrderItem,
} from './src/domain/group-orders.ts';
import {
  ALLOWED_MODEL_IDS,
  addToCart,
  cancelOrder,
  clearCart,
  getActiveConfirmationForUser,
  getActiveModel,
  getCurrentGstRate,
  getGlobalCommerceSettings,
  getModelCatalog,
  isProviderKeyConfigured,
  listUserOrders,
  parseModelSpec,
  previewOrder,
  trackOrder,
  updateActiveModel,
  updateCommerceSettings,
  updateGstRate,
  viewCart,
} from './src/domain/service.ts';
import {
  confirmPendingOrderViaMcp,
  getChatHistory,
  getGeminiModelName,
  getOrCreateChatSession,
  runGenieTurn,
} from './src/agent/genie.ts';
import { handleMcpRequest } from './src/mcp/server.ts';
import { requireAdmin, requireAuth, type AuthRequest } from './src/middleware/auth.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '15mb' }));

// CORS for public /mcp access from MCP Inspector / Claude connectors / external graders
app.use('/mcp', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Accept, mcp-session-id, mcp-protocol-version'
  );
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

// Lazy idempotent auto-seed (runs at most once, never probes DB at boot)
let seedPromise: Promise<void> | null = null;
async function ensureSeededLazy(): Promise<void> {
  if (!seedPromise) {
    seedPromise = (async () => {
      try {
        const [{ count }] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(restaurants);
        if (count === 0) {
          await runSeed();
        }
      } catch (err) {
        console.error('Lazy seed check failed:', err);
        seedPromise = null;
      }
    })();
  }
  return seedPromise;
}

function sendError(res: Response, err: unknown) {
  if (err instanceof CommerceError) {
    res.status(err.status).json({
      error: {
        code: err.code,
        message: err.message,
        details: err.details ?? {},
      },
    });
    return;
  }
  console.error('API Error:', err);
  res.status(500).json({
    error: {
      code: ERROR_CODES.INVALID_INPUT,
      message: 'Something went wrong. Please try again.',
    },
  });
}

// Health endpoint (non-DB)
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'twiggy-genie',
    model: getGeminiModelName(),
  });
});

// Public metadata config (safe non-secret settings)
app.get('/api/settings/public', async (_req, res) => {
  try {
    await ensureSeededLazy();
    const settings = await getGlobalCommerceSettings();
    res.json({
      gstRate: settings.gstRate,
      highValueThresholdInr: settings.highValueThresholdInr,
      deliveryFeeInr: settings.deliveryFeeInr,
      minutesPerKm: settings.minutesPerKm,
      enforceOpenHours: isOpenHoursEnforced(),
      clockIst: getCurrentIstMinutes().formatted,
      cities: ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'],
    });
  } catch (err) {
    sendError(res, err);
  }
});

// -----------------------------------------------------------------------------
// REQUIRED EVAL CONTRACT: POST /api/eval/token
// Open to graders, rate-limited, expiring (2h), SHA-256 hashed, NEVER grants admin.
// -----------------------------------------------------------------------------
const evalTokenBodySchema = z.object({
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
  allergens: z.array(z.string()).optional().default([]),
  city: z.string().min(1).max(64),
  budget: z.number().positive().max(100000).optional().default(500),
});

app.post('/api/eval/token', async (req: Request, res: Response) => {
  const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
  if (!checkEvalTokenRateLimit(clientIp, 60, 60_000)) {
    res.status(429).json({
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many eval token requests. Please retry shortly.',
      },
    });
    return;
  }

  const parsed = evalTokenBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        code: ERROR_CODES.INVALID_INPUT,
        message: 'Invalid profile payload. Required: { diet, city, allergens?, budget? }',
        issues: parsed.error.issues,
      },
    });
    return;
  }

  try {
    await ensureSeededLazy();
    const { token, user, expiresAt } = await createEvalUserAndToken(parsed.data);
    res.status(201).json({
      token,
      expiresAt: expiresAt.toISOString(),
      profile: {
        city: user.city,
        address: user.address,
        diet: user.diet,
        allergens: user.allergens,
        budget: user.defaultBudget,
      },
    });
  } catch (err) {
    sendError(res, err);
  }
});

// -----------------------------------------------------------------------------
// REMOTE STREAMABLE HTTP MCP SERVER AT /mcp (Publicly reachable, Bearer auth)
// -----------------------------------------------------------------------------
app.all('/mcp', async (req: Request, res: Response) => {
  await ensureSeededLazy();
  await handleMcpRequest(req, res);
});

// -----------------------------------------------------------------------------
// PUBLIC EXPLORE CATALOG (read-only, omits restaurant `description`!)
// -----------------------------------------------------------------------------
function parseExploreDiet(raw: unknown): DietType | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (v === 'veg' || v === 'jain' || v === 'eggetarian' || v === 'nonveg') {
    return v;
  }
  return null;
}

app.get('/api/restaurants', async (req: Request, res: Response) => {
  try {
    await ensureSeededLazy();
    const city = typeof req.query.city === 'string' ? req.query.city.trim() : '';
    const cuisine = typeof req.query.cuisine === 'string' ? req.query.cuisine.trim().toLowerCase() : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const dietFilter = parseExploreDiet(req.query.diet);
    const rawExclude =
      typeof req.query.excludeAllergens === 'string' ? req.query.excludeAllergens : '';
    const excluded = rawExclude
      ? normalizeAllergens(rawExclude.split(',').map((a) => a.trim()).filter(Boolean)).canonical
      : [];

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
      .from(restaurants);

    // When searching with `q`, also match restaurants that serve a dish matching `q` (and active diet/allergen filters)
    const dishMatchesByRest = new Map<string, number>();
    if (q) {
      const allDishRows = await db
        .select({
          restaurantId: dishes.restaurantId,
          name: dishes.name,
          baseName: dishes.baseName,
          vegType: dishes.vegType,
          jainFriendly: dishes.jainFriendly,
          allergens: dishes.allergens,
        })
        .from(dishes);
      for (const d of allDishRows) {
        if (!d.name.toLowerCase().includes(q) && !d.baseName.toLowerCase().includes(q)) continue;
        if (dietFilter && !checkDietAllowed(d.vegType, d.jainFriendly, dietFilter).allowed) continue;
        if (excluded.length > 0 && !checkAllergensAllowed(d.allergens, excluded).allowed) continue;
        dishMatchesByRest.set(d.restaurantId, (dishMatchesByRest.get(d.restaurantId) ?? 0) + 1);
      }
    }

    const filtered = rows
      .filter((r) => {
        if (city && r.city.toLowerCase() !== city.toLowerCase()) return false;
        if (cuisine && !r.cuisine.toLowerCase().includes(cuisine)) return false;
        if (
          q &&
          !r.name.toLowerCase().includes(q) &&
          !r.cuisine.toLowerCase().includes(q) &&
          !dishMatchesByRest.has(r.id)
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.rating - a.rating)
      .map((r) => {
        const openCheck = checkRestaurantOpen(r);
        return {
          id: r.id,
          name: r.name,
          city: r.city,
          cuisine: r.cuisine,
          rating: r.rating,
          openHours: r.openHours,
          isOpenFlag: r.isOpen,
          isOpenNow: openCheck.open,
          closedReason: openCheck.open ? null : openCheck.reason,
          priceBand: r.priceBand,
          matchingDishCount: q ? (dishMatchesByRest.get(r.id) ?? 0) : 0,
        };
      });

    res.json({ restaurants: filtered, clockIst: getCurrentIstMinutes().formatted });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/restaurants/:id/dishes', async (req: Request, res: Response) => {
  try {
    await ensureSeededLazy();
    const restId = String(req.params.id);
    const gstRate = await getCurrentGstRate();

    const restRows = await db
      .select({
        id: restaurants.id,
        name: restaurants.name,
        city: restaurants.city,
        cuisine: restaurants.cuisine,
        rating: restaurants.rating,
        openHours: restaurants.openHours,
        isOpen: restaurants.isOpen,
        priceBand: restaurants.priceBand,
      })
      .from(restaurants)
      .where(eq(restaurants.id, restId))
      .limit(1);

    if (restRows.length === 0) {
      res.status(404).json({ error: { code: ERROR_CODES.NOT_FOUND, message: 'Restaurant not found' } });
      return;
    }

    const dietFilter = parseExploreDiet(req.query.diet);
    const rawExclude =
      typeof req.query.excludeAllergens === 'string' ? req.query.excludeAllergens : '';
    const excluded = rawExclude
      ? normalizeAllergens(rawExclude.split(',').map((a) => a.trim()).filter(Boolean)).canonical
      : [];

    const dishRows = await db.select().from(dishes).where(eq(dishes.restaurantId, restId));
    const filteredDishes = dishRows.filter((d) => {
      if (dietFilter && !checkDietAllowed(d.vegType, d.jainFriendly, dietFilter).allowed) {
        return false;
      }
      if (excluded.length > 0 && !checkAllergensAllowed(d.allergens, excluded).allowed) {
        return false;
      }
      return true;
    });
    const hiddenCount = dishRows.length - filteredDishes.length;
    const openCheck = checkRestaurantOpen(restRows[0]);
    res.json({
      restaurant: {
        ...restRows[0],
        isOpenNow: openCheck.open,
        closedReason: openCheck.open ? null : openCheck.reason,
      },
      gstRate,
      dietFilter: dietFilter ?? 'all',
      excludedAllergens: excluded,
      hiddenCount,
      dishes: filteredDishes
        .sort((a, b) => b.rating - a.rating)
        .map((d) => ({
          id: d.id,
          name: d.name,
          baseName: d.baseName,
          vegType: d.vegType,
          jainFriendly: d.jainFriendly,
          spiceLevel: d.spiceLevel,
          spiceLabel: spiceLabel(d.spiceLevel),
          listedAllergens: Array.isArray(d.allergens) ? d.allergens : [],
          priceInr: d.price,
          prepMinutes: d.prepMinutes,
          rating: d.rating,
        })),
    });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/explore/allergen-highlights', async (req: Request, res: Response) => {
  try {
    await ensureSeededLazy();
    const city = typeof req.query.city === 'string' ? req.query.city.trim() : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const dietFilter = parseExploreDiet(req.query.diet);
    const rawAllergens = typeof req.query.allergens === 'string' ? req.query.allergens : '';
    const excluded = normalizeAllergens(
      rawAllergens
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean)
    ).canonical;

    if (excluded.length === 0 && !dietFilter && !q) {
      res.json({
        dietFilter: 'all',
        excludedAllergens: [],
        safeCountByRestaurant: {},
        safeDishes: [],
        totalSafe: 0,
      });
      return;
    }

    const gstRate = await getCurrentGstRate();
    const baseQuery = db
      .select({
        dish: dishes,
        restaurant: {
          id: restaurants.id,
          name: restaurants.name,
          city: restaurants.city,
          cuisine: restaurants.cuisine,
          openHours: restaurants.openHours,
          isOpen: restaurants.isOpen,
        },
      })
      .from(dishes)
      .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id));

    const rows = city
      ? await baseQuery.where(sql`lower(${restaurants.city}) = lower(${city})`)
      : await baseQuery;

    const safeCountByRestaurant: Record<string, number> = {};
    const safeDishes: Array<{
      id: string;
      name: string;
      restaurantId: string;
      restaurantName: string;
      cuisine: string;
      isOpenNow: boolean;
      vegType: string;
      jainFriendly: boolean;
      spiceLevel: number;
      spiceLabel: string;
      prepMinutes: number;
      rating: number;
      priceInr: number;
      priceWithGstInr: number;
      listedAllergens: string[];
    }> = [];

    for (const row of rows) {
      if (dietFilter && !checkDietAllowed(row.dish.vegType, row.dish.jainFriendly, dietFilter).allowed) {
        continue;
      }
      // Strictly exclude any dish containing the selected allergens (and fail closed on invalid/missing data)
      if (excluded.length > 0 && !checkAllergensAllowed(row.dish.allergens, excluded).allowed) {
        continue;
      }

      if (q) {
        const hay = `${row.dish.name} ${row.dish.baseName} ${row.restaurant.name} ${row.restaurant.cuisine}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }

      const listed = Array.isArray(row.dish.allergens)
        ? row.dish.allergens.map((a) => String(a).toLowerCase())
        : [];

      safeCountByRestaurant[row.restaurant.id] =
        (safeCountByRestaurant[row.restaurant.id] ?? 0) + 1;

      const openCheck = checkRestaurantOpen(row.restaurant);
      safeDishes.push({
        id: row.dish.id,
        name: row.dish.name,
        restaurantId: row.restaurant.id,
        restaurantName: row.restaurant.name,
        cuisine: row.restaurant.cuisine,
        isOpenNow: openCheck.open,
        vegType: row.dish.vegType,
        jainFriendly: row.dish.jainFriendly,
        spiceLevel: row.dish.spiceLevel,
        spiceLabel: spiceLabel(row.dish.spiceLevel),
        prepMinutes: row.dish.prepMinutes,
        rating: row.dish.rating,
        priceInr: row.dish.price,
        priceWithGstInr: Math.round(row.dish.price * (100 + gstRate)) / 100,
        listedAllergens: listed,
      });
    }

    safeDishes.sort((a, b) => b.rating - a.rating);
    res.json({
      dietFilter: dietFilter ?? 'all',
      excludedAllergens: excluded,
      safeCountByRestaurant,
      safeDishes: safeDishes.slice(0, 60),
      totalSafe: safeDishes.length,
    });
  } catch (err) {
    sendError(res, err);
  }
});

// -----------------------------------------------------------------------------
// AUTHENTICATED USER PROFILE & PERSONAL MCP TOKENS
// -----------------------------------------------------------------------------
app.get('/api/me', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    await ensureSeededLazy();
    const u = req.appUser!;
    const gstRate = await getCurrentGstRate();
    res.json({
      user: {
        id: u.id,
        email: u.email,
        displayName: u.displayName,
        role: u.role,
        isAdmin: u.role === 'admin',
        city: u.city,
        address: u.address,
        lat: u.lat,
        lng: u.lng,
        diet: u.diet,
        allergens: u.allergens,
        defaultBudget: u.defaultBudget,
        budgetIncludesGst: u.budgetIncludesGst !== false,
      },
      gstRate,
    });
  } catch (err) {
    sendError(res, err);
  }
});

const profileUpdateSchema = z.object({
  displayName: z.string().min(1).max(80).optional(),
  city: z.string().min(1).max(64).optional(),
  address: z.string().min(3).max(200).optional(),
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']).optional(),
  allergens: z.array(z.string()).optional(),
  defaultBudget: z.number().int().min(50).max(50000).optional(),
  budgetIncludesGst: z.boolean().optional(),
});

app.patch('/api/profile', requireAuth, async (req: AuthRequest, res: Response) => {
  const parsed = profileUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: ERROR_CODES.INVALID_INPUT, message: 'Invalid profile fields.' } });
    return;
  }
  try {
    const u = req.appUser!;
    const data = parsed.data;
    let lat = u.lat;
    let lng = u.lng;
    let city = u.city;

    if (data.city && data.city.toLowerCase() !== u.city.toLowerCase()) {
      const centroid = await getCityCentroid(data.city);
      city = centroid.city;
      lat = centroid.lat;
      lng = centroid.lng;
    }

    const allergens = data.allergens ? normalizeAllergens(data.allergens).canonical : u.allergens;
    const unverifiableAllergens = data.allergens ? normalizeAllergens(data.allergens).unverifiable : [];

    const [updated] = await db
      .update(users)
      .set({
        displayName: data.displayName ?? u.displayName,
        city,
        address: data.address ?? (city !== u.city ? `${city} City Centre` : u.address),
        lat,
        lng,
        diet: (data.diet as DietType | undefined) ?? u.diet,
        allergens,
        defaultBudget: data.defaultBudget ?? u.defaultBudget,
        budgetIncludesGst: data.budgetIncludesGst ?? u.budgetIncludesGst,
        updatedAt: new Date(),
      })
      .where(eq(users.id, u.id))
      .returning();

    res.json({
      user: {
        id: updated.id,
        email: updated.email,
        displayName: updated.displayName,
        role: updated.role,
        isAdmin: updated.role === 'admin',
        city: updated.city,
        address: updated.address,
        lat: updated.lat,
        lng: updated.lng,
        diet: updated.diet,
        allergens: updated.allergens,
        defaultBudget: updated.defaultBudget,
        budgetIncludesGst: updated.budgetIncludesGst !== false,
      },
      unverifiableAllergens,
    });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/tokens', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const tokens = await listUserMcpTokens(req.appUser!.id);
    res.json({ tokens });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/tokens', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const label = typeof req.body?.label === 'string' ? req.body.label : 'Personal MCP token';
    const created = await createPersonalMcpToken(req.appUser!.id, label);
    res.status(201).json(created);
  } catch (err) {
    sendError(res, err);
  }
});

app.delete('/api/tokens/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const tokenId = Number(req.params.id);
    if (!Number.isInteger(tokenId)) {
      res.status(400).json({ error: { code: ERROR_CODES.INVALID_INPUT, message: 'Invalid token id' } });
      return;
    }
    const revoked = await revokeMcpToken(req.appUser!.id, tokenId);
    res.json({ ok: revoked });
  } catch (err) {
    sendError(res, err);
  }
});

// -----------------------------------------------------------------------------
// CART, PREVIEW & ORDER LIFECYCLE
// -----------------------------------------------------------------------------
app.get('/api/cart', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    await ensureSeededLazy();
    const cart = await viewCart(req.appUser!);
    res.json(cart);
  } catch (err) {
    sendError(res, err);
  }
});

const cartItemBodySchema = z.object({
  dishId: z.string().min(1),
  quantity: z.number().int().min(0).max(50),
  mode: z.enum(['add', 'set']).optional().default('add'),
  sessionId: z.string().optional(),
  acknowledgeWarnings: z.boolean().optional().default(false),
});

app.post('/api/cart/items', requireAuth, async (req: AuthRequest, res: Response) => {
  const parsed = cartItemBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: ERROR_CODES.INVALID_INPUT, message: 'Invalid cart item payload.' } });
    return;
  }
  try {
    await ensureSeededLazy();
    let sessionConstraints = undefined;
    if (parsed.data.sessionId) {
      const s = await db
        .select({ sc: chatSessions.sessionConstraints })
        .from(chatSessions)
        .where(and(eq(chatSessions.id, parsed.data.sessionId), eq(chatSessions.userId, req.appUser!.id)))
        .limit(1);
      if (s.length > 0) sessionConstraints = s[0].sc;
    }
    const cart = await addToCart(
      req.appUser!,
      {
        dishId: parsed.data.dishId,
        quantity: parsed.data.quantity,
        mode: parsed.data.mode,
        acknowledgeWarnings: parsed.data.acknowledgeWarnings,
      },
      sessionConstraints
    );
    res.json(cart);
  } catch (err) {
    sendError(res, err);
  }
});

app.delete('/api/cart', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const cart = await clearCart(req.appUser!);
    res.json(cart);
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/orders/preview', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    const session = sessionId ? await getOrCreateChatSession(req.appUser!, sessionId) : null;
    const preview = await previewOrder(
      req.appUser!,
      {},
      session?.sessionConstraints
    );
    if (session) {
      await db
        .update(chatSessions)
        .set({
          pendingConfirmationId: preview.confirmationId,
          awaitingHighValueConfirm: false,
          updatedAt: new Date(),
        })
        .where(eq(chatSessions.id, session.id));
    }
    const active = await getActiveConfirmationForUser(req.appUser!, preview.confirmationId);
    res.json(active ?? preview);
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/orders/confirm', requireAuth, async (req: AuthRequest, res: Response) => {
  const confirmationId = typeof req.body?.confirmationId === 'string' ? req.body.confirmationId : '';
  const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : 'default';
  const highValueAck = Boolean(req.body?.highValueAck);
  if (!confirmationId) {
    res.status(400).json({ error: { code: ERROR_CODES.CONFIRMATION_INVALID, message: 'confirmationId required.' } });
    return;
  }
  try {
    const result = await confirmPendingOrderViaMcp(
      req.appUser!,
      sessionId,
      confirmationId,
      highValueAck
    );
    res.json(result);
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/orders/stream', requireAuth, (req: AuthRequest, res: Response) => {
  const user = req.appUser!;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const sendOrders = async () => {
    try {
      const orders = await listUserOrders(user, 10);
      res.write(`event: orders\ndata: ${JSON.stringify({ orders })}\n\n`);
    } catch {
      // ignore transient stream write errors
    }
  };

  void sendOrders();
  const onOrderEvt = () => {
    void sendOrders();
  };
  orderEvents.on(`user:${user.id}`, onOrderEvt);
  // Push derived status updates every 5 seconds while tab is open (status derived from placed_at)
  const timer = setInterval(() => {
    void sendOrders();
  }, 5000);

  req.on('close', () => {
    clearInterval(timer);
    orderEvents.off(`user:${user.id}`, onOrderEvt);
  });
});

app.get('/api/orders', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const orders = await listUserOrders(req.appUser!, 25);
    res.json({ orders });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/orders/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const order = await trackOrder(req.appUser!, String(req.params.id));
    res.json(order);
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/orders/:id/cancel', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const order = await cancelOrder(req.appUser!, String(req.params.id));
    res.json(order);
  } catch (err) {
    sendError(res, err);
  }
});

// -----------------------------------------------------------------------------
// GROUP ORDERS (per-guest diet & allergen checks, untrusted guest names)
// -----------------------------------------------------------------------------
const createGroupSchema = z.object({
  name: z.string().max(80).optional(),
  city: z.string().max(40).optional(),
  includeHost: z.boolean().optional(),
});

const groupGuestSchema = z.object({
  guestName: z.string().min(1).max(60),
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
  allergens: z.array(z.string().max(40)).max(20).optional().default([]),
});

const updateGroupGuestSchema = z.object({
  guestName: z.string().min(1).max(60).optional(),
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']).optional(),
  allergens: z.array(z.string().max(40)).max(20).optional(),
});

const groupItemSchema = z.object({
  guestId: z.number().int().positive(),
  dishId: z.string().min(1).max(40),
  quantity: z.number().int().min(0).max(25),
  mode: z.enum(['add', 'set']).optional().default('add'),
});

app.get('/api/group-orders', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    await ensureSeededLazy();
    const groups = await listGroupOrders(req.appUser!);
    res.json({ groupOrders: groups });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/group-orders', requireAuth, async (req: AuthRequest, res: Response) => {
  const parsed = createGroupSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: { code: ERROR_CODES.INVALID_INPUT, message: 'Invalid group order request.' } });
    return;
  }
  try {
    await ensureSeededLazy();
    const group = await createGroupOrder(req.appUser!, parsed.data);
    res.status(201).json(group);
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/group-orders/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const group = await getGroupOrder(req.appUser!, String(req.params.id));
    res.json(group);
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/group-orders/:id/guests', requireAuth, async (req: AuthRequest, res: Response) => {
  const parsed = groupGuestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: { code: ERROR_CODES.INVALID_INPUT, message: 'Provide a guest name and valid diet.' } });
    return;
  }
  try {
    const group = await addGroupGuest(req.appUser!, String(req.params.id), parsed.data);
    res.status(201).json(group);
  } catch (err) {
    sendError(res, err);
  }
});

app.patch('/api/group-orders/:id/guests/:guestId', requireAuth, async (req: AuthRequest, res: Response) => {
  const guestId = Number(req.params.guestId);
  if (!Number.isInteger(guestId) || guestId <= 0) {
    res.status(400).json({ error: { code: ERROR_CODES.INVALID_INPUT, message: 'Invalid guestId.' } });
    return;
  }
  const parsed = updateGroupGuestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: { code: ERROR_CODES.INVALID_INPUT, message: 'Invalid guest update payload.' } });
    return;
  }
  try {
    const group = await updateGroupGuest(req.appUser!, String(req.params.id), guestId, parsed.data);
    res.json(group);
  } catch (err) {
    sendError(res, err);
  }
});

app.delete('/api/group-orders/:id/guests/:guestId', requireAuth, async (req: AuthRequest, res: Response) => {
  const guestId = Number(req.params.guestId);
  if (!Number.isInteger(guestId) || guestId <= 0) {
    res.status(400).json({ error: { code: ERROR_CODES.INVALID_INPUT, message: 'Invalid guestId.' } });
    return;
  }
  try {
    const group = await removeGroupGuest(req.appUser!, String(req.params.id), guestId);
    res.json(group);
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/group-orders/:id/items', requireAuth, async (req: AuthRequest, res: Response) => {
  const parsed = groupItemSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: { code: ERROR_CODES.INVALID_INPUT, message: 'Invalid group order item payload.' } });
    return;
  }
  try {
    const group = await upsertGroupOrderItem(req.appUser!, String(req.params.id), parsed.data);
    res.json(group);
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/group-orders/:id/place', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const highValueConfirmed = Boolean(req.body?.highValueAck);
    const placed = await placeGroupOrder(req.appUser!, String(req.params.id), {
      highValueConfirmed,
    });
    res.json(placed);
  } catch (err) {
    sendError(res, err);
  }
});

app.delete('/api/group-orders/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const group = await cancelGroupOrder(req.appUser!, String(req.params.id));
    res.json(group);
  } catch (err) {
    sendError(res, err);
  }
});

// -----------------------------------------------------------------------------
// GENIE STREAMING CHAT (SSE)
// -----------------------------------------------------------------------------
app.get('/api/chat/sessions', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const sessions = await db
      .select()
      .from(chatSessions)
      .where(eq(chatSessions.userId, req.appUser!.id))
      .orderBy(desc(chatSessions.updatedAt))
      .limit(20);
    res.json({ sessions });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/chat/sessions/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const history = await getChatHistory(req.appUser!, String(req.params.id));
    res.json(history);
  } catch (err) {
    sendError(res, err);
  }
});

// Clear non-safety session preferences (e.g., stale "under ₹300" chat cap) — NEVER loosens saved profile diet/allergens
app.post('/api/chat/sessions/:id/clear-preference', requireAuth, async (req: AuthRequest, res: Response) => {
  const field = typeof req.body?.field === 'string' ? req.body.field : 'all_prefs';
  try {
    const session = await getOrCreateChatSession(req.appUser!, String(req.params.id));
    const current = session.sessionConstraints;
    const next = {
      ...current,
      maxPriceInr: field === 'maxPriceInr' || field === 'all_prefs' ? null : current.maxPriceInr,
      maxEtaMin: field === 'maxEtaMin' || field === 'all_prefs' ? null : current.maxEtaMin,
      cuisine: field === 'cuisine' || field === 'all_prefs' ? null : current.cuisine,
      spice: field === 'spice' || field === 'all_prefs' ? null : current.spice,
      // Only clears chat-session extra allergens; saved profile diet & allergens stay strictly locked.
      extraExcludeAllergens:
        field === 'extraExcludeAllergens' || field === 'all_prefs' ? [] : current.extraExcludeAllergens,
      tightenDiet: field === 'tightenDiet' || field === 'all_prefs' ? null : current.tightenDiet,
    };
    await db
      .update(chatSessions)
      .set({ sessionConstraints: next, updatedAt: new Date() })
      .where(and(eq(chatSessions.id, session.id), eq(chatSessions.userId, req.appUser!.id)));
    res.json({ sessionConstraints: next });
  } catch (err) {
    sendError(res, err);
  }
});

// Server-side audio transcription for reliable mic-to-text ordering inside iframes/all browsers
app.post('/api/voice/transcribe', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const audioBase64 = typeof req.body?.audioBase64 === 'string' ? req.body.audioBase64.trim() : '';
    const rawMime = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim() : 'audio/webm';
    const mimeType = rawMime.split(';')[0] || 'audio/webm';

    if (!audioBase64) {
      res.status(400).json({ error: { code: ERROR_CODES.INVALID_INPUT, message: 'No audio data received.' } });
      return;
    }

    const apiKey = process.env['GEMINI_API_KEY'];
    if (!apiKey) {
      res.status(503).json({
        error: { code: ERROR_CODES.INVALID_INPUT, message: 'Voice transcription is not configured on the server.' },
      });
      return;
    }

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    const prompt =
      'Transcribe this short food-ordering voice message exactly into clean plain text (English, Hindi, or Hinglish in Latin script). Return only the spoken words with no quotes, labels, or explanation. If silent or unintelligible, return empty text.';

    let transcript = '';
    for (const model of ['gemini-3.5-transcribe', 'gemini-3.5-flash-lite']) {
      try {
        const interaction = await ai.interactions.create({
          model,
          input: [
            {
              type: 'audio',
              mime_type: mimeType,
              data: audioBase64,
            },
            {
              type: 'text',
              text: prompt,
            },
          ],
          store: false,
        });
        transcript = (interaction.output_text ?? '').trim();
        break;
      } catch (innerErr) {
        console.warn(`Voice transcribe attempt with ${model} failed:`, innerErr instanceof Error ? innerErr.message : innerErr);
        if (model === 'gemini-3.5-flash-lite') throw innerErr;
      }
    }

    res.json({ text: transcript });
  } catch (err) {
    console.error('Voice transcribe failed:', err);
    res.status(500).json({
      error: {
        code: ERROR_CODES.INVALID_INPUT,
        message: 'Could not transcribe voice recording. Please try speaking again or type your order.',
      },
    });
  }
});

app.post('/api/chat/stream', requireAuth, async (req: AuthRequest, res: Response) => {
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
  if (!message) {
    res.status(400).json({ error: { code: ERROR_CODES.INVALID_INPUT, message: 'Message cannot be empty.' } });
    return;
  }

  await ensureSeededLazy();

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const emit = (event: string, data: unknown) => {
    if (!res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  try {
    const result = await runGenieTurn(req.appUser!, sessionId, message, {
      onStatus: (status) => emit('status', { status }),
      onToolTrace: (entry) => emit('tool', entry),
      onToken: (delta) => emit('token', { delta }),
      onPreview: (preview) => emit('preview', { preview }),
      onGroupPreview: (groupOrder) => emit('group_preview', { groupOrder }),
      onGroupOrder: (groupOrders) => emit('group_order', { groupOrders }),
      onOrder: (order) => emit('order', { order }),
      onCart: (cart) => emit('cart', { cart }),
    });
    emit('done', {
      sessionId: result.sessionId,
      reply: result.reply,
      sessionConstraints: result.sessionConstraints,
      previewConfirmationId: result.previewConfirmationId,
      awaitingHighValueConfirm: result.awaitingHighValueConfirm,
      orderId: result.orderId,
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens,
      latencyMs: result.latencyMs,
      modelName: result.modelName,
    });
  } catch (err) {
    console.error('Chat stream failed:', err);
    emit('error', {
      message:
        err instanceof CommerceError
          ? err.message
          : 'Genie ran into an issue completing that request. Please try again.',
    });
  } finally {
    if (!res.writableEnded) res.end();
  }
});

// -----------------------------------------------------------------------------
// ADMIN-ONLY SETTINGS (GST, model selector, masked key status, admin team roles)
// -----------------------------------------------------------------------------
app.get('/api/admin/settings', requireAuth, requireAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const settings = await getGlobalCommerceSettings();
    const activeSpec = parseModelSpec(settings.activeModel);
    res.json({
      gstRate: settings.gstRate,
      minGstRate: MIN_GST_RATE,
      maxGstRate: MAX_GST_RATE,
      highValueThresholdInr: settings.highValueThresholdInr,
      deliveryFeeInr: settings.deliveryFeeInr,
      enforceOpenHours: isOpenHoursEnforced(),
      minutesPerKm: settings.minutesPerKm,
      modelName: activeSpec.id,
      activeProvider: activeSpec.provider,
      allowedModels: ALLOWED_MODEL_IDS,
      modelCatalog: getModelCatalog(),
      // Masked presence indicators ONLY — raw keys are NEVER sent to the browser
      providerKeys: {
        geminiConfigured: isProviderKeyConfigured('gemini'),
        anthropicConfigured: isProviderKeyConfigured('anthropic'),
        openRouterConfigured: isProviderKeyConfigured('openrouter'),
      },
    });
  } catch (err) {
    sendError(res, err);
  }
});

app.patch('/api/admin/settings/commerce', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const highValueThresholdInr =
    req.body?.highValueThresholdInr !== undefined ? Number(req.body.highValueThresholdInr) : undefined;
  const deliveryFeeInr =
    req.body?.deliveryFeeInr !== undefined ? Number(req.body.deliveryFeeInr) : undefined;
  const minutesPerKm =
    req.body?.minutesPerKm !== undefined ? Number(req.body.minutesPerKm) : undefined;
  try {
    const updated = await updateCommerceSettings(
      { highValueThresholdInr, deliveryFeeInr, minutesPerKm },
      req.appUser!.email
    );
    res.json(updated);
  } catch (err) {
    sendError(res, err);
  }
});

app.patch('/api/admin/settings/model', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const modelId = typeof req.body?.modelId === 'string' ? req.body.modelId.trim() : '';
  try {
    const saved = await updateActiveModel(modelId, req.appUser!.email);
    const spec = parseModelSpec(saved);
    const keyConfigured = isProviderKeyConfigured(spec.provider);
    res.json({
      modelName: spec.id,
      provider: spec.provider,
      keyConfigured,
      warning: keyConfigured
        ? null
        : `${spec.envVar} is not set on the server yet. Add it to your server .env file or AI Studio Secrets panel (outside this app) before using ${spec.label}.`,
    });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/admin/users', requireAuth, requireAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const list = await listNonEvalUsers();
    res.json({ users: list });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/admin/users/role', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const email = typeof req.body?.email === 'string' ? req.body.email : '';
  const role = req.body?.role === 'admin' ? 'admin' : req.body?.role === 'user' ? 'user' : null;
  if (!role) {
    res.status(400).json({ error: { code: ERROR_CODES.INVALID_INPUT, message: 'Role must be admin or user.' } });
    return;
  }
  try {
    const updated = await setUserRoleByEmail(email, role, req.appUser!.id);
    res.json({ user: updated });
  } catch (err) {
    sendError(res, err);
  }
});

app.patch('/api/admin/settings/gst', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  const rate = Number(req.body?.gstRate);
  if (!Number.isFinite(rate) || rate < MIN_GST_RATE || rate > MAX_GST_RATE) {
    res.status(400).json({
      error: {
        code: ERROR_CODES.INVALID_INPUT,
        message: `GST rate must be between ${MIN_GST_RATE}% and ${MAX_GST_RATE}%.`,
      },
    });
    return;
  }
  try {
    const result = await updateGstRate(rate, req.appUser!.email);
    res.json(result);
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/evals/runs', requireAuth, requireAdmin, async (_req: AuthRequest, res: Response) => {
  try {
    const runs = await db.select().from(evalRuns).orderBy(desc(evalRuns.startedAt)).limit(20);
    res.json({ runs });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/evals/runs/:id', requireAuth, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {
    const runId = Number(req.params.id);
    if (!Number.isInteger(runId)) {
      res.status(400).json({ error: { code: ERROR_CODES.INVALID_INPUT, message: 'Invalid run id.' } });
      return;
    }
    const [run] = await db.select().from(evalRuns).where(eq(evalRuns.id, runId)).limit(1);
    if (!run) {
      res.status(404).json({ error: { code: ERROR_CODES.NOT_FOUND, message: 'Eval run not found.' } });
      return;
    }
    const results = await db
      .select()
      .from(evalResults)
      .where(eq(evalResults.runId, runId))
      .orderBy(evalResults.intentId);
    res.json({ run, results });
  } catch (err) {
    sendError(res, err);
  }
});

// -----------------------------------------------------------------------------
// VITE MIDDLEWARE (Dev) / STATIC DIST (Production)
// -----------------------------------------------------------------------------
async function startServer() {
  const isProd = process.env['NODE_ENV'] === 'production';
  const port = Number(process.env['PORT'] ?? '3000');

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/mcp')) {
        next();
        return;
      }
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Twiggy Genie server listening on http://0.0.0.0:${port} (MCP at /mcp)`);
  });
}

void startServer();

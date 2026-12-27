import crypto from 'node:crypto';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { mcpTokens, restaurants, users, type DietType, type UserRole } from '../db/schema.ts';
import {
  CommerceError,
  ERROR_CODES,
  EVAL_TOKEN_TTL_MS,
  PERSONAL_TOKEN_TTL_MS,
  normalizeAllergens,
} from './commerce.ts';

export type UserRecord = typeof users.$inferSelect;

export const DEFAULT_CITY_COORDS: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};

export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function generateOpaqueToken(prefix: 'twg' | 'twgeval' = 'twg'): string {
  return `${prefix}_${crypto.randomBytes(24).toString('base64url')}`;
}

export function isAdminEmail(email: string | null | undefined): boolean {
  const adminEmail = (process.env['ADMIN_EMAIL'] ?? '').trim().toLowerCase();
  if (!adminEmail || !email) return false;
  return email.trim().toLowerCase() === adminEmail;
}

export async function getCityCentroid(city: string): Promise<{ city: string; lat: number; lng: number }> {
  const trimmed = city.trim();
  try {
    const rows = await db
      .select({ city: restaurants.city, lat: restaurants.lat, lng: restaurants.lng })
      .from(restaurants);
    const matching = rows.filter((r) => r.city.toLowerCase() === trimmed.toLowerCase());
    if (matching.length > 0) {
      const avgLat = matching.reduce((s, r) => s + r.lat, 0) / matching.length;
      const avgLng = matching.reduce((s, r) => s + r.lng, 0) / matching.length;
      return {
        city: matching[0].city,
        lat: Number(avgLat.toFixed(5)),
        lng: Number(avgLng.toFixed(5)),
      };
    }
  } catch (err) {
    console.error('Failed to query city centroid:', err);
  }
  const knownKey = Object.keys(DEFAULT_CITY_COORDS).find(
    (k) => k.toLowerCase() === trimmed.toLowerCase()
  );
  if (knownKey) {
    return { city: knownKey, ...DEFAULT_CITY_COORDS[knownKey] };
  }
  return { city: 'Bengaluru', ...DEFAULT_CITY_COORDS.Bengaluru };
}

export async function getOrCreateFirebaseUser(
  uid: string,
  email: string,
  displayName?: string
): Promise<UserRecord> {
  const normalizedEmail = email.trim().toLowerCase();
  const envAdmin = isAdminEmail(normalizedEmail);
  try {
    const centroid = await getCityCentroid('Bengaluru');
    const existing = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
    if (existing.length > 0) {
      const role: UserRole = envAdmin || existing[0].role === 'admin' ? 'admin' : 'user';
      const [updated] = await db
        .update(users)
        .set({
          email: normalizedEmail,
          displayName: displayName || existing[0].displayName,
          role,
          updatedAt: new Date(),
        })
        .where(eq(users.uid, uid))
        .returning();
      return updated;
    }

    // Check if an admin pre-granted access to this email before their first sign-in
    const byEmail = await db
      .select()
      .from(users)
      .where(and(eq(users.email, normalizedEmail), eq(users.isEvalUser, false)))
      .limit(1);
    if (byEmail.length > 0 && byEmail[0].uid.startsWith('pending_')) {
      const role: UserRole = envAdmin || byEmail[0].role === 'admin' ? 'admin' : 'user';
      const [claimed] = await db
        .update(users)
        .set({
          uid,
          displayName: displayName || byEmail[0].displayName,
          role,
          updatedAt: new Date(),
        })
        .where(eq(users.id, byEmail[0].id))
        .returning();
      return claimed;
    }

    const role: UserRole = envAdmin ? 'admin' : 'user';
    const [inserted] = await db
      .insert(users)
      .values({
        uid,
        email: normalizedEmail,
        displayName: displayName || normalizedEmail.split('@')[0] || 'Diner',
        role,
        city: centroid.city,
        address: `${centroid.city} City Centre`,
        lat: centroid.lat,
        lng: centroid.lng,
        diet: 'veg',
        allergens: [],
        defaultBudget: 500,
        isEvalUser: false,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: { email: normalizedEmail, updatedAt: new Date() },
      })
      .returning();
    return inserted;
  } catch (error) {
    console.error('Database user upsert failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function listNonEvalUsers() {
  return db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      role: users.role,
      city: users.city,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(eq(users.isEvalUser, false))
    .orderBy(desc(users.createdAt));
}

export async function setUserRoleByEmail(
  email: string,
  role: UserRole,
  actorUserId: number
) {
  const normalized = email.trim().toLowerCase();
  if (!normalized || !normalized.includes('@')) {
    throw new CommerceError(ERROR_CODES.INVALID_INPUT, 'Please enter a valid email address.', 400);
  }

  const existing = await db
    .select()
    .from(users)
    .where(and(eq(users.email, normalized), eq(users.isEvalUser, false)))
    .limit(1);

  if (existing.length > 0) {
    if (existing[0].id === actorUserId && role !== 'admin') {
      throw new CommerceError(
        ERROR_CODES.INVALID_INPUT,
        'You cannot remove your own admin access.',
        400
      );
    }
    const [updated] = await db
      .update(users)
      .set({ role, updatedAt: new Date() })
      .where(eq(users.id, existing[0].id))
      .returning({
        id: users.id,
        email: users.email,
        displayName: users.displayName,
        role: users.role,
        city: users.city,
        createdAt: users.createdAt,
      });
    return updated;
  }

  const centroid = await getCityCentroid('Bengaluru');
  const [created] = await db
    .insert(users)
    .values({
      uid: `pending_${crypto.randomUUID()}`,
      email: normalized,
      displayName: normalized.split('@')[0] || 'Admin',
      role,
      city: centroid.city,
      address: `${centroid.city} City Centre`,
      lat: centroid.lat,
      lng: centroid.lng,
      diet: 'veg',
      allergens: [],
      defaultBudget: 500,
      isEvalUser: false,
    })
    .returning({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      role: users.role,
      city: users.city,
      createdAt: users.createdAt,
    });
  return created;
}

export async function createPersonalMcpToken(
  userId: number,
  label = 'Personal MCP token',
  ttlMs = PERSONAL_TOKEN_TTL_MS
): Promise<{ token: string; prefix: string; label: string; expiresAt: Date; id: number }> {
  const rawToken = generateOpaqueToken('twg');
  const tokenHash = hashToken(rawToken);
  const tokenPrefix = rawToken.slice(0, 12);
  const expiresAt = new Date(Date.now() + ttlMs);

  const [row] = await db
    .insert(mcpTokens)
    .values({
      tokenHash,
      userId,
      label: label.trim().slice(0, 60) || 'Personal MCP token',
      tokenPrefix,
      isEval: false,
      expiresAt,
    })
    .returning();

  return {
    id: row.id,
    token: rawToken,
    prefix: tokenPrefix,
    label: row.label,
    expiresAt: row.expiresAt,
  };
}

export async function listUserMcpTokens(userId: number) {
  return db
    .select({
      id: mcpTokens.id,
      label: mcpTokens.label,
      tokenPrefix: mcpTokens.tokenPrefix,
      isEval: mcpTokens.isEval,
      expiresAt: mcpTokens.expiresAt,
      revokedAt: mcpTokens.revokedAt,
      lastUsedAt: mcpTokens.lastUsedAt,
      createdAt: mcpTokens.createdAt,
    })
    .from(mcpTokens)
    .where(and(eq(mcpTokens.userId, userId), eq(mcpTokens.isEval, false)))
    .orderBy(desc(mcpTokens.createdAt));
}

export async function revokeMcpToken(userId: number, tokenId: number): Promise<boolean> {
  const [updated] = await db
    .update(mcpTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(mcpTokens.id, tokenId), eq(mcpTokens.userId, userId)))
    .returning({ id: mcpTokens.id });
  return Boolean(updated);
}

/**
 * Creates a fresh isolated eval user with default city-centroid address and expiring SHA-256 token.
 * NEVER grants admin role.
 */
export async function createEvalUserAndToken(profile: {
  diet: DietType;
  allergens?: string[];
  city: string;
  budget?: number;
}): Promise<{ token: string; user: UserRecord; expiresAt: Date }> {
  const centroid = await getCityCentroid(profile.city);
  const normalized = normalizeAllergens(profile.allergens ?? []);
  const uid = `eval_${crypto.randomUUID()}`;
  const budget =
    typeof profile.budget === 'number' && Number.isFinite(profile.budget) && profile.budget > 0
      ? Math.round(profile.budget)
      : 500;

  const [createdUser] = await db
    .insert(users)
    .values({
      uid,
      email: `${uid}@eval.local`,
      displayName: `Eval Diner (${centroid.city})`,
      role: 'user', // NEVER grant admin
      city: centroid.city,
      address: `${centroid.city} City Centre (Eval Default)`,
      lat: centroid.lat,
      lng: centroid.lng,
      diet: profile.diet,
      allergens: normalized.canonical,
      defaultBudget: budget,
      isEvalUser: true,
    })
    .returning();

  const rawToken = generateOpaqueToken('twgeval');
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + EVAL_TOKEN_TTL_MS);

  await db.insert(mcpTokens).values({
    tokenHash,
    userId: createdUser.id,
    label: `Eval token (${centroid.city})`,
    tokenPrefix: rawToken.slice(0, 14),
    isEval: true,
    expiresAt,
  });

  return { token: rawToken, user: createdUser, expiresAt };
}

export async function resolveMcpBearerToken(rawToken: string): Promise<UserRecord> {
  const trimmed = rawToken.trim();
  if (!trimmed) {
    throw new CommerceError(ERROR_CODES.UNAUTHORIZED, 'Missing MCP bearer token.', 401);
  }
  const tokenHash = hashToken(trimmed);
  const now = new Date();

  const rows = await db
    .select({
      tokenId: mcpTokens.id,
      user: users,
    })
    .from(mcpTokens)
    .innerJoin(users, eq(mcpTokens.userId, users.id))
    .where(
      and(
        eq(mcpTokens.tokenHash, tokenHash),
        isNull(mcpTokens.revokedAt),
        gt(mcpTokens.expiresAt, now)
      )
    )
    .limit(1);

  if (rows.length === 0) {
    throw new CommerceError(
      ERROR_CODES.UNAUTHORIZED,
      'Invalid, revoked, or expired MCP bearer token.',
      401
    );
  }

  // Update lastUsedAt asynchronously (non-blocking)
  void db
    .update(mcpTokens)
    .set({ lastUsedAt: now })
    .where(eq(mcpTokens.id, rows[0].tokenId))
    .catch(() => {});

  return rows[0].user;
}

// Lightweight in-memory sliding-window rate limiter for POST /api/eval/token
const evalTokenBuckets = new Map<string, number[]>();

export function checkEvalTokenRateLimit(ipKey: string, maxRequests = 60, windowMs = 60_000): boolean {
  const now = Date.now();
  const cutoff = now - windowMs;
  const bucket = (evalTokenBuckets.get(ipKey) ?? []).filter((ts) => ts > cutoff);
  if (bucket.length >= maxRequests) {
    evalTokenBuckets.set(ipKey, bucket);
    return false;
  }
  bucket.push(now);
  evalTokenBuckets.set(ipKey, bucket);
  return true;
}

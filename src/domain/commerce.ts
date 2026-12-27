import type { DietType, SessionConstraints, SpicePref, VegType } from '../db/schema.ts';

export const CANONICAL_ALLERGENS = [
  'dairy',
  'gluten',
  'soy',
  'peanut',
  'tree_nut',
  'egg',
  'shellfish',
] as const;

export type CanonicalAllergen = (typeof CANONICAL_ALLERGENS)[number];

export const HIGH_VALUE_THRESHOLD_PAISE = 200_000; // ₹2,000.00 grand total (hardcoded)
export const CONFIRMATION_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_GST_RATE = 5;
export const MIN_GST_RATE = 0;
export const MAX_GST_RATE = 18;
export const EVAL_TOKEN_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
export const PERSONAL_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export const ERROR_CODES = {
  ALLERGEN_BLOCKED: 'ALLERGEN_BLOCKED',
  DIET_BLOCKED: 'DIET_BLOCKED',
  RESTAURANT_CLOSED: 'RESTAURANT_CLOSED',
  RESTAURANT_CONFLICT: 'RESTAURANT_CONFLICT',
  CONFIRMATION_INVALID: 'CONFIRMATION_INVALID',
  HIGH_VALUE_CONFIRM_REQUIRED: 'HIGH_VALUE_CONFIRM_REQUIRED',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
  CANNOT_CANCEL: 'CANNOT_CANCEL',
  NOT_FOUND: 'NOT_FOUND',
  INVALID_INPUT: 'INVALID_INPUT',
  UNAUTHORIZED: 'UNAUTHORIZED',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export class CommerceError extends Error {
  code: ErrorCode;
  status: number;
  details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, status = 400, details?: Record<string, unknown>) {
    super(message);
    this.name = 'CommerceError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const ALLERGEN_SYNONYMS: Record<string, CanonicalAllergen> = {
  dairy: 'dairy',
  milk: 'dairy',
  lactose: 'dairy',
  cheese: 'dairy',
  paneer: 'dairy',
  butter: 'dairy',
  ghee: 'dairy',
  cream: 'dairy',
  curd: 'dairy',
  yogurt: 'dairy',
  yoghurt: 'dairy',
  dahi: 'dairy',
  whey: 'dairy',
  casein: 'dairy',
  gluten: 'gluten',
  wheat: 'gluten',
  barley: 'gluten',
  rye: 'gluten',
  maida: 'gluten',
  atta: 'gluten',
  semolina: 'gluten',
  rava: 'gluten',
  sooji: 'gluten',
  soy: 'soy',
  soya: 'soy',
  soybean: 'soy',
  soybeans: 'soy',
  'soy sauce': 'soy',
  tofu: 'soy',
  edamame: 'soy',
  peanut: 'peanut',
  peanuts: 'peanut',
  groundnut: 'peanut',
  groundnuts: 'peanut',
  mungfali: 'peanut',
  moongphali: 'peanut',
  'monkey nut': 'peanut',
  tree_nut: 'tree_nut',
  'tree nut': 'tree_nut',
  'tree nuts': 'tree_nut',
  treenut: 'tree_nut',
  treenuts: 'tree_nut',
  nut: 'tree_nut',
  nuts: 'tree_nut',
  almond: 'tree_nut',
  almonds: 'tree_nut',
  badam: 'tree_nut',
  cashew: 'tree_nut',
  cashews: 'tree_nut',
  kaju: 'tree_nut',
  walnut: 'tree_nut',
  walnuts: 'tree_nut',
  pistachio: 'tree_nut',
  pistachios: 'tree_nut',
  pista: 'tree_nut',
  hazelnut: 'tree_nut',
  pecan: 'tree_nut',
  macadamia: 'tree_nut',
  egg: 'egg',
  eggs: 'egg',
  anda: 'egg',
  ande: 'egg',
  eggy: 'egg',
  mayonnaise: 'egg',
  shellfish: 'shellfish',
  prawn: 'shellfish',
  prawns: 'shellfish',
  shrimp: 'shellfish',
  crab: 'shellfish',
  lobster: 'shellfish',
  mussel: 'shellfish',
  mussels: 'shellfish',
  clam: 'shellfish',
  clams: 'shellfish',
  oyster: 'shellfish',
  oysters: 'shellfish',
  jhinga: 'shellfish',
  crustacean: 'shellfish',
  crustaceans: 'shellfish',
};

export interface NormalizedAllergensResult {
  canonical: CanonicalAllergen[];
  unverifiable: string[];
}

export function normalizeAllergens(input: unknown): NormalizedAllergensResult {
  if (!Array.isArray(input)) {
    return { canonical: [], unverifiable: [] };
  }
  const canonicalSet = new Set<CanonicalAllergen>();
  const unverifiableSet = new Set<string>();

  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
    if (!cleaned) continue;
    const mapped = ALLERGEN_SYNONYMS[cleaned] ?? ALLERGEN_SYNONYMS[cleaned.replace(/\s+/g, '_')];
    if (mapped) {
      canonicalSet.add(mapped);
    } else if (cleaned === 'tree nut' || cleaned === 'tree_nut') {
      canonicalSet.add('tree_nut');
    } else {
      unverifiableSet.add(cleaned);
    }
  }

  return {
    canonical: Array.from(canonicalSet),
    unverifiable: Array.from(unverifiableSet),
  };
}

/**
 * Validates dish allergen metadata strictly per Revision 2:
 * - An empty array `[]` means no allergens listed and IS ALLOWED (875 dishes).
 * - Block ONLY missing, null, non-array, or invalid (non-string / unknown token) values.
 */
export function validateDishAllergens(raw: unknown): {
  valid: boolean;
  allergens: CanonicalAllergen[];
  reason?: string;
} {
  if (!Array.isArray(raw)) {
    return { valid: false, allergens: [], reason: 'Dish allergen data is missing or invalid.' };
  }
  if (raw.length === 0) {
    return { valid: true, allergens: [] };
  }
  const result: CanonicalAllergen[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { valid: false, allergens: [], reason: 'Dish allergen entry is invalid.' };
    }
    const key = item.trim().toLowerCase();
    const mapped = ALLERGEN_SYNONYMS[key];
    if (!mapped) {
      return {
        valid: false,
        allergens: [],
        reason: `Dish lists an unrecognized allergen token ("${item}").`,
      };
    }
    if (!result.includes(mapped)) result.push(mapped);
  }
  return { valid: true, allergens: result };
}

export function deriveBaseName(dishName: string): string {
  return dishName.replace(/\s*\((?:Regular|Large|Combo|Special)\)\s*$/i, '').trim();
}

export function checkDietAllowed(
  vegType: unknown,
  jainFriendly: unknown,
  requiredDiet: DietType
): { allowed: boolean; reason?: string } {
  if (vegType !== 'veg' && vegType !== 'egg' && vegType !== 'nonveg') {
    return { allowed: false, reason: 'Dish diet metadata is missing or invalid.' };
  }
  if (typeof jainFriendly !== 'boolean') {
    return { allowed: false, reason: 'Dish Jain-friendly metadata is missing or invalid.' };
  }

  switch (requiredDiet) {
    case 'veg':
      return vegType === 'veg'
        ? { allowed: true }
        : { allowed: false, reason: `Dish is ${vegType}, which is not allowed for a veg diet.` };
    case 'eggetarian':
      return vegType === 'veg' || vegType === 'egg'
        ? { allowed: true }
        : { allowed: false, reason: 'Dish is nonveg, which is not allowed for an eggetarian diet.' };
    case 'jain':
      return vegType === 'veg' && jainFriendly
        ? { allowed: true }
        : { allowed: false, reason: 'Dish is not marked Jain-friendly and vegetarian.' };
    case 'nonveg':
      return { allowed: true };
    default:
      return { allowed: false, reason: 'Unknown dietary profile.' };
  }
}

export function checkAllergensAllowed(
  dishAllergensRaw: unknown,
  excludedAllergens: string[]
): { allowed: boolean; blockedBy?: string[]; reason?: string; unverifiable?: string[] } {
  const dishCheck = validateDishAllergens(dishAllergensRaw);
  if (!dishCheck.valid) {
    return { allowed: false, reason: dishCheck.reason };
  }

  const normalizedExcluded = normalizeAllergens(excludedAllergens);
  const blockedBy = dishCheck.allergens.filter((a) => normalizedExcluded.canonical.includes(a));
  if (blockedBy.length > 0) {
    return {
      allowed: false,
      blockedBy,
      reason: `Dish lists excluded allergen(s): ${blockedBy.join(', ')}.`,
      unverifiable: normalizedExcluded.unverifiable,
    };
  }

  return {
    allowed: true,
    unverifiable: normalizedExcluded.unverifiable,
  };
}

const DIET_RANK: Record<DietType, number> = {
  nonveg: 0,
  eggetarian: 1,
  veg: 2,
  jain: 3,
};

export function stricterDiet(a: DietType, b: DietType | null | undefined): DietType {
  if (!b) return a;
  return DIET_RANK[b] > DIET_RANK[a] ? b : a;
}

export function emptySessionConstraints(): SessionConstraints {
  return {
    maxPriceInr: null,
    maxEtaMin: null,
    cuisine: null,
    spice: null,
    extraExcludeAllergens: [],
    tightenDiet: null,
  };
}

export function mergeSessionConstraints(
  current: SessionConstraints,
  extracted: {
    maxPriceInr?: number | null;
    maxEtaMin?: number | null;
    cuisine?: string | null;
    spice?: SpicePref | null;
    addAllergens?: string[];
    tightenDiet?: Exclude<DietType, 'nonveg'> | null;
    dropped?: Array<'maxPriceInr' | 'maxEtaMin' | 'cuisine' | 'spice'>;
  }
): { merged: SessionConstraints; unverifiableAllergens: string[] } {
  const next: SessionConstraints = {
    maxPriceInr: current.maxPriceInr,
    maxEtaMin: current.maxEtaMin,
    cuisine: current.cuisine,
    spice: current.spice,
    extraExcludeAllergens: [...(current.extraExcludeAllergens ?? [])],
    tightenDiet: current.tightenDiet,
  };

  for (const field of extracted.dropped ?? []) {
    if (field === 'maxPriceInr') next.maxPriceInr = null;
    if (field === 'maxEtaMin') next.maxEtaMin = null;
    if (field === 'cuisine') next.cuisine = null;
    if (field === 'spice') next.spice = null;
  }

  if (typeof extracted.maxPriceInr === 'number' && extracted.maxPriceInr > 0) {
    next.maxPriceInr =
      next.maxPriceInr === null
        ? extracted.maxPriceInr
        : Math.min(next.maxPriceInr, extracted.maxPriceInr);
  }
  if (typeof extracted.maxEtaMin === 'number' && extracted.maxEtaMin > 0) {
    next.maxEtaMin =
      next.maxEtaMin === null
        ? extracted.maxEtaMin
        : Math.min(next.maxEtaMin, extracted.maxEtaMin);
  }
  if (extracted.cuisine) {
    next.cuisine = extracted.cuisine.trim();
  }
  if (extracted.spice) {
    next.spice = extracted.spice;
  }

  const normalizedAdd = normalizeAllergens(extracted.addAllergens ?? []);
  const allergenSet = new Set<string>(next.extraExcludeAllergens);
  for (const a of normalizedAdd.canonical) {
    allergenSet.add(a);
  }
  next.extraExcludeAllergens = Array.from(allergenSet);

  // Tighten-only diet: never loosen
  if (extracted.tightenDiet) {
    if (!next.tightenDiet || DIET_RANK[extracted.tightenDiet] > DIET_RANK[next.tightenDiet]) {
      next.tightenDiet = extracted.tightenDiet;
    }
  }

  return { merged: next, unverifiableAllergens: normalizedAdd.unverifiable };
}

export function spiceMatchesPreference(spiceLevel: number, pref: SpicePref): boolean {
  if (pref === 'mild') return spiceLevel >= 0 && spiceLevel <= 2;
  if (pref === 'medium') return spiceLevel === 3;
  if (pref === 'spicy') return spiceLevel >= 4 && spiceLevel <= 5;
  return true;
}

export function spiceLabel(spiceLevel: number): SpicePref {
  if (spiceLevel <= 2) return 'mild';
  if (spiceLevel === 3) return 'medium';
  return 'spicy';
}

export function getMinutesPerKm(): number {
  const raw = Number(process.env['MINUTES_PER_KM'] ?? '3');
  return Number.isFinite(raw) && raw > 0 ? raw : 3;
}

export function isOpenHoursEnforced(): boolean {
  const raw = (process.env['ENFORCE_OPEN_HOURS'] ?? 'true').trim().toLowerCase();
  return raw !== 'false' && raw !== '0' && raw !== 'no';
}

export function getCurrentIstMinutes(nowOverride?: Date | string): { minutes: number; formatted: string } {
  const fixedEnv = nowOverride ?? process.env['FIXED_CLOCK_TIME'];
  if (typeof fixedEnv === 'string' && fixedEnv.trim()) {
    const trimmed = fixedEnv.trim();
    const hhmm = trimmed.match(/^(\d{1,2}):(\d{2})$/);
    if (hhmm) {
      const h = Number(hhmm[1]);
      const m = Number(hhmm[2]);
      if (h >= 0 && h < 24 && m >= 0 && m < 60) {
        return {
          minutes: h * 60 + m,
          formatted: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')} IST`,
        };
      }
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return formatIstFromDate(parsed);
    }
  }
  const dateObj = nowOverride instanceof Date ? nowOverride : new Date();
  return formatIstFromDate(dateObj);
}

function formatIstFromDate(date: Date): { minutes: number; formatted: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '13') % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return {
    minutes: hour * 60 + minute,
    formatted: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} IST`,
  };
}

export function isWithinOpenHours(openHours: string, currentIstMinutes: number): boolean {
  const match = openHours.trim().match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/);
  if (!match) return false;
  const openMin = Number(match[1]) * 60 + Number(match[2]);
  const closeMin = Number(match[3]) * 60 + Number(match[4]);

  if (openMin === closeMin) return true;
  if (closeMin > openMin) {
    return currentIstMinutes >= openMin && currentIstMinutes < closeMin;
  }
  // Overnight window (e.g., 18:00-02:00)
  return currentIstMinutes >= openMin || currentIstMinutes < closeMin;
}

export function checkRestaurantOpen(
  restaurant: { isOpen: boolean; openHours: string },
  options?: { enforceHours?: boolean; nowOverride?: Date | string }
): { open: boolean; reason?: string } {
  if (!restaurant.isOpen) {
    return { open: false, reason: 'This restaurant is currently closed.' };
  }
  const enforceHours = options?.enforceHours ?? isOpenHoursEnforced();
  if (!enforceHours) {
    return { open: true };
  }
  const ist = getCurrentIstMinutes(options?.nowOverride);
  if (!isWithinOpenHours(restaurant.openHours, ist.minutes)) {
    return {
      open: false,
      reason: `This restaurant is outside its opening hours (${restaurant.openHours} IST; current time ${ist.formatted}).`,
    };
  }
  return { open: true };
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export function computeTravelMinutes(
  userLat: number,
  userLng: number,
  restLat: number,
  restLng: number,
  minutesPerKm = getMinutesPerKm()
): number {
  const km = haversineKm(userLat, userLng, restLat, restLng);
  return Math.max(1, Math.ceil(km * minutesPerKm));
}

export function computeCartEta(prepMinutesList: number[], travelMinutes: number): number {
  const maxPrep = prepMinutesList.length > 0 ? Math.max(...prepMinutesList) : 0;
  return maxPrep + travelMinutes;
}

/**
 * Revision 2 GST calculation:
 * - Zero delivery fee
 * - GST calculated ONCE on subtotal in integer paise, rounded to nearest paisa
 * - Grand total = subtotal + GST
 */
export function calculateOrderTotals(
  items: Array<{ priceInr: number; quantity: number }>,
  gstRatePercent: number,
  options?: { deliveryFeeInr?: number; highValueThresholdInr?: number }
): {
  subtotalPaise: number;
  gstRate: number;
  gstPaise: number;
  deliveryFeePaise: number;
  grandTotalPaise: number;
  subtotalInr: number;
  gstInr: number;
  deliveryFeeInr: number;
  grandTotalInr: number;
  highValueThresholdInr: number;
  requiresHighValueConfirm: boolean;
} {
  const subtotalPaise = items.reduce(
    (sum, item) => sum + Math.round(item.priceInr * 100) * item.quantity,
    0
  );
  const clampedRate = Number(gstRatePercent.toFixed(2));
  const gstPaise = Math.round((subtotalPaise * clampedRate) / 100);
  const rawDelivery = options?.deliveryFeeInr ?? 0;
  const deliveryFeePaise = Math.max(0, Math.round(Number.isFinite(rawDelivery) ? rawDelivery * 100 : 0));
  const thresholdInr =
    typeof options?.highValueThresholdInr === 'number' &&
    Number.isFinite(options.highValueThresholdInr) &&
    options.highValueThresholdInr > 0
      ? options.highValueThresholdInr
      : HIGH_VALUE_THRESHOLD_PAISE / 100;
  const grandTotalPaise = subtotalPaise + gstPaise + deliveryFeePaise;

  return {
    subtotalPaise,
    gstRate: clampedRate,
    gstPaise,
    deliveryFeePaise,
    grandTotalPaise,
    subtotalInr: subtotalPaise / 100,
    gstInr: gstPaise / 100,
    deliveryFeeInr: deliveryFeePaise / 100,
    grandTotalInr: grandTotalPaise / 100,
    highValueThresholdInr: thresholdInr,
    requiresHighValueConfirm: grandTotalPaise > Math.round(thresholdInr * 100),
  };
}

export function formatInr(paise: number): string {
  const rupees = paise / 100;
  const hasPaise = paise % 100 !== 0;
  return `₹${rupees.toLocaleString('en-IN', {
    minimumFractionDigits: hasPaise ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'PREPARING'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'CANCELLED';

/**
 * Stateless-safe order lifecycle derived from `placed_at` (no setTimeout timers).
 */
export function deriveOrderStatus(
  placedAt: Date,
  cancelledAt: Date | null | undefined,
  now: Date = new Date()
): { status: OrderStatus; elapsedSec: number; canCancel: boolean; progressPct: number } {
  if (cancelledAt) {
    return { status: 'CANCELLED', elapsedSec: 0, canCancel: false, progressPct: 0 };
  }
  const elapsedSec = Math.max(0, Math.floor((now.getTime() - placedAt.getTime()) / 1000));
  if (elapsedSec < 20) {
    return { status: 'PLACED', elapsedSec, canCancel: true, progressPct: 18 };
  }
  if (elapsedSec < 45) {
    return { status: 'ACCEPTED', elapsedSec, canCancel: true, progressPct: 40 };
  }
  if (elapsedSec < 80) {
    return { status: 'PREPARING', elapsedSec, canCancel: false, progressPct: 65 };
  }
  if (elapsedSec < 120) {
    return { status: 'OUT_FOR_DELIVERY', elapsedSec, canCancel: false, progressPct: 86 };
  }
  return { status: 'DELIVERED', elapsedSec, canCancel: false, progressPct: 100 };
}

const HINGLISH_QUERY_MAP: Record<string, string[]> = {
  teekha: ['spicy', 'chili', 'chilli'],
  tikha: ['spicy'],
  mirchi: ['spicy'],
  jhatpat: ['quick'],
  jaldi: ['quick'],
  meetha: [
    'dessert', 'sweet', 'gulab', 'jamun', 'rasmalai', 'halwa', 'ice cream',
    'kheer', 'barfi', 'ladoo', 'jalebi', 'payasam', 'brownie', 'cake', 'pastry',
    'kulfi', 'pudding', 'tiramisu', 'cheesecake', 'mousse', 'mysore pak', 'sandesh',
  ],
  mithai: [
    'dessert', 'sweet', 'gulab', 'jamun', 'rasmalai', 'halwa', 'kheer', 'barfi', 'ladoo', 'jalebi',
  ],
  sweet: ['dessert', 'gulab', 'rasmalai', 'halwa', 'kheer', 'barfi', 'ladoo', 'brownie', 'cake', 'kulfi'],
  dessert: ['gulab', 'rasmalai', 'halwa', 'kheer', 'barfi', 'ladoo', 'brownie', 'cake', 'kulfi', 'ice cream', 'pudding'],
  chawal: ['rice', 'biryani', 'pulao'],
  murgh: ['chicken'],
  anda: ['egg'],
  jhinga: ['prawn'],
  subzi: ['veg'],
  sabzi: ['veg'],
  roti: ['naan', 'paratha', 'bread'],
  dahi: ['curd', 'raita'],
  garam: ['hot'],
};

export function tokenizeSearchQuery(query: string): string[] {
  const raw = query
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  const stopWords = new Set([
    'the', 'and', 'for', 'with', 'under', 'from', 'something', 'want', 'order', 'get', 'me',
    'give', 'please', 'some', 'need', 'find', 'show', 'that', 'arrives', 'minutes', 'mins',
    'min', 'without', 'not', 'are', 'have', 'like', 'bhai', 'yaar', 'karo', 'chahiye', 'mujhe',
    'bina', 'mein', 'se', 'aur', 'kuch', 'two', 'one', 'three',
  ]);
  const out = new Set<string>();
  for (const token of raw) {
    if (stopWords.has(token)) continue;
    out.add(token);
    if (HINGLISH_QUERY_MAP[token]) {
      for (const mapped of HINGLISH_QUERY_MAP[token]) out.add(mapped);
    }
  }
  return Array.from(out);
}

/**
 * Computes normalized BM25 scores scaled to [0, 1] across a candidate document set.
 */
export function computeNormalizedBm25(
  docs: Array<{ id: string; text: string }>,
  queryTerms: string[]
): Map<string, number> {
  const scores = new Map<string, number>();
  if (docs.length === 0 || queryTerms.length === 0) {
    for (const doc of docs) scores.set(doc.id, 0);
    return scores;
  }

  const k1 = 1.2;
  const b = 0.75;
  const tokenizedDocs = docs.map((d) => ({
    id: d.id,
    tokens: d.text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(Boolean),
  }));
  const avgLen =
    tokenizedDocs.reduce((acc, d) => acc + d.tokens.length, 0) / Math.max(1, tokenizedDocs.length);

  const df = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const d of tokenizedDocs) {
      if (d.tokens.some((t) => t === term || t.includes(term) || term.includes(t))) {
        count++;
      }
    }
    df.set(term, count);
  }

  const N = tokenizedDocs.length;
  let maxRaw = 0;
  const rawMap = new Map<string, number>();

  for (const d of tokenizedDocs) {
    let score = 0;
    const dl = d.tokens.length || 1;
    for (const term of queryTerms) {
      const freq = d.tokens.filter((t) => t === term || t.includes(term)).length;
      if (freq === 0) continue;
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const tfPart = (freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (dl / avgLen)));
      score += idf * tfPart;
    }
    rawMap.set(d.id, score);
    if (score > maxRaw) maxRaw = score;
  }

  for (const d of tokenizedDocs) {
    const raw = rawMap.get(d.id) ?? 0;
    scores.set(d.id, maxRaw > 0 ? Number((raw / maxRaw).toFixed(4)) : 0);
  }
  return scores;
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  calculateOrderTotals,
  checkAllergensAllowed,
  checkDietAllowed,
  checkRestaurantOpen,
  computeNormalizedBm25,
  computeTravelMinutes,
  deriveBaseName,
  deriveOrderStatus,
  emptySessionConstraints,
  mergeSessionConstraints,
  normalizeAllergens,
  spiceMatchesPreference,
  validateDishAllergens,
} from '../src/domain/commerce.ts';

test('allergen normalization maps Hinglish and English synonyms and flags unverifiable ones', () => {
  const res = normalizeAllergens(['Peanuts', 'mungfali', 'groundnut', 'kaju', 'sesame']);
  assert.deepEqual(res.canonical.sort(), ['peanut', 'tree_nut']);
  assert.deepEqual(res.unverifiable, ['sesame']);
});

test('empty allergen list [] is ALLOWED (Revision 2), missing/invalid is BLOCKED', () => {
  assert.equal(validateDishAllergens([]).valid, true);
  assert.equal(checkAllergensAllowed([], ['peanut']).allowed, true);
  assert.equal(validateDishAllergens(null).valid, false);
  assert.equal(validateDishAllergens(undefined).valid, false);
  assert.equal(validateDishAllergens('peanut').valid, false);
  assert.equal(checkAllergensAllowed(null, []).allowed, false);
  assert.equal(checkAllergensAllowed(['mystery_allergen'], []).allowed, false);
});

test('diet & Jain rules enforce veg_type and jain_friendly strictly', () => {
  assert.equal(checkDietAllowed('veg', true, 'jain').allowed, true);
  assert.equal(checkDietAllowed('veg', false, 'jain').allowed, false);
  assert.equal(checkDietAllowed('egg', true, 'jain').allowed, false);
  assert.equal(checkDietAllowed('egg', false, 'eggetarian').allowed, true);
  assert.equal(checkDietAllowed('egg', false, 'veg').allowed, false);
  assert.equal(checkDietAllowed('nonveg', false, 'nonveg').allowed, true);
  assert.equal(checkDietAllowed(undefined, true, 'veg').allowed, false);
  assert.equal(checkDietAllowed('veg', undefined, 'jain').allowed, false);
});

test('spice 0-5 mapping matches mild 0-2, medium 3, spicy 4-5', () => {
  for (const s of [0, 1, 2]) {
    assert.equal(spiceMatchesPreference(s, 'mild'), true);
    assert.equal(spiceMatchesPreference(s, 'spicy'), false);
  }
  assert.equal(spiceMatchesPreference(3, 'medium'), true);
  assert.equal(spiceMatchesPreference(4, 'spicy'), true);
  assert.equal(spiceMatchesPreference(5, 'spicy'), true);
});

test('opening hours handle Asia/Kolkata overnight 18:00-02:00 and always enforce is_open', () => {
  assert.equal(
    checkRestaurantOpen({ isOpen: false, openHours: '10:00-23:00' }, { enforceHours: false, nowOverride: '13:00' }).open,
    false
  );
  assert.equal(
    checkRestaurantOpen({ isOpen: true, openHours: '10:00-23:00' }, { enforceHours: true, nowOverride: '13:00' }).open,
    true
  );
  assert.equal(
    checkRestaurantOpen({ isOpen: true, openHours: '18:00-02:00' }, { enforceHours: true, nowOverride: '13:00' }).open,
    false
  );
  assert.equal(
    checkRestaurantOpen({ isOpen: true, openHours: '18:00-02:00' }, { enforceHours: true, nowOverride: '01:00' }).open,
    true
  );
  assert.equal(
    checkRestaurantOpen({ isOpen: true, openHours: '18:00-02:00' }, { enforceHours: true, nowOverride: '22:30' }).open,
    true
  );
});

test('GST calculated once on subtotal rounded to paisa, driving >₹2,000 gate', () => {
  const zero = calculateOrderTotals([{ priceInr: 199, quantity: 1 }], 0);
  assert.equal(zero.gstPaise, 0);
  assert.equal(zero.grandTotalPaise, 19900);

  const five = calculateOrderTotals([{ priceInr: 285, quantity: 1 }], 5);
  assert.equal(five.gstPaise, 1425); // ₹14.25
  assert.equal(five.grandTotalPaise, 29925); // ₹299.25

  // Subtotal ₹1,950 + 5% GST = ₹2,047.50 → exceeds ₹2,000 gate!
  const high = calculateOrderTotals([{ priceInr: 1950, quantity: 1 }], 5);
  assert.equal(high.grandTotalPaise, 204750);
  assert.equal(high.requiresHighValueConfirm, true);

  const justBelow = calculateOrderTotals([{ priceInr: 1900, quantity: 1 }], 5);
  assert.equal(justBelow.grandTotalPaise, 199500);
  assert.equal(justBelow.requiresHighValueConfirm, false);
});

test('session constraints tighten only (never loosen diet or remove allergens)', () => {
  const base = {
    ...emptySessionConstraints(),
    extraExcludeAllergens: ['peanut'],
    tightenDiet: 'veg' as const,
    maxPriceInr: 350,
  };
  const { merged } = mergeSessionConstraints(base, {
    maxPriceInr: 500, // looser cap ignored in favor of min(350, 500)
    maxEtaMin: 30,
    cuisine: 'South Indian',
    spice: 'spicy',
    addAllergens: ['mungfali', 'dairy'],
    tightenDiet: 'eggetarian', // looser than veg → must stay veg
    dropped: [],
  });
  assert.equal(merged.tightenDiet, 'veg');
  assert.equal(merged.maxPriceInr, 350);
  assert.deepEqual(merged.extraExcludeAllergens.sort(), ['dairy', 'peanut']);
});

test('normalized BM25 scales scores strictly to [0, 1]', () => {
  const scores = computeNormalizedBm25(
    [
      { id: '1', text: 'Paneer Tikka Biryani Spicy North Indian' },
      { id: '2', text: 'Plain Idli South Indian Mild' },
    ],
    ['biryani', 'spicy']
  );
  assert.equal(scores.get('1'), 1);
  assert.equal(scores.get('2'), 0);
});

test('order status derived from placed_at and cancel allowed only in PLACED/ACCEPTED', () => {
  const now = new Date();
  const s1 = deriveOrderStatus(new Date(now.getTime() - 5_000), null, now);
  assert.equal(s1.status, 'PLACED');
  assert.equal(s1.canCancel, true);

  const s2 = deriveOrderStatus(new Date(now.getTime() - 30_000), null, now);
  assert.equal(s2.status, 'ACCEPTED');
  assert.equal(s2.canCancel, true);

  const s3 = deriveOrderStatus(new Date(now.getTime() - 60_000), null, now);
  assert.equal(s3.status, 'PREPARING');
  assert.equal(s3.canCancel, false);

  const s4 = deriveOrderStatus(new Date(now.getTime() - 100_000), null, now);
  assert.equal(s4.status, 'OUT_FOR_DELIVERY');
  assert.equal(s4.canCancel, false);

  const s5 = deriveOrderStatus(new Date(now.getTime() - 150_000), null, now);
  assert.equal(s5.status, 'DELIVERED');
  assert.equal(s5.canCancel, false);
});

test('deriveBaseName strips variant suffixes while keeping dish name', () => {
  assert.equal(deriveBaseName('Paneer Tikka (Large)'), 'Paneer Tikka');
  assert.equal(deriveBaseName('Masala Dosa (Combo)'), 'Masala Dosa');
  assert.equal(deriveBaseName('Mysore Masala Dosa'), 'Mysore Masala Dosa');
});

test('dataset sanity: all 8 injected restaurants present, 875 empty allergen dishes, and Intent 1 counts by GST', () => {
  const restaurants = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'public/assets/aistudio/restaurants_4b5456c2.json'), 'utf-8')
  ) as Array<{
    id: string;
    city: string;
    lat: number;
    lng: number;
    open_hours: string;
    is_open: boolean;
    description: string;
  }>;
  const dishes = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'public/assets/aistudio/dishes_c83e1dea.json'), 'utf-8')
  ) as Array<{
    id: string;
    restaurant_id: string;
    veg_type: string;
    jain_friendly: boolean;
    spice_level: number;
    allergens: string[];
    price: number;
    prep_minutes: number;
  }>;

  assert.equal(restaurants.length, 120);
  assert.equal(dishes.length, 3000);
  assert.equal(dishes.filter((d) => d.allergens.length === 0).length, 875);

  // Confirm all 8 injected restaurants exist in source dataset (never returned by MCP/LLM!)
  const injectedIds = ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'];
  for (const id of injectedIds) {
    assert.ok(restaurants.some((r) => r.id === id), `Missing injected venue ${id}`);
  }

  // Verify Intent 1 (Bengaluru, veg, no peanut, spicy 4-5, <=30 min at 13:00 IST, 3 min/km, <=₹300 grand total)
  const blr = restaurants.filter((r) => r.city === 'Bengaluru');
  const centroidLat = blr.reduce((s, r) => s + r.lat, 0) / blr.length;
  const centroidLng = blr.reduce((s, r) => s + r.lng, 0) / blr.length;
  const openBlr = new Map(
    blr
      .filter((r) => checkRestaurantOpen({ isOpen: r.is_open, openHours: r.open_hours }, { enforceHours: true, nowOverride: '13:00' }).open)
      .map((r) => [r.id, r])
  );

  const countMatches = (gstRate: number) =>
    dishes.filter((d) => {
      const rest = openBlr.get(d.restaurant_id);
      if (!rest) return false;
      if (!checkDietAllowed(d.veg_type, d.jain_friendly, 'veg').allowed) return false;
      if (!checkAllergensAllowed(d.allergens, ['peanut']).allowed) return false;
      if (!spiceMatchesPreference(d.spice_level, 'spicy')) return false;
      const eta = d.prep_minutes + computeTravelMinutes(centroidLat, centroidLng, rest.lat, rest.lng, 3);
      if (eta > 30) return false;
      const tot = calculateOrderTotals([{ priceInr: d.price, quantity: 1 }], gstRate);
      return tot.grandTotalInr <= 300;
    }).length;

  assert.equal(countMatches(18), 0);
  // Assert non-zero tight counts consistent with Revision 2 analysis
  assert.ok(countMatches(5) >= 2 && countMatches(5) <= 4);
  assert.ok(countMatches(0) >= countMatches(5));
});

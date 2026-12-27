import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  Clock,
  Flame,
  Search,
  ShieldCheck,
  ShoppingBag,
  Star,
  X,
} from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import {
  CANONICAL_ALLERGENS,
  CITIES,
  type CartView,
  type DietType,
  type UserProfile,
} from '../types.ts';

type ExploreDietFilter = 'all' | DietType;

const DIET_LABELS: Record<ExploreDietFilter, string> = {
  all: 'Any diet',
  veg: 'Veg',
  jain: 'Jain',
  eggetarian: 'Eggetarian',
  nonveg: 'Non-Veg',
};

interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  rating: number;
  openHours: string;
  isOpenFlag: boolean;
  isOpenNow: boolean;
  closedReason: string | null;
  priceBand: number;
  matchingDishCount?: number;
}

interface DishRow {
  id: string;
  name: string;
  baseName: string;
  vegType: 'veg' | 'egg' | 'nonveg';
  jainFriendly: boolean;
  spiceLevel: number;
  spiceLabel: 'mild' | 'medium' | 'spicy';
  listedAllergens: string[];
  priceInr: number;
  prepMinutes: number;
  rating: number;
}

interface SafeDishRow {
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
}

interface ExploreViewProps {
  user: UserProfile | null;
  gstRate: number;
  onCartUpdated: (cart: CartView) => void;
  onRequestSignIn: () => void;
  onNotice: (message: string, tone?: 'info' | 'error') => void;
}

function formatAllergenLabel(key: string): string {
  return key
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export function ExploreView({
  user,
  gstRate,
  onCartUpdated,
  onRequestSignIn,
  onNotice,
}: ExploreViewProps) {
  const [city, setCity] = useState<string>(user?.city ?? 'Bengaluru');
  const [query, setQuery] = useState('');
  const [dietFilter, setDietFilter] = useState<ExploreDietFilter>(() =>
    user?.diet ? user.diet : 'all'
  );
  const [selectedAllergens, setSelectedAllergens] = useState<string[]>(() =>
    user?.allergens ? user.allergens.map((a) => a.toLowerCase()) : []
  );
  const [allergenMenuOpen, setAllergenMenuOpen] = useState(false);
  const allergenDropdownRef = useRef<HTMLDivElement | null>(null);

  const [restaurants, setRestaurants] = useState<RestaurantRow[]>([]);
  const [selectedRestId, setSelectedRestId] = useState<string | null>(null);
  const [dishes, setDishes] = useState<DishRow[]>([]);
  const [clockIst, setClockIst] = useState('');
  const [loading, setLoading] = useState(false);
  const [dishLoading, setDishLoading] = useState(false);
  const [addingDishId, setAddingDishId] = useState<string | null>(null);
  const [pendingWarning, setPendingWarning] = useState<{
    dishId: string;
    dishName: string;
    warnings: string[];
  } | null>(null);

  const [safeCounts, setSafeCounts] = useState<Record<string, number>>({});
  const [safeDishes, setSafeDishes] = useState<SafeDishRow[]>([]);
  const [safeTotal, setSafeTotal] = useState(0);
  const [safeLoading, setSafeLoading] = useState(false);

  const profileAllergenKey = (user?.allergens ?? []).map((a) => a.toLowerCase()).sort().join(',');

  useEffect(() => {
    if (user?.city) setCity(user.city);
  }, [user?.city]);

  useEffect(() => {
    if (!user) return;
    setSelectedAllergens((user.allergens ?? []).map((a) => a.toLowerCase()));
  }, [user?.id, profileAllergenKey]);

  useEffect(() => {
    if (!user) return;
    setDietFilter(user.diet ?? 'all');
  }, [user?.id, user?.diet]);

  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      if (
        allergenDropdownRef.current &&
        !allergenDropdownRef.current.contains(e.target as Node)
      ) {
        setAllergenMenuOpen(false);
      }
    }
    if (allergenMenuOpen) {
      document.addEventListener('mousedown', handleOutside);
    }
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [allergenMenuOpen]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    const params = new URLSearchParams({ city });
    if (query.trim()) params.set('q', query.trim());
    if (dietFilter !== 'all') params.set('diet', dietFilter);
    if (selectedAllergens.length > 0) params.set('excludeAllergens', selectedAllergens.join(','));
    fetch(`/api/restaurants?${params.toString()}`)
      .then((r) => r.json())
      .then((data) => {
        if (!active) return;
        const rows = (data.restaurants ?? []) as RestaurantRow[];
        setRestaurants(rows);
        setClockIst(data.clockIst ?? '');
        if (rows.length > 0 && !rows.some((r) => r.id === selectedRestId)) {
          setSelectedRestId(rows[0].id);
        } else if (rows.length === 0) {
          setSelectedRestId(null);
          setDishes([]);
        }
      })
      .catch(() => {
        if (active) onNotice('Could not load restaurants.', 'error');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [city, query, dietFilter, selectedAllergens]);

  useEffect(() => {
    if (!selectedRestId) return;
    let active = true;
    setDishLoading(true);
    fetch(`/api/restaurants/${encodeURIComponent(selectedRestId)}/dishes`)
      .then((r) => r.json())
      .then((data) => {
        if (!active) return;
        setDishes((data.dishes ?? []) as DishRow[]);
      })
      .catch(() => {
        if (active) onNotice('Could not load menu.', 'error');
      })
      .finally(() => {
        if (active) setDishLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedRestId]);

  const hasActiveFilter = selectedAllergens.length > 0 || dietFilter !== 'all' || Boolean(query.trim());

  useEffect(() => {
    if (!hasActiveFilter) {
      setSafeCounts({});
      setSafeDishes([]);
      setSafeTotal(0);
      return;
    }
    let active = true;
    setSafeLoading(true);
    const params = new URLSearchParams({ city });
    if (selectedAllergens.length > 0) params.set('allergens', selectedAllergens.join(','));
    if (dietFilter !== 'all') params.set('diet', dietFilter);
    if (query.trim()) params.set('q', query.trim());
    fetch(`/api/explore/allergen-highlights?${params.toString()}`)
      .then((r) => r.json())
      .then((data) => {
        if (!active) return;
        setSafeCounts((data.safeCountByRestaurant ?? {}) as Record<string, number>);
        setSafeDishes((data.safeDishes ?? []) as SafeDishRow[]);
        setSafeTotal(Number(data.totalSafe ?? 0));
      })
      .catch(() => {
        if (active) onNotice('Could not load filtered dishes.', 'error');
      })
      .finally(() => {
        if (active) setSafeLoading(false);
      });
    return () => {
      active = false;
    };
  }, [city, selectedAllergens, dietFilter, query, hasActiveFilter]);

  const selectedRest = useMemo(
    () => restaurants.find((r) => r.id === selectedRestId) ?? null,
    [restaurants, selectedRestId]
  );

  const visibleDishes = useMemo(() => {
    const base = dishes.filter((d) => {
      if (dietFilter === 'veg' && d.vegType !== 'veg') return false;
      if (dietFilter === 'eggetarian' && d.vegType !== 'veg' && d.vegType !== 'egg') return false;
      if (dietFilter === 'jain' && (d.vegType !== 'veg' || !d.jainFriendly)) return false;
      if (selectedAllergens.length > 0) {
        if (!Array.isArray(d.listedAllergens)) return false;
        const lower = d.listedAllergens.map((a) => a.toLowerCase());
        if (selectedAllergens.some((excl) => lower.includes(excl))) return false;
      }
      return true;
    });
    const q = query.trim().toLowerCase();
    if (!q) return base;
    // Bubble matching dishes to the top when searching by dish name
    return [...base].sort((a, b) => {
      const aHit = a.name.toLowerCase().includes(q) || a.baseName.toLowerCase().includes(q);
      const bHit = b.name.toLowerCase().includes(q) || b.baseName.toLowerCase().includes(q);
      if (aHit === bHit) return b.rating - a.rating;
      return aHit ? -1 : 1;
    });
  }, [dishes, selectedAllergens, dietFilter, query]);

  const hiddenDishCount = dishes.length - visibleDishes.length;
  const differsFromProfile = useMemo(() => {
    if (!user) return false;
    const selKey = [...selectedAllergens].sort().join(',');
    return dietFilter !== user.diet || selKey !== profileAllergenKey;
  }, [user, dietFilter, selectedAllergens, profileAllergenKey]);

  function resetToProfile() {
    if (!user) return;
    setDietFilter(user.diet ?? 'all');
    setSelectedAllergens((user.allergens ?? []).map((a) => a.toLowerCase()));
  }

  function clearBrowseFilters() {
    setDietFilter('all');
    setSelectedAllergens([]);
  }

  function toggleAllergen(allergen: string) {
    setSelectedAllergens((prev) =>
      prev.includes(allergen) ? prev.filter((a) => a !== allergen) : [...prev, allergen]
    );
  }

  async function handleAdd(dish: { id: string; name: string }, acknowledgeWarnings = false) {
    if (!user) {
      onRequestSignIn();
      return;
    }
    setAddingDishId(dish.id);
    try {
      const res = await authFetch('/api/cart/items', {
        method: 'POST',
        body: JSON.stringify({
          dishId: dish.id,
          quantity: 1,
          mode: 'add',
          acknowledgeWarnings,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        const details = data?.error?.details;
        if (res.status === 409 && details?.canOverride && Array.isArray(details.warnings)) {
          setPendingWarning({
            dishId: dish.id,
            dishName: dish.name,
            warnings: details.warnings as string[],
          });
          return;
        }
        onNotice(data?.error?.message ?? 'Could not add item.', 'error');
        return;
      }
      setPendingWarning(null);
      onCartUpdated(data as CartView);
      onNotice(
        acknowledgeWarnings
          ? `Added ${dish.name} to cart (with your confirmation).`
          : `Added ${dish.name} to cart.`
      );
    } catch {
      onNotice('Could not reach server.', 'error');
    } finally {
      setAddingDishId(null);
    }
  }

  return (
    <div className="mx-auto max-w-7xl px-6 py-6">
      {/* Compact Header & Filter Controls */}
      <div className="flex flex-col gap-4 border-b border-[#E5E2DC] pb-5 md:flex-row md:items-end md:justify-between">
        <div>
          <h1 className="text-3xl font-medium tracking-tight text-[#171614]">
            Explore Kitchens
          </h1>
          <p className="mt-1 text-sm text-[#5C5852]">
            {restaurants.length} venues in {city} · GST {gstRate}% ·{' '}
            <span className="font-mono tabular-nums">{clockIst || 'IST'}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* City Dropdown */}
          <select
            value={city}
            onChange={(e) => setCity(e.target.value)}
            aria-label="Select city"
            className="rounded-lg border border-[#E5E2DC] bg-white px-3 py-2 text-sm font-medium text-[#171614] outline-none focus:border-[#0F5132]"
          >
            {CITIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>

          {/* Diet Dropdown */}
          <select
            value={dietFilter}
            onChange={(e) => setDietFilter(e.target.value as ExploreDietFilter)}
            aria-label="Filter by diet"
            className={`rounded-lg border px-3 py-2 text-sm font-medium outline-none transition focus:border-[#0F5132] ${
              dietFilter !== 'all'
                ? 'border-[#0F5132] bg-[#F0F7F3] text-[#0F5132]'
                : 'border-[#E5E2DC] bg-white text-[#171614]'
            }`}
          >
            <option value="all">Any diet</option>
            <option value="veg">Veg only</option>
            <option value="jain">Jain</option>
            <option value="eggetarian">Eggetarian</option>
            <option value="nonveg">Non-Veg (all)</option>
          </select>

          {/* Allergens Exclusion Dropdown */}
          <div ref={allergenDropdownRef} className="relative">
            <button
              type="button"
              onClick={() => setAllergenMenuOpen((v) => !v)}
              className={`inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium transition ${
                selectedAllergens.length > 0
                  ? 'border-[#0F5132] bg-[#F0F7F3] text-[#0F5132]'
                  : 'border-[#E5E2DC] bg-white text-[#171614] hover:bg-[#F8F7F4]'
              }`}
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              <span>
                Allergens
                {selectedAllergens.length > 0 ? ` (${selectedAllergens.length} excl.)` : ''}
              </span>
              <ChevronDown className="h-4 w-4 opacity-70" />
            </button>

            {allergenMenuOpen && (
              <div className="absolute right-0 z-30 mt-2 w-64 rounded-xl border border-[#E5E2DC] bg-white p-3 shadow-lg">
                <div className="mb-2 flex items-center justify-between border-b border-[#E5E2DC] pb-2">
                  <span className="text-xs font-medium uppercase tracking-wider text-[#5C5852]">
                    Exclude allergens
                  </span>
                  {selectedAllergens.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setSelectedAllergens([])}
                      className="text-xs font-medium text-[#B91C1C] hover:underline"
                    >
                      Include all
                    </button>
                  )}
                </div>
                <div className="space-y-1">
                  {CANONICAL_ALLERGENS.map((allergen) => {
                    const checked = selectedAllergens.includes(allergen);
                    return (
                      <label
                        key={allergen}
                        className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm text-[#171614] hover:bg-[#F8F7F4]"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleAllergen(allergen)}
                          className="h-4 w-4 rounded accent-[#0F5132]"
                        />
                        <span>{formatAllergenLabel(allergen)}</span>
                      </label>
                    );
                  })}
                </div>
                <p className="mt-2 border-t border-[#E5E2DC] pt-2 text-[11px] leading-snug text-[#5C5852]">
                  Uncheck to include dishes listing that allergen while browsing {city}. Your saved
                  personal cart safety checks still apply on checkout.
                </p>
              </div>
            )}
          </div>

          {/* Search */}
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#5C5852]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search venue, cuisine, or dish"
              className="w-60 rounded-lg border border-[#E5E2DC] bg-white py-2 pl-9 pr-3 text-sm text-[#171614] placeholder:text-[#8C867D] outline-none focus:border-[#0F5132]"
            />
          </div>
        </div>
      </div>

      {/* Active Diet & Allergen Browse Filter Bar */}
      {(selectedAllergens.length > 0 || dietFilter !== 'all' || differsFromProfile) && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#0F5132]/25 bg-[#F0F7F3] px-4 py-2.5 text-xs text-[#0F5132]">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheck className="h-4 w-4 shrink-0 text-[#0F5132]" />
            <span>
              Browsing:{' '}
              <strong>{DIET_LABELS[dietFilter]}</strong>
              {selectedAllergens.length > 0
                ? ` · Excluding ${selectedAllergens.map(formatAllergenLabel).join(', ')}`
                : ' · All listed allergens included'}
              {!safeLoading && hasActiveFilter && ` · ${safeTotal} matching dishes in ${city}`}
              {differsFromProfile && (
                <span className="ml-1 text-[#92400E]">(Explore view differs from profile)</span>
              )}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {differsFromProfile && (
              <button
                type="button"
                onClick={resetToProfile}
                className="rounded border border-[#0F5132]/30 bg-white px-2 py-0.5 font-medium text-[#0F5132] hover:bg-[#E4F0E9]"
              >
                Reset to profile
              </button>
            )}
            {(selectedAllergens.length > 0 || dietFilter !== 'all') && (
              <button
                type="button"
                onClick={clearBrowseFilters}
                className="inline-flex items-center gap-1 rounded border border-[#0F5132]/30 bg-white px-2 py-0.5 font-medium text-[#0F5132] hover:bg-[#E4F0E9]"
              >
                <X className="h-3 w-3" />
                Show all dishes
              </button>
            )}
          </div>
        </div>
      )}

      {/* Split Layout: Compact Restaurant Sidebar (Left) + Full Menu & Cross-Restaurant Highlights (Right) */}
      <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left Sidebar: Restaurants */}
        <aside className="lg:col-span-4">
          <div className="mb-2 flex items-center justify-between px-1">
            <h2 className="text-xs font-medium uppercase tracking-wider text-[#5C5852]">
              Restaurants ({restaurants.length})
            </h2>
            <span className="text-[11px] text-[#5C5852]">Click to view menu</span>
          </div>

          <div className="max-h-[calc(100vh-14rem)] space-y-2 overflow-y-auto pr-1">
            {loading ? (
              <p className="py-8 text-sm text-[#5C5852]">Loading restaurants…</p>
            ) : restaurants.length === 0 ? (
              <p className="py-8 text-sm text-[#5C5852]">No restaurants matched your filter.</p>
            ) : (
              restaurants.map((rest) => {
                const active = rest.id === selectedRestId;
                const safeCount = safeCounts[rest.id] ?? 0;
                return (
                  <button
                    key={rest.id}
                    type="button"
                    onClick={() => setSelectedRestId(rest.id)}
                    className={`w-full rounded-xl border px-3.5 py-3 text-left transition ${
                      active
                        ? 'border-[#0F5132] bg-white shadow-xs ring-1 ring-[#0F5132]/15'
                        : 'border-[#E5E2DC] bg-white/80 hover:bg-white'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span
                        className={`font-serif text-base font-medium leading-snug ${
                          rest.isOpenNow ? 'text-[#171614]' : 'text-[#5C5852]'
                        }`}
                      >
                        {rest.name}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[#F8F7F4] px-1.5 py-0.5 font-mono text-[11px] font-medium text-[#171614] tabular-nums">
                        <Star className="h-3 w-3 fill-[#B45309] text-[#B45309]" />
                        {rest.rating.toFixed(1)}
                      </span>
                    </div>

                    <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-[#5C5852]">
                      <span>{rest.cuisine}</span>
                      <span>·</span>
                      <span className="font-mono tabular-nums">{rest.openHours}</span>
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-2">
                      {!rest.isOpenNow ? (
                        <span className="inline-block rounded bg-[#FEF2F2] px-1.5 py-0.5 text-[11px] font-medium text-[#B91C1C]">
                          Closed {rest.isOpenFlag ? '(outside hours)' : '(not accepting orders)'}
                        </span>
                      ) : (
                        <span className="inline-block rounded bg-[#F0F7F3] px-1.5 py-0.5 text-[11px] font-medium text-[#0F5132]">
                          Open now
                        </span>
                      )}

                      {hasActiveFilter && !safeLoading && (
                        <span
                          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${
                            safeCount > 0
                              ? 'bg-[#F0F7F3] text-[#0F5132]'
                              : 'bg-[#F1EFEA] text-[#5C5852]'
                          }`}
                        >
                          <ShieldCheck className="h-3 w-3" />
                          {safeCount} match{safeCount === 1 ? '' : 'es'}
                        </span>
                      )}

                      {query.trim() && (rest.matchingDishCount ?? 0) > 0 && (
                        <span className="inline-block rounded bg-[#FFFBEB] px-1.5 py-0.5 text-[11px] font-medium text-[#92400E]">
                          {rest.matchingDishCount} dish match{rest.matchingDishCount === 1 ? '' : 'es'}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Right Main Panel: Cross-Restaurant Matching Dishes + Selected Restaurant Filtered Menu */}
        <main className="space-y-6 lg:col-span-8">
          {/* Cross-Restaurant Matching Dishes (shown whenever diet, allergen, or search filter is active) */}
          {hasActiveFilter && (
            <section className="rounded-xl border border-[#0F5132]/25 bg-[#F6FAF7]">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#0F5132]/15 px-5 py-3.5">
                <div>
                  <h2 className="text-sm font-medium text-[#0F5132]">
                    {query.trim()
                      ? `Matching Dishes for "${query.trim()}" in ${city}`
                      : `Dishes Matching Filters in ${city}`}
                  </h2>
                  <p className="text-xs text-[#5C5852]">
                    Diet: {DIET_LABELS[dietFilter]}
                    {selectedAllergens.length > 0
                      ? ` · Listed allergens do not include ${selectedAllergens.map(formatAllergenLabel).join(', ')} (cross-contact not covered)`
                      : ' · Showing all listed allergens (cross-contact not covered)'}
                  </p>
                </div>
                <span className="font-mono text-xs font-medium text-[#0F5132] tabular-nums">
                  {safeLoading ? 'Loading…' : `${safeTotal} dishes`}
                </span>
              </div>

              {safeLoading ? (
                <p className="px-5 py-4 text-xs text-[#5C5852]">Checking menus across {city}…</p>
              ) : safeDishes.length === 0 ? (
                <p className="px-5 py-4 text-xs text-[#5C5852]">
                  No dishes in {city} match those filters. Try switching the Diet or Allergens dropdown above.
                </p>
              ) : (
                <div className="grid max-h-80 grid-cols-1 gap-2.5 overflow-y-auto p-4 sm:grid-cols-2">
                  {safeDishes.map((dish) => (
                    <div
                      key={dish.id}
                      onClick={() => setSelectedRestId(dish.restaurantId)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedRestId(dish.restaurantId);
                        }
                      }}
                      className="flex cursor-pointer flex-col justify-between rounded-lg border border-[#E5E2DC] bg-white p-3 transition hover:border-[#0F5132]/40 hover:shadow-xs"
                    >
                      <div>
                        <div className="flex items-start justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-sm font-medium text-[#171614]">
                            <span
                              className={`inline-block h-2 w-2 shrink-0 rounded-full ${
                                dish.vegType === 'veg'
                                  ? 'bg-[#0F5132]'
                                  : dish.vegType === 'egg'
                                    ? 'bg-[#B45309]'
                                    : 'bg-[#B91C1C]'
                              }`}
                              title={dish.vegType}
                            />
                            {dish.name}
                          </span>
                          <span className="font-mono text-xs font-medium text-[#171614] tabular-nums">
                            ₹{dish.priceInr}
                          </span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs">
                          <span className="font-serif italic text-[#0F5132]">
                            {dish.restaurantName}
                          </span>
                          {!dish.isOpenNow && (
                            <span className="text-[11px] font-medium text-[#B91C1C]">(Closed)</span>
                          )}
                          <span className="font-mono text-[11px] text-[#5C5852] tabular-nums">
                            · ★ {dish.rating.toFixed(1)}
                          </span>
                        </div>
                      </div>
                      <div className="mt-2.5 flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1 truncate rounded bg-[#F0F7F3] px-1.5 py-0.5 text-[11px] font-medium text-[#0F5132]">
                          <ShieldCheck className="h-3 w-3 shrink-0" />
                          {selectedAllergens.length > 0
                            ? `No ${selectedAllergens.map(formatAllergenLabel).join(', ')}`
                            : dish.listedAllergens.length > 0
                              ? dish.listedAllergens.map(formatAllergenLabel).join(', ')
                              : 'None listed'}
                        </span>
                        <button
                          type="button"
                          disabled={!dish.isOpenNow || addingDishId === dish.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleAdd(dish);
                          }}
                          className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[#0F5132] px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-[#0B3D25] disabled:cursor-not-allowed disabled:bg-[#F1EFEA] disabled:text-[#8C867D]"
                        >
                          <ShoppingBag className="h-3 w-3" />
                          {!dish.isOpenNow
                            ? 'Closed'
                            : addingDishId === dish.id
                              ? 'Adding…'
                              : 'Add'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Selected Restaurant Full Menu */}
          {selectedRest ? (
            <div className="rounded-xl border border-[#E5E2DC] bg-white">
              <div className="border-b border-[#E5E2DC] px-6 py-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="font-serif text-2xl font-medium italic text-[#171614]">
                      {selectedRest.name}
                    </h2>
                    <p className="mt-1 text-sm text-[#5C5852]">
                      {selectedRest.cuisine} · {selectedRest.city} · Hours {selectedRest.openHours} IST
                      {hiddenDishCount > 0 && (
                        <span>
                          {' '}
                          · {hiddenDishCount} hidden by Explore filters
                        </span>
                      )}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="inline-flex items-center gap-1 rounded-lg bg-[#F8F7F4] px-2.5 py-1 font-mono text-xs font-medium text-[#171614] tabular-nums">
                      <Star className="h-3.5 w-3.5 fill-[#B45309] text-[#B45309]" />
                      {selectedRest.rating.toFixed(1)}
                    </span>
                    <span
                      className={`rounded-lg px-2.5 py-1 text-xs font-medium ${
                        selectedRest.isOpenNow
                          ? 'bg-[#F0F7F3] text-[#0F5132]'
                          : 'bg-[#FEF2F2] text-[#B91C1C]'
                      }`}
                    >
                      {selectedRest.isOpenNow ? 'Open' : 'Closed'}
                    </span>
                  </div>
                </div>
                {!selectedRest.isOpenNow && (
                  <p className="mt-2 text-xs font-medium text-[#B91C1C]">
                    {selectedRest.closedReason ?? 'Restaurant is currently closed.'}
                  </p>
                )}
              </div>

              {dishLoading ? (
                <p className="p-6 text-sm text-[#5C5852]">Loading menu…</p>
              ) : visibleDishes.length === 0 ? (
                <p className="p-6 text-sm text-[#5C5852]">
                  No dishes at this restaurant match the selected Diet ({DIET_LABELS[dietFilter]})
                  {selectedAllergens.length > 0
                    ? ` and allergen exclusions (${selectedAllergens.map(formatAllergenLabel).join(', ')})`
                    : ''}
                  . Try switching the filters above.
                </p>
              ) : (
                <div className="divide-y divide-[#E5E2DC]">
                  {visibleDishes.map((dish) => {
                    const priceWithGst = Math.round(dish.priceInr * (100 + gstRate)) / 100;
                    return (
                      <div
                        key={dish.id}
                        className="flex flex-col justify-between gap-3 px-6 py-4 transition hover:bg-[#FAF9F6] sm:flex-row sm:items-center"
                      >
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`inline-block h-2.5 w-2.5 rounded-full ${
                                dish.vegType === 'veg'
                                  ? 'bg-[#0F5132]'
                                  : dish.vegType === 'egg'
                                    ? 'bg-[#B45309]'
                                    : 'bg-[#B91C1C]'
                              }`}
                              title={dish.vegType}
                            />
                            <span className="font-medium text-[#171614]">{dish.name}</span>
                            {dish.jainFriendly && (
                              <span className="rounded bg-[#F0F7F3] px-1.5 py-0.5 text-[10px] font-medium text-[#0F5132]">
                                Jain
                              </span>
                            )}
                          </div>

                          <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-[#5C5852]">
                            <span className="capitalize">
                              {dish.jainFriendly ? 'Jain · Veg' : dish.vegType}
                            </span>
                            <span>·</span>
                            <span className="inline-flex items-center gap-0.5 capitalize">
                              <Flame className="h-3 w-3 text-[#B45309]" />
                              {dish.spiceLabel} ({dish.spiceLevel}/5)
                            </span>
                            <span>·</span>
                            <span className="inline-flex items-center gap-0.5 font-mono tabular-nums">
                              <Clock className="h-3 w-3" />
                              {dish.prepMinutes}m prep
                            </span>
                            <span>·</span>
                            <span className="font-mono tabular-nums">
                              ★ {dish.rating.toFixed(1)}
                            </span>
                          </div>

                          <div className="mt-1 text-xs text-[#5C5852]">
                            {dish.listedAllergens.length > 0 ? (
                              <>
                                Listed allergens:{' '}
                                {dish.listedAllergens.map(formatAllergenLabel).join(', ')}
                              </>
                            ) : (
                              'No allergens listed in dataset (cross-contact not covered)'
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-4">
                          <div className="text-right font-mono tabular-nums">
                            <div className="text-sm font-medium text-[#171614]">
                              ₹{dish.priceInr}
                            </div>
                            <div className="text-[11px] text-[#5C5852]">
                              ₹{priceWithGst.toFixed(priceWithGst % 1 === 0 ? 0 : 2)} w/ GST
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={!selectedRest.isOpenNow || addingDishId === dish.id}
                            onClick={() => handleAdd(dish)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-[#0F5132] bg-[#0F5132] px-3.5 py-2 text-xs font-medium text-white transition hover:bg-[#0B3D25] disabled:cursor-not-allowed disabled:border-[#E5E2DC] disabled:bg-[#F1EFEA] disabled:text-[#8C867D]"
                          >
                            <ShoppingBag className="h-3.5 w-3.5" />
                            {addingDishId === dish.id ? 'Adding…' : 'Add'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-xl border border-[#E5E2DC] bg-white p-10 text-center text-sm text-[#5C5852]">
              Select a restaurant on the left to view its full menu.
            </div>
          )}
        </main>
      </div>

      {/* Explicit Diet / Allergen Override Confirmation Dialog */}
      {pendingWarning && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#171614]/40 px-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="override-warning-title"
        >
          <div className="w-full max-w-md rounded-2xl border border-[#E5E2DC] bg-white p-6 shadow-xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-[#B45309]" />
              <div>
                <h3
                  id="override-warning-title"
                  className="text-base font-medium text-[#171614]"
                >
                  Confirm before adding {pendingWarning.dishName}
                </h3>
                <p className="mt-1.5 text-sm text-[#5C5852]">
                  This dish conflicts with your saved preferences:
                </p>
                <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-[#92400E]">
                  {pendingWarning.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
                <p className="mt-3 text-xs text-[#5C5852]">
                  Do you still want to add it? If you confirm, we will note on your cart and order
                  that you agreed to this item.
                </p>
              </div>
            </div>

            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setPendingWarning(null)}
                className="rounded-lg border border-[#E5E2DC] px-4 py-2 text-sm font-medium text-[#171614] hover:bg-[#F8F7F4]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={addingDishId === pendingWarning.dishId}
                onClick={() =>
                  void handleAdd(
                    { id: pendingWarning.dishId, name: pendingWarning.dishName },
                    true
                  )
                }
                className="rounded-lg bg-[#B45309] px-4 py-2 text-sm font-medium text-white transition hover:bg-[#92400E] disabled:opacity-60"
              >
                {addingDishId === pendingWarning.dishId ? 'Adding…' : 'Yes, add anyway'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Minus, Plus, ShieldCheck, Trash2, UserPlus, Users } from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import {
  CANONICAL_ALLERGENS,
  CITIES,
  type DietType,
  type GroupOrderGuestView,
  type GroupOrderView,
  type UserProfile,
} from '../types.ts';

interface RestaurantOption {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  rating: number;
  openHours: string;
  isOpen: boolean;
  currentlyOpen: boolean;
}

interface DishOption {
  id: string;
  name: string;
  vegType: string;
  jainFriendly: boolean;
  spiceLevel: number;
  listedAllergens?: string[];
  priceInr: number;
  prepMinutes: number;
}

interface GroupOrdersViewProps {
  user: UserProfile | null;
  gstRate: number;
  onOrdersUpdated: () => void;
  onRequestSignIn: () => void;
  onNotice: (message: string, tone?: 'info' | 'error') => void;
}

export function GroupOrdersView({
  user,
  gstRate,
  onOrdersUpdated,
  onRequestSignIn,
  onNotice,
}: GroupOrdersViewProps) {
  const [groups, setGroups] = useState<GroupOrderView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // New group form
  const [newName, setNewName] = useState('');
  const [newCity, setNewCity] = useState(user?.city ?? 'Bengaluru');
  const [includeHost, setIncludeHost] = useState(true);
  const [creating, setCreating] = useState(false);

  // Add guest form
  const [guestName, setGuestName] = useState('');
  const [guestDiet, setGuestDiet] = useState<DietType>('veg');
  const [guestAllergens, setGuestAllergens] = useState<string[]>([]);
  const [addingGuest, setAddingGuest] = useState(false);

  // Edit existing guest preferences
  const [editingGuestId, setEditingGuestId] = useState<number | null>(null);
  const [editDiet, setEditDiet] = useState<DietType>('veg');
  const [editAllergens, setEditAllergens] = useState<string[]>([]);
  const [savingGuestEdit, setSavingGuestEdit] = useState(false);

  // Menu browser for adding dishes per guest
  const [restaurants, setRestaurants] = useState<RestaurantOption[]>([]);
  const [selectedRestId, setSelectedRestId] = useState<string>('');
  const [menu, setMenu] = useState<DishOption[]>([]);
  const [targetGuestId, setTargetGuestId] = useState<number | null>(null);
  const [dishQuery, setDishQuery] = useState('');
  const [busyDishId, setBusyDishId] = useState<string | null>(null);
  const [placing, setPlacing] = useState(false);
  const [needsHighValueAck, setNeedsHighValueAck] = useState(false);

  useEffect(() => {
    if (user?.city) setNewCity(user.city);
  }, [user?.city]);

  const loadGroups = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    try {
      const res = await authFetch('/api/group-orders');
      if (!res.ok) return;
      const data = await res.json();
      const list = (data.groupOrders ?? []) as GroupOrderView[];
      setGroups(list);
      setSelectedId((prev) =>
        prev && list.some((g) => g.id === prev) ? prev : (list[0]?.id ?? null)
      );
    } catch {
      // silent
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (user) {
      void loadGroups();
    } else {
      setGroups([]);
      setSelectedId(null);
    }
  }, [user?.id, loadGroups]);

  const activeGroup = useMemo(
    () => groups.find((g) => g.id === selectedId) ?? null,
    [groups, selectedId]
  );

  useEffect(() => {
    setNeedsHighValueAck(false);
    if (!activeGroup) return;
    if (activeGroup.guests.length > 0) {
      setTargetGuestId((prev) =>
        prev && activeGroup.guests.some((g) => g.id === prev)
          ? prev
          : activeGroup.guests[0].id
      );
    } else {
      setTargetGuestId(null);
    }
  }, [activeGroup?.id, activeGroup?.guests.length]);

  useEffect(() => {
    const city = activeGroup?.city;
    if (!city) return;
    fetch(`/api/restaurants?city=${encodeURIComponent(city)}`)
      .then((r) => (r.ok ? r.json() : { restaurants: [] }))
      .then((data) => {
        const list = (data.restaurants ?? []) as RestaurantOption[];
        setRestaurants(list);
        if (list.length > 0) {
          const openOne = list.find((r) => r.currentlyOpen) ?? list[0];
          setSelectedRestId((prev) => (prev && list.some((r) => r.id === prev) ? prev : openOne.id));
        }
      })
      .catch(() => {});
  }, [activeGroup?.city]);

  useEffect(() => {
    if (!selectedRestId) {
      setMenu([]);
      return;
    }
    fetch(`/api/restaurants/${encodeURIComponent(selectedRestId)}/dishes`)
      .then((r) => (r.ok ? r.json() : { dishes: [] }))
      .then((data) => setMenu((data.dishes ?? []) as DishOption[]))
      .catch(() => setMenu([]));
  }, [selectedRestId]);

  function replaceGroup(updated: GroupOrderView) {
    setGroups((prev) => {
      const exists = prev.some((g) => g.id === updated.id);
      if (!exists) return [updated, ...prev];
      return prev.map((g) => (g.id === updated.id ? updated : g));
    });
    setSelectedId(updated.id);
  }

  async function handleCreateGroup(e: React.FormEvent) {
    e.preventDefault();
    if (!user) {
      onRequestSignIn();
      return;
    }
    setCreating(true);
    try {
      const res = await authFetch('/api/group-orders', {
        method: 'POST',
        body: JSON.stringify({
          name: newName.trim() || 'Group Order',
          city: newCity,
          includeHost,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not create group order.', 'error');
        return;
      }
      setNewName('');
      replaceGroup(data as GroupOrderView);
      onNotice('Group order created. Add guests or pick dishes across restaurants in this city.');
    } catch {
      onNotice('Could not create group order.', 'error');
    } finally {
      setCreating(false);
    }
  }

  async function handleAddGuest(e: React.FormEvent) {
    e.preventDefault();
    if (!activeGroup) return;
    if (!guestName.trim()) {
      onNotice('Enter a guest name.', 'error');
      return;
    }
    setAddingGuest(true);
    try {
      const res = await authFetch(`/api/group-orders/${encodeURIComponent(activeGroup.id)}/guests`, {
        method: 'POST',
        body: JSON.stringify({
          guestName: guestName.trim(),
          diet: guestDiet,
          allergens: guestAllergens,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not add guest.', 'error');
        return;
      }
      setGuestName('');
      setGuestAllergens([]);
      replaceGroup(data as GroupOrderView);
      onNotice('Guest added with individual safety checks.');
    } catch {
      onNotice('Could not add guest.', 'error');
    } finally {
      setAddingGuest(false);
    }
  }

  async function handleRemoveGuest(guestId: number) {
    if (!activeGroup) return;
    try {
      const res = await authFetch(
        `/api/group-orders/${encodeURIComponent(activeGroup.id)}/guests/${guestId}`,
        { method: 'DELETE' }
      );
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not remove guest.', 'error');
        return;
      }
      replaceGroup(data as GroupOrderView);
    } catch {
      onNotice('Could not remove guest.', 'error');
    }
  }

  function startEditGuest(guest: GroupOrderGuestView) {
    setEditingGuestId(guest.id);
    setEditDiet(guest.diet);
    setEditAllergens([...guest.allergens]);
  }

  async function handleSaveGuestEdit(guestId: number) {
    if (!activeGroup) return;
    setSavingGuestEdit(true);
    try {
      const res = await authFetch(
        `/api/group-orders/${encodeURIComponent(activeGroup.id)}/guests/${guestId}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ diet: editDiet, allergens: editAllergens }),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not update guest preferences.', 'error');
        return;
      }
      replaceGroup(data as GroupOrderView);
      setEditingGuestId(null);
      onNotice('Updated guest diet & allergen preferences.');
    } catch {
      onNotice('Could not update guest preferences.', 'error');
    } finally {
      setSavingGuestEdit(false);
    }
  }

  async function handleItemStep(
    guestId: number,
    dishId: string,
    quantity: number,
    mode: 'add' | 'set'
  ) {
    if (!activeGroup) return;
    setBusyDishId(`${guestId}:${dishId}`);
    setNeedsHighValueAck(false);
    try {
      const res = await authFetch(`/api/group-orders/${encodeURIComponent(activeGroup.id)}/items`, {
        method: 'POST',
        body: JSON.stringify({ guestId, dishId, quantity, mode }),
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Dish blocked by safety check.', 'error');
        return;
      }
      replaceGroup(data as GroupOrderView);
    } catch {
      onNotice('Could not update group order item.', 'error');
    } finally {
      setBusyDishId(null);
    }
  }

  async function handlePlaceGroup() {
    if (!activeGroup) return;
    setPlacing(true);
    try {
      const res = await authFetch(`/api/group-orders/${encodeURIComponent(activeGroup.id)}/place`, {
        method: 'POST',
        body: JSON.stringify({ highValueAck: needsHighValueAck }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409 && data?.error?.code === 'HIGH_VALUE_CONFIRM_REQUIRED') {
          setNeedsHighValueAck(true);
          onNotice(data.error.message);
          return;
        }
        onNotice(data?.error?.message ?? 'Could not place group order.', 'error');
        return;
      }
      setNeedsHighValueAck(false);
      await loadGroups();
      onOrdersUpdated();
      const placedIds = Array.isArray(data.orderIds) ? data.orderIds.join(', ') : data.orderId;
      onNotice(`Group order placed (${placedIds}) for ${data.formatted?.grandTotal ?? ''}.`);
    } catch {
      onNotice('Could not place group order.', 'error');
    } finally {
      setPlacing(false);
    }
  }

  async function handleCancelGroup() {
    if (!activeGroup) return;
    try {
      const res = await authFetch(`/api/group-orders/${encodeURIComponent(activeGroup.id)}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not cancel group order.', 'error');
        return;
      }
      replaceGroup(data as GroupOrderView);
      onNotice('Group order cancelled.');
    } catch {
      onNotice('Could not cancel group order.', 'error');
    }
  }

  const filteredMenu = useMemo(() => {
    const q = dishQuery.trim().toLowerCase();
    const list = q ? menu.filter((d) => d.name.toLowerCase().includes(q)) : menu;
    return list.slice(0, 18);
  }, [menu, dishQuery]);

  const activeGuest: GroupOrderGuestView | null =
    activeGroup?.guests.find((g) => g.id === targetGuestId) ?? null;

  if (!user) {
    return (
      <div className="mx-auto max-w-md px-6 py-16 text-center">
        <Users className="mx-auto h-8 w-8 text-[#0F5132]" />
        <h2 className="mt-3 text-2xl font-medium">Sign in for Group Orders</h2>
        <p className="mt-2 text-sm text-[#5C5852]">
          Build a single-restaurant order for multiple guests. Every dish is strictly checked
          against that guest&apos;s own diet and allergies.
        </p>
        <button
          type="button"
          onClick={onRequestSignIn}
          className="mt-5 rounded-lg bg-[#0F5132] px-5 py-2.5 text-sm font-medium text-white hover:bg-[#0B3D25]"
        >
          Sign in with Google
        </button>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl space-y-6 px-6 py-8">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#E5E2DC] pb-5">
        <div>
          <h1 className="text-3xl font-medium tracking-tight text-[#171614]">Group Orders</h1>
          <p className="mt-1 text-sm text-[#5C5852]">
            Order across multiple restaurants in one city with strict per-guest safety checks (GST{' '}
            {gstRate}%). Splits into tracked orders per restaurant on checkout.
          </p>
        </div>

        <form onSubmit={handleCreateGroup} className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            maxLength={60}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="e.g. Friday Lunch or Brownie + Dosa"
            className="w-56 rounded-lg border border-[#E5E2DC] bg-white px-3 py-2 text-sm text-[#171614] outline-none focus:border-[#0F5132]"
          />
          <select
            value={newCity}
            onChange={(e) => setNewCity(e.target.value)}
            className="rounded-lg border border-[#E5E2DC] bg-white px-3 py-2 text-sm text-[#171614] outline-none focus:border-[#0F5132]"
          >
            {CITIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <label className="inline-flex items-center gap-1.5 text-xs text-[#5C5852]">
            <input
              type="checkbox"
              checked={includeHost}
              onChange={(e) => setIncludeHost(e.target.checked)}
              className="accent-[#0F5132]"
            />
            Include me
          </label>
          <button
            type="submit"
            disabled={creating}
            className="rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D25] disabled:opacity-60"
          >
            {creating ? 'Creating…' : 'New Group'}
          </button>
        </form>
      </div>

      {loading && groups.length === 0 ? (
        <p className="text-sm text-[#5C5852]">Loading group orders…</p>
      ) : groups.length === 0 ? (
        <div className="rounded-xl border border-[#E5E2DC] bg-white p-8 text-sm text-[#5C5852]">
          No group orders yet. Create one above to start adding guests and checking each dish
          against their individual diet and allergies.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Group selector + guests */}
          <div className="space-y-4 lg:col-span-5">
            <div className="flex flex-wrap gap-2">
              {groups.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => setSelectedId(g.id)}
                  className={`rounded-lg border px-3 py-1.5 text-xs transition ${
                    g.id === selectedId
                      ? 'border-[#0F5132] bg-[#F0F7F3] font-medium text-[#0F5132]'
                      : 'border-[#E5E2DC] bg-white text-[#5C5852] hover:text-[#171614]'
                  }`}
                >
                  {g.name} · {g.status}
                </button>
              ))}
            </div>

            {activeGroup && (
              <>
                <div className="rounded-xl border border-[#E5E2DC] bg-white p-5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <h2 className="text-lg font-medium text-[#171614]">{activeGroup.name}</h2>
                      <p className="font-mono text-xs text-[#5C5852]">
                        {activeGroup.id} · {activeGroup.city}
                        {activeGroup.restaurantName ? ` · ${activeGroup.restaurantName}` : ''}
                      </p>
                    </div>
                    <span className="rounded bg-[#F1EFEA] px-2 py-0.5 font-mono text-[11px] font-medium text-[#171614]">
                      {activeGroup.status}
                    </span>
                  </div>

                  {activeGroup.status === 'OPEN' && (
                    <form onSubmit={handleAddGuest} className="mt-4 space-y-3 border-t border-[#E5E2DC] pt-4">
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_140px]">
                        <input
                          type="text"
                          maxLength={50}
                          value={guestName}
                          onChange={(e) => setGuestName(e.target.value)}
                          placeholder="Guest name"
                          className="rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-sm text-[#171614] outline-none focus:border-[#0F5132]"
                        />
                        <select
                          value={guestDiet}
                          onChange={(e) => setGuestDiet(e.target.value as DietType)}
                          className="rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-sm text-[#171614] outline-none focus:border-[#0F5132]"
                        >
                          <option value="veg">Veg</option>
                          <option value="jain">Jain</option>
                          <option value="eggetarian">Eggetarian</option>
                          <option value="nonveg">Non-Veg</option>
                        </select>
                      </div>

                      <div className="space-y-1.5">
                        <div className="text-[11px] font-medium text-[#5C5852]">
                          Exclude allergens for this guest{' '}
                          <span className="font-normal">(none selected = include all listed)</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {CANONICAL_ALLERGENS.map((alg) => {
                            const active = guestAllergens.includes(alg);
                            return (
                              <button
                                key={alg}
                                type="button"
                                onClick={() =>
                                  setGuestAllergens((prev) =>
                                    prev.includes(alg) ? prev.filter((x) => x !== alg) : [...prev, alg]
                                  )
                                }
                                className={`rounded border px-2 py-0.5 text-[11px] capitalize transition ${
                                  active
                                    ? 'border-[#B91C1C] bg-[#FEF2F2] text-[#B91C1C]'
                                    : 'border-[#E5E2DC] bg-[#F8F7F4] text-[#5C5852]'
                                }`}
                              >
                                No {alg.replace('_', ' ')}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <button
                        type="submit"
                        disabled={addingGuest}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F5132] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#0B3D25] disabled:opacity-60"
                      >
                        <UserPlus className="h-3.5 w-3.5" />
                        {addingGuest ? 'Adding…' : 'Add Guest'}
                      </button>
                    </form>
                  )}

                  <div className="mt-4 divide-y divide-[#E5E2DC] border-t border-[#E5E2DC]">
                    {activeGroup.guests.length === 0 ? (
                      <p className="py-4 text-xs text-[#5C5852]">No guests added yet.</p>
                    ) : (
                      activeGroup.guests.map((g) => (
                        <div key={g.id} className="py-3">
                          <div className="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => setTargetGuestId(g.id)}
                              className={`text-left text-sm font-medium ${
                                targetGuestId === g.id ? 'text-[#0F5132]' : 'text-[#171614]'
                              }`}
                            >
                              {g.guestName}
                              {g.isHost && (
                                <span className="ml-1.5 rounded bg-[#F0F7F3] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#0F5132]">
                                  You
                                </span>
                              )}
                            </button>
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-xs tabular-nums text-[#5C5852]">
                                ₹{g.subtotalInr}
                              </span>
                              {activeGroup.status === 'OPEN' && !g.isHost && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    editingGuestId === g.id ? setEditingGuestId(null) : startEditGuest(g)
                                  }
                                  className="text-[11px] font-medium text-[#0F5132] hover:underline"
                                >
                                  {editingGuestId === g.id ? 'Close' : 'Edit'}
                                </button>
                              )}
                              {activeGroup.status === 'OPEN' && (
                                <button
                                  type="button"
                                  onClick={() => handleRemoveGuest(g.id)}
                                  className="text-[#B91C1C] hover:opacity-80"
                                  aria-label={`Remove ${g.guestName}`}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                          <div className="mt-0.5 text-xs text-[#5C5852]">
                            {g.diet}
                            {g.allergens.length > 0
                              ? ` · Avoid: ${g.allergens.join(', ')}`
                              : ' · All listed allergens included'}
                          </div>

                          {activeGroup.status === 'OPEN' && editingGuestId === g.id && (
                            <div className="mt-2.5 space-y-2 rounded-lg border border-[#E5E2DC] bg-[#FAF9F6] p-2.5">
                              <select
                                value={editDiet}
                                onChange={(e) => setEditDiet(e.target.value as DietType)}
                                className="w-full rounded-md border border-[#E5E2DC] bg-white px-2.5 py-1.5 text-xs text-[#171614] outline-none focus:border-[#0F5132]"
                              >
                                <option value="veg">Veg</option>
                                <option value="jain">Jain</option>
                                <option value="eggetarian">Eggetarian</option>
                                <option value="nonveg">Non-Veg</option>
                              </select>
                              <div className="flex flex-wrap gap-1">
                                {CANONICAL_ALLERGENS.map((alg) => {
                                  const active = editAllergens.includes(alg);
                                  return (
                                    <button
                                      key={alg}
                                      type="button"
                                      onClick={() =>
                                        setEditAllergens((prev) =>
                                          prev.includes(alg)
                                            ? prev.filter((x) => x !== alg)
                                            : [...prev, alg]
                                        )
                                      }
                                      className={`rounded border px-2 py-0.5 text-[10px] capitalize transition ${
                                        active
                                          ? 'border-[#B91C1C] bg-[#FEF2F2] text-[#B91C1C]'
                                          : 'border-[#E5E2DC] bg-white text-[#5C5852]'
                                      }`}
                                    >
                                      No {alg.replace('_', ' ')}
                                    </button>
                                  );
                                })}
                              </div>
                              <div className="flex justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setEditingGuestId(null)}
                                  className="rounded border border-[#E5E2DC] bg-white px-2 py-1 text-[11px] text-[#5C5852]"
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  disabled={savingGuestEdit}
                                  onClick={() => void handleSaveGuestEdit(g.id)}
                                  className="rounded bg-[#0F5132] px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-60"
                                >
                                  {savingGuestEdit ? 'Saving…' : 'Save'}
                                </button>
                              </div>
                            </div>
                          )}

                          {g.items.length > 0 && (
                            <div className="mt-2 space-y-1.5">
                              {g.items.map((it) => (
                                <div
                                  key={`${g.id}_${it.dishId}`}
                                  className="flex items-center justify-between gap-2 rounded-lg bg-[#F8F7F4] px-2.5 py-1.5 text-xs"
                                >
                                  <div className="min-w-0">
                                    <div className="truncate font-medium text-[#171614]">{it.name}</div>
                                    <div className="truncate text-[11px] text-[#5C5852]">
                                      {it.restaurantName}
                                    </div>
                                    {it.conflictReason && (
                                      <div className="mt-0.5 inline-flex items-center gap-1 text-[11px] text-[#B91C1C]">
                                        <AlertTriangle className="h-3 w-3 shrink-0" />
                                        {it.conflictReason}
                                      </div>
                                    )}
                                  </div>
                                  {activeGroup.status === 'OPEN' ? (
                                    <div className="flex shrink-0 items-center gap-1">
                                      <button
                                        type="button"
                                        disabled={busyDishId === `${g.id}:${it.dishId}`}
                                        onClick={() => handleItemStep(g.id, it.dishId, it.quantity - 1, 'set')}
                                        className="inline-flex h-6 w-6 items-center justify-center rounded border border-[#E5E2DC] bg-white"
                                      >
                                        <Minus className="h-3 w-3" />
                                      </button>
                                      <span className="w-5 text-center font-mono tabular-nums">
                                        {it.quantity}
                                      </span>
                                      <button
                                        type="button"
                                        disabled={busyDishId === `${g.id}:${it.dishId}`}
                                        onClick={() => handleItemStep(g.id, it.dishId, it.quantity + 1, 'set')}
                                        className="inline-flex h-6 w-6 items-center justify-center rounded border border-[#E5E2DC] bg-white"
                                      >
                                        <Plus className="h-3 w-3" />
                                      </button>
                                    </div>
                                  ) : (
                                    <span className="font-mono tabular-nums text-[#5C5852]">
                                      ×{it.quantity}
                                    </span>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>

                {/* Combined Summary */}
                <div className="rounded-xl border border-[#E5E2DC] bg-white p-5">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-medium text-[#171614]">Combined Bill</h3>
                    <ShieldCheck className="h-4 w-4 text-[#0F5132]" />
                  </div>
                  {(activeGroup.restaurantGroups ?? []).length > 1 && (
                    <div className="mt-3 space-y-1.5 border-b border-[#E5E2DC] pb-3 text-xs">
                      {(activeGroup.restaurantGroups ?? []).map((rg) => (
                        <div key={rg.restaurantId} className="flex justify-between gap-2 text-[#5C5852]">
                          <span className="truncate">
                            {rg.restaurantName} · ~{rg.etaMinutes}m
                          </span>
                          <span className="font-mono tabular-nums text-[#171614]">
                            {rg.formatted.grandTotal}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="mt-3 space-y-1.5 text-sm">
                    <div className="flex justify-between text-[#5C5852]">
                      <span>Subtotal</span>
                      <span className="font-mono tabular-nums">{activeGroup.formatted.subtotal}</span>
                    </div>
                    <div className="flex justify-between text-[#5C5852]">
                      <span>GST ({activeGroup.gstRate}%)</span>
                      <span className="font-mono tabular-nums">{activeGroup.formatted.gst}</span>
                    </div>
                    {activeGroup.deliveryFeeInr > 0 && (
                      <div className="flex justify-between text-[#5C5852]">
                        <span>Delivery Fee</span>
                        <span className="font-mono tabular-nums">{activeGroup.formatted.deliveryFee}</span>
                      </div>
                    )}
                    <div className="flex justify-between border-t border-[#E5E2DC] pt-2 font-medium text-[#171614]">
                      <span>Grand Total</span>
                      <span className="font-mono tabular-nums">{activeGroup.formatted.grandTotal}</span>
                    </div>
                    {activeGroup.etaMinutes > 0 && (
                      <div className="font-mono text-xs text-[#5C5852] tabular-nums">
                        Max ETA ~{activeGroup.etaMinutes} min
                      </div>
                    )}
                  </div>

                  {activeGroup.requiresHighValueConfirm && activeGroup.status === 'OPEN' && (
                    <div className="mt-3 flex items-start gap-2 rounded-lg bg-[#FFFBEB] p-3 text-xs text-[#92400E]">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#B45309]" />
                      <span>
                        {needsHighValueAck
                          ? `Second confirmation required: total exceeds ₹${activeGroup.highValueThresholdInr.toLocaleString('en-IN')}. Click Confirm Again to place.`
                          : `Orders above ₹${activeGroup.highValueThresholdInr.toLocaleString('en-IN')} require a second confirmation before placing.`}
                      </span>
                    </div>
                  )}

                  {(activeGroup.orderIds?.length > 0 || activeGroup.orderId) && (
                    <p className="mt-3 font-mono text-xs text-[#0F5132]">
                      Placed as Order{' '}
                      {activeGroup.orderIds?.length > 0
                        ? activeGroup.orderIds.join(', ')
                        : activeGroup.orderId}
                    </p>
                  )}

                  {activeGroup.status === 'OPEN' && (
                    <div className="mt-4 flex gap-2">
                      <button
                        type="button"
                        disabled={
                          placing || activeGroup.items.length === 0 || activeGroup.hasConflicts
                        }
                        onClick={handlePlaceGroup}
                        className="flex-1 rounded-lg bg-[#0F5132] py-2.5 text-sm font-medium text-white hover:bg-[#0B3D25] disabled:cursor-not-allowed disabled:bg-[#D6D2CA] disabled:text-[#5C5852]"
                      >
                        {placing
                          ? 'Placing…'
                          : needsHighValueAck
                            ? 'Confirm Again & Place'
                            : 'Place Group Order'}
                      </button>
                      <button
                        type="button"
                        onClick={handleCancelGroup}
                        className="rounded-lg border border-[#E5E2DC] px-3 py-2.5 text-sm text-[#5C5852] hover:bg-[#F8F7F4]"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          {/* Right side: Restaurant Menu picker per guest */}
          <div className="lg:col-span-7">
            {activeGroup && activeGroup.status === 'OPEN' ? (
              <div className="rounded-xl border border-[#E5E2DC] bg-white p-5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="block text-xs text-[#5C5852]">
                    Restaurant ({activeGroup.city})
                    <select
                      value={selectedRestId}
                      onChange={(e) => setSelectedRestId(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-sm text-[#171614] outline-none focus:border-[#0F5132]"
                    >
                      {restaurants.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name} · {r.cuisine} {r.currentlyOpen ? '' : '(Closed)'}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="block text-xs text-[#5C5852]">
                    Adding Dish For Guest
                    <select
                      value={targetGuestId ?? ''}
                      onChange={(e) => setTargetGuestId(Number(e.target.value) || null)}
                      className="mt-1 w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-sm text-[#171614] outline-none focus:border-[#0F5132]"
                    >
                      {activeGroup.guests.length === 0 ? (
                        <option value="">Add a guest first</option>
                      ) : (
                        activeGroup.guests.map((g) => (
                          <option key={g.id} value={g.id}>
                            {g.guestName} ({g.diet})
                          </option>
                        ))
                      )}
                    </select>
                  </label>
                </div>

                {activeGuest && (
                  <p className="mt-2 text-xs text-[#5C5852]">
                    Server enforces <span className="font-medium text-[#171614]">{activeGuest.diet}</span>
                    {activeGuest.allergens.length > 0
                      ? ` and blocks ${activeGuest.allergens.join(', ')}`
                      : ' with no allergen exclusions'}{' '}
                    for <span className="font-medium text-[#171614]">{activeGuest.guestName}</span>.
                  </p>
                )}

                <input
                  type="text"
                  value={dishQuery}
                  onChange={(e) => setDishQuery(e.target.value)}
                  placeholder="Filter menu dishes…"
                  className="mt-4 w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-sm text-[#171614] outline-none focus:border-[#0F5132]"
                />

                <div className="mt-4 divide-y divide-[#E5E2DC] border-t border-[#E5E2DC]">
                  {filteredMenu.map((d) => (
                    <div key={d.id} className="flex items-center justify-between gap-4 py-3 text-sm">
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[#171614]">{d.name}</div>
                        <div className="text-xs text-[#5C5852]">
                          {d.vegType}
                          {d.jainFriendly ? ' · Jain-friendly' : ''} ·{' '}
                          {(d.listedAllergens ?? []).length > 0
                            ? (d.listedAllergens ?? []).join(', ')
                            : 'No allergens listed'}{' '}
                          · {d.prepMinutes} min
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-3">
                        <span className="font-mono text-sm tabular-nums text-[#171614]">
                          ₹{d.priceInr}
                        </span>
                        <button
                          type="button"
                          disabled={!targetGuestId || busyDishId === `${targetGuestId}:${d.id}`}
                          onClick={() =>
                            targetGuestId && handleItemStep(targetGuestId, d.id, 1, 'add')
                          }
                          className="rounded-lg border border-[#0F5132] px-3 py-1 text-xs font-medium text-[#0F5132] transition hover:bg-[#F0F7F3] disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          Add
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="rounded-xl border border-[#E5E2DC] bg-white p-8 text-sm text-[#5C5852]">
                {activeGroup
                  ? `This group order is ${activeGroup.status.toLowerCase()}. Create a new group order to order again.`
                  : 'Select or create a group order to browse dishes.'}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

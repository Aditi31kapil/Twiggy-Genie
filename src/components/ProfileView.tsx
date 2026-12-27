import { useEffect, useState } from 'react';
import { Check, Copy, KeyRound, Trash2 } from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import { CANONICAL_ALLERGENS, CITIES, type DietType, type UserProfile } from '../types.ts';

interface McpTokenSummary {
  id: number;
  label: string;
  tokenPrefix: string;
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

interface ProfileViewProps {
  user: UserProfile;
  onUserUpdated: (user: UserProfile) => void;
  onNotice: (message: string, tone?: 'info' | 'error') => void;
}

export function ProfileView({ user, onUserUpdated, onNotice }: ProfileViewProps) {
  const [displayName, setDisplayName] = useState(user.displayName);
  const [city, setCity] = useState(user.city);
  const [address, setAddress] = useState(user.address);
  const [diet, setDiet] = useState<DietType>(user.diet);
  const [allergens, setAllergens] = useState<string[]>(user.allergens ?? []);
  const [defaultBudget, setDefaultBudget] = useState(String(user.defaultBudget));
  const [budgetIncludesGst, setBudgetIncludesGst] = useState<boolean>(user.budgetIncludesGst !== false);
  const [saving, setSaving] = useState(false);

  const [tokens, setTokens] = useState<McpTokenSummary[]>([]);
  const [label, setLabel] = useState('Claude / MCP Inspector');
  const [minting, setMinting] = useState(false);
  const [newRawToken, setNewRawToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setDisplayName(user.displayName);
    setCity(user.city);
    setAddress(user.address);
    setDiet(user.diet);
    setAllergens(user.allergens ?? []);
    setDefaultBudget(String(user.defaultBudget));
    setBudgetIncludesGst(user.budgetIncludesGst !== false);
  }, [user]);

  useEffect(() => {
    void loadTokens();
  }, []);

  async function loadTokens() {
    try {
      const res = await authFetch('/api/tokens');
      if (res.ok) {
        const data = await res.json();
        setTokens((data.tokens ?? []) as McpTokenSummary[]);
      }
    } catch {
      // silent
    }
  }

  function toggleAllergen(item: string) {
    setAllergens((prev) =>
      prev.includes(item) ? prev.filter((a) => a !== item) : [...prev, item]
    );
  }

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await authFetch('/api/profile', {
        method: 'PATCH',
        body: JSON.stringify({
          displayName: displayName.trim(),
          city,
          address: address.trim(),
          diet,
          allergens,
          defaultBudget: Number(defaultBudget) || 500,
          budgetIncludesGst,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not save profile.', 'error');
        return;
      }
      onUserUpdated(data.user as UserProfile);
      onNotice('Profile updated.');
    } catch {
      onNotice('Failed to save profile.', 'error');
    } finally {
      setSaving(false);
    }
  }

  async function handleGenerateToken() {
    setMinting(true);
    setNewRawToken(null);
    try {
      const res = await authFetch('/api/tokens', {
        method: 'POST',
        body: JSON.stringify({ label: label.trim() || 'Personal MCP token' }),
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not generate MCP token.', 'error');
        return;
      }
      setNewRawToken(String(data.token));
      await loadTokens();
      onNotice('New MCP token created. Copy it now — it is shown only once.');
    } catch {
      onNotice('Failed to mint token.', 'error');
    } finally {
      setMinting(false);
    }
  }

  async function handleRevoke(id: number) {
    try {
      const res = await authFetch(`/api/tokens/${id}`, { method: 'DELETE' });
      if (res.ok) {
        await loadTokens();
        onNotice('Token revoked.');
      }
    } catch {
      onNotice('Could not revoke token.', 'error');
    }
  }

  async function copyToken(text: string) {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  const mcpEndpoint =
    typeof window !== 'undefined' ? `${window.location.origin}/mcp` : 'https://YOUR_APP_URL/mcp';

  return (
    <div className="mx-auto max-w-4xl space-y-8 px-6 py-8">
      <div className="border-b border-[#E5E2DC] pb-5">
        <h1 className="text-3xl font-medium tracking-tight text-[#171614]">Profile & MCP Access</h1>
        <p className="mt-1 text-sm text-[#5C5852]">
          Your default diet and allergens apply to personal orders and external MCP clients. You can
          adjust them directly inside Genie, switch browse filters freely in Explore, and set
          separate preferences for each guest in Group Orders.
        </p>
      </div>

      <form onSubmit={handleSaveProfile} className="rounded-xl border border-[#E5E2DC] bg-white p-6">
        <h2 className="text-xl font-medium text-[#171614]">Dining Safety Profile</h2>
        <div className="mt-5 grid grid-cols-1 gap-5 sm:grid-cols-2">
          <label className="block text-sm">
            <span className="font-medium text-[#171614]">Display Name</span>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className="mt-1.5 w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-[#171614] outline-none focus:border-[#0F5132]"
            />
          </label>

          <label className="block text-sm">
            <span className="font-medium text-[#171614]">City</span>
            <select
              value={city}
              onChange={(e) => setCity(e.target.value)}
              className="mt-1.5 w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-[#171614] outline-none focus:border-[#0F5132]"
            >
              {CITIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-sm sm:col-span-2">
            <span className="font-medium text-[#171614]">Delivery Address</span>
            <input
              type="text"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              className="mt-1.5 w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-[#171614] outline-none focus:border-[#0F5132]"
            />
            <span className="mt-1 block text-xs text-[#5C5852]">
              No AI tool can edit this address. Changing your city resets coordinates to that city&apos;s
              restaurant centroid for ETA math.
            </span>
          </label>

          <label className="block text-sm">
            <span className="font-medium text-[#171614]">Diet</span>
            <select
              value={diet}
              onChange={(e) => setDiet(e.target.value as DietType)}
              className="mt-1.5 w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-[#171614] outline-none focus:border-[#0F5132]"
            >
              <option value="veg">Vegetarian (veg only)</option>
              <option value="jain">Jain (jain_friendly &amp; veg)</option>
              <option value="eggetarian">Eggetarian (veg &amp; egg)</option>
              <option value="nonveg">Non-Vegetarian</option>
            </select>
          </label>

          <label className="block text-sm">
            <span className="font-medium text-[#171614]">
              Default Budget (₹ {budgetIncludesGst ? 'incl. GST' : 'excl. GST'})
            </span>
            <input
              type="number"
              min={50}
              max={50000}
              value={defaultBudget}
              onChange={(e) => setDefaultBudget(e.target.value)}
              className="mt-1.5 w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 font-mono text-[#171614] tabular-nums outline-none focus:border-[#0F5132]"
            />
          </label>

          <label className="block text-sm sm:col-span-2">
            <span className="font-medium text-[#171614]">Budget GST Calculation</span>
            <select
              value={budgetIncludesGst ? 'incl' : 'excl'}
              onChange={(e) => setBudgetIncludesGst(e.target.value === 'incl')}
              className="mt-1.5 w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-[#171614] outline-none focus:border-[#0F5132]"
            >
              <option value="incl">Including GST (compare against grand total)</option>
              <option value="excl">Excluding GST (compare against subtotal before GST)</option>
            </select>
            <span className="mt-1 block text-xs text-[#5C5852]">
              The ₹2,000 second-confirmation safety gate always checks the grand total including GST.
            </span>
          </label>
        </div>

        <div className="mt-5">
          <div className="text-sm font-medium text-[#171614]">Allergens to Exclude</div>
          <p className="mt-0.5 text-xs text-[#5C5852]">
            These 7 canonical allergens match the dataset. Kitchen cross-contact is not covered.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {CANONICAL_ALLERGENS.map((item) => {
              const checked = allergens.includes(item);
              return (
                <button
                  key={item}
                  type="button"
                  onClick={() => toggleAllergen(item)}
                  className={`rounded-lg border px-3 py-1.5 text-xs font-medium capitalize transition ${
                    checked
                      ? 'border-[#B91C1C] bg-[#FEF2F2] text-[#B91C1C]'
                      : 'border-[#E5E2DC] bg-[#F8F7F4] text-[#5C5852] hover:bg-[#F1EFEA]'
                  }`}
                >
                  {item.replace('_', ' ')}
                </button>
              );
            })}
          </div>
        </div>

        <div className="mt-6 flex justify-end">
          <button
            type="submit"
            disabled={saving}
            className="rounded-lg bg-[#0F5132] px-5 py-2.5 text-sm font-medium text-white transition hover:bg-[#0B3D25] disabled:opacity-60"
          >
            {saving ? 'Saving…' : 'Save Profile'}
          </button>
        </div>
      </form>

      <section className="rounded-xl border border-[#E5E2DC] bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-xl font-medium text-[#171614]">Remote MCP Tokens</h2>
            <p className="mt-1 text-sm text-[#5C5852]">
              Connect Claude Desktop, Cursor, or MCP Inspector directly to{' '}
              <span className="font-mono text-xs text-[#171614]">{mcpEndpoint}</span> with a Bearer
              token scoped to your profile.
            </p>
          </div>
        </div>

        <div className="mt-5 flex flex-col gap-3 sm:flex-row">
          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Token label (e.g. MCP Inspector)"
            className="flex-1 rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-sm text-[#171614] outline-none focus:border-[#0F5132]"
          />
          <button
            type="button"
            disabled={minting}
            onClick={handleGenerateToken}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white transition hover:bg-[#0B3D25] disabled:opacity-60"
          >
            <KeyRound className="h-4 w-4" />
            {minting ? 'Generating…' : 'Generate MCP token'}
          </button>
        </div>

        {newRawToken && (
          <div className="mt-4 rounded-lg border border-[#0F5132]/30 bg-[#F0F7F3] p-4">
            <div className="text-xs font-medium text-[#0F5132]">
              Copy your bearer token now — only its SHA-256 hash is stored on the server.
            </div>
            <div className="mt-2 flex items-center gap-2">
              <code className="flex-1 overflow-x-auto rounded bg-white px-3 py-2 font-mono text-xs text-[#171614]">
                {newRawToken}
              </code>
              <button
                type="button"
                onClick={() => copyToken(newRawToken)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E2DC] bg-white px-3 py-2 text-xs font-medium text-[#171614] hover:bg-[#F8F7F4]"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-[#0F5132]" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>
        )}

        <div className="mt-6 divide-y divide-[#E5E2DC] border-t border-[#E5E2DC]">
          {tokens.length === 0 ? (
            <p className="py-4 text-sm text-[#5C5852]">No personal MCP tokens generated yet.</p>
          ) : (
            tokens.map((t) => (
              <div key={t.id} className="flex items-center justify-between gap-4 py-3 text-sm">
                <div>
                  <div className="font-medium text-[#171614]">{t.label}</div>
                  <div className="font-mono text-xs text-[#5C5852] tabular-nums">
                    {t.tokenPrefix}… · Expires {new Date(t.expiresAt).toLocaleDateString()}
                    {t.revokedAt ? ' · Revoked' : ''}
                  </div>
                </div>
                {!t.revokedAt && (
                  <button
                    type="button"
                    onClick={() => handleRevoke(t.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-[#E5E2DC] px-2.5 py-1.5 text-xs text-[#B91C1C] hover:bg-[#FEF2F2]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Revoke
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}

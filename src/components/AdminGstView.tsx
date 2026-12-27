import { useEffect, useState } from 'react';
import { ShieldAlert, UserPlus } from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';

interface AdminUserRow {
  id: number;
  email: string;
  displayName: string;
  role: 'user' | 'admin';
  city: string;
}

interface AdminGstViewProps {
  gstRate: number;
  currentUserEmail: string;
  onGstUpdated: (newRate: number) => void;
  onNotice: (message: string, tone?: 'info' | 'error') => void;
}

type AiProviderId = 'gemini' | 'anthropic' | 'openrouter';

interface ModelCatalogEntry {
  id: string;
  label: string;
  provider: AiProviderId;
  modelName: string;
  envVar: string;
}

interface ProviderCatalogGroup {
  id: AiProviderId;
  label: string;
  envVar: string;
  models: ModelCatalogEntry[];
}

const FALLBACK_CATALOG: ProviderCatalogGroup[] = [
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
];

function isKeySetForProvider(
  provider: AiProviderId,
  keys?: { geminiConfigured: boolean; anthropicConfigured: boolean; openRouterConfigured: boolean }
): boolean {
  if (!keys) return false;
  if (provider === 'anthropic') return keys.anthropicConfigured;
  if (provider === 'openrouter') return keys.openRouterConfigured;
  return keys.geminiConfigured;
}

export function AdminGstView({
  gstRate,
  currentUserEmail,
  onGstUpdated,
  onNotice,
}: AdminGstViewProps) {
  const [rateInput, setRateInput] = useState(String(gstRate));
  const [savingGst, setSavingGst] = useState(false);

  const [highValueInput, setHighValueInput] = useState('2000');
  const [deliveryFeeInput, setDeliveryFeeInput] = useState('0');
  const [travelSpeedInput, setTravelSpeedInput] = useState('3');
  const [savingCommerce, setSavingCommerce] = useState(false);

  const [catalog, setCatalog] = useState<ProviderCatalogGroup[]>(FALLBACK_CATALOG);
  const [selectedProvider, setSelectedProvider] = useState<AiProviderId>('gemini');
  const [activeModel, setActiveModel] = useState('gemini-3.5-flash-lite');
  const [savingModel, setSavingModel] = useState(false);
  const [meta, setMeta] = useState<{
    highValueThresholdInr: number;
    deliveryFeeInr: number;
    enforceOpenHours: boolean;
    minutesPerKm: number;
    providerKeys: {
      geminiConfigured: boolean;
      anthropicConfigured: boolean;
      openRouterConfigured: boolean;
    };
  } | null>(null);

  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [newAdminEmail, setNewAdminEmail] = useState('');
  const [savingRole, setSavingRole] = useState(false);

  useEffect(() => {
    setRateInput(String(gstRate));
  }, [gstRate]);

  useEffect(() => {
    void loadSettings();
    void loadUsers();
  }, []);

  async function loadSettings() {
    try {
      const res = await authFetch('/api/admin/settings');
      if (!res.ok) return;
      const data = await res.json();
      const loadedCatalog =
        Array.isArray(data.modelCatalog) && data.modelCatalog.length > 0
          ? (data.modelCatalog as ProviderCatalogGroup[])
          : FALLBACK_CATALOG;
      setCatalog(loadedCatalog);
      const nextModel = String(data.modelName ?? 'gemini-3.5-flash-lite');
      const nextProvider =
        (data.activeProvider as AiProviderId | undefined) ??
        loadedCatalog.find((g) => g.models.some((m) => m.id === nextModel))?.id ??
        'gemini';
      setSelectedProvider(nextProvider);
      setActiveModel(nextModel);
      const nextThreshold = Number(data.highValueThresholdInr ?? 2000);
      const nextFee = Number(data.deliveryFeeInr ?? 0);
      const nextSpeed = Number(data.minutesPerKm ?? 3);
      setHighValueInput(String(nextThreshold));
      setDeliveryFeeInput(String(nextFee));
      setTravelSpeedInput(String(nextSpeed));
      setMeta({
        highValueThresholdInr: nextThreshold,
        deliveryFeeInr: nextFee,
        enforceOpenHours: Boolean(data.enforceOpenHours),
        minutesPerKm: nextSpeed,
        providerKeys: data.providerKeys ?? {
          geminiConfigured: false,
          anthropicConfigured: false,
          openRouterConfigured: false,
        },
      });
    } catch {
      // silent
    }
  }

  async function loadUsers() {
    try {
      const res = await authFetch('/api/admin/users');
      if (!res.ok) return;
      const data = await res.json();
      setUsers((data.users ?? []) as AdminUserRow[]);
    } catch {
      // silent
    }
  }

  async function handleSaveGst(e: React.FormEvent) {
    e.preventDefault();
    const numeric = Number(rateInput);
    if (!Number.isFinite(numeric) || numeric < 0 || numeric > 18) {
      onNotice('GST rate must be between 0% and 18%.', 'error');
      return;
    }
    setSavingGst(true);
    try {
      const res = await authFetch('/api/admin/settings/gst', {
        method: 'PATCH',
        body: JSON.stringify({ gstRate: numeric }),
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not update GST rate.', 'error');
        return;
      }
      onGstUpdated(Number(data.gstRate));
      onNotice(
        `GST updated to ${data.gstRate}%. Cancelled ${data.cancelledPreviews ?? 0} pending preview(s).`
      );
    } catch {
      onNotice('Could not reach admin endpoint.', 'error');
    } finally {
      setSavingGst(false);
    }
  }

  async function handleSaveCommerce(e: React.FormEvent) {
    e.preventDefault();
    const threshold = Number(highValueInput);
    const fee = Number(deliveryFeeInput);
    const speed = Number(travelSpeedInput);
    if (!Number.isFinite(threshold) || threshold < 100 || threshold > 100000) {
      onNotice('High-value gate must be between ₹100 and ₹1,00,000.', 'error');
      return;
    }
    if (!Number.isFinite(fee) || fee < 0 || fee > 500) {
      onNotice('Delivery fee must be between ₹0 and ₹500.', 'error');
      return;
    }
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 20) {
      onNotice('Travel speed must be between 0.5 and 20 min/km.', 'error');
      return;
    }
    setSavingCommerce(true);
    try {
      const res = await authFetch('/api/admin/settings/commerce', {
        method: 'PATCH',
        body: JSON.stringify({
          highValueThresholdInr: threshold,
          deliveryFeeInr: fee,
          minutesPerKm: speed,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not save order settings.', 'error');
        return;
      }
      setHighValueInput(String(data.highValueThresholdInr));
      setDeliveryFeeInput(String(data.deliveryFeeInr));
      setTravelSpeedInput(String(data.minutesPerKm));
      setMeta((prev) =>
        prev
          ? {
              ...prev,
              highValueThresholdInr: Number(data.highValueThresholdInr),
              deliveryFeeInr: Number(data.deliveryFeeInr),
              minutesPerKm: Number(data.minutesPerKm),
            }
          : prev
      );
      onNotice(
        `Saved order settings (gate ₹${data.highValueThresholdInr}, delivery ₹${data.deliveryFeeInr}, ${data.minutesPerKm} min/km).`
      );
    } catch {
      onNotice('Could not reach admin endpoint.', 'error');
    } finally {
      setSavingCommerce(false);
    }
  }

  function handleProviderChange(nextProvider: AiProviderId) {
    setSelectedProvider(nextProvider);
    const group = catalog.find((g) => g.id === nextProvider);
    if (group && group.models.length > 0 && !group.models.some((m) => m.id === activeModel)) {
      setActiveModel(group.models[0].id);
    }
  }

  async function handleSaveModel() {
    setSavingModel(true);
    try {
      const res = await authFetch('/api/admin/settings/model', {
        method: 'PATCH',
        body: JSON.stringify({ modelId: activeModel }),
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not update model.', 'error');
        return;
      }
      setActiveModel(String(data.modelName));
      if (data.provider) setSelectedProvider(data.provider as AiProviderId);
      if (data.warning) {
        onNotice(`Saved ${data.modelName}. ${data.warning}`, 'error');
      } else {
        onNotice(`Active model switched to ${data.modelName}.`);
      }
    } catch {
      onNotice('Failed to update model.', 'error');
    } finally {
      setSavingModel(false);
    }
  }

  const activeGroup = catalog.find((g) => g.id === selectedProvider) ?? catalog[0];
  const selectedKeyConfigured = isKeySetForProvider(selectedProvider, meta?.providerKeys);

  async function handleGrantAdmin(e: React.FormEvent) {
    e.preventDefault();
    const email = newAdminEmail.trim().toLowerCase();
    if (!email) return;
    setSavingRole(true);
    try {
      const res = await authFetch('/api/admin/users/role', {
        method: 'POST',
        body: JSON.stringify({ email, role: 'admin' }),
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not grant admin role.', 'error');
        return;
      }
      setNewAdminEmail('');
      await loadUsers();
      onNotice(`Admin access granted to ${email}.`);
    } catch {
      onNotice('Failed to update role.', 'error');
    } finally {
      setSavingRole(false);
    }
  }

  async function handleToggleRole(row: AdminUserRow) {
    const nextRole = row.role === 'admin' ? 'user' : 'admin';
    try {
      const res = await authFetch('/api/admin/users/role', {
        method: 'POST',
        body: JSON.stringify({ email: row.email, role: nextRole }),
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not update role.', 'error');
        return;
      }
      await loadUsers();
      onNotice(`${row.email} is now ${nextRole}.`);
    } catch {
      onNotice('Failed to update role.', 'error');
    }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6 px-6 py-8">
      <div className="border-b border-[#E5E2DC] pb-5">
        <h1 className="text-3xl font-medium tracking-tight text-[#171614]">Admin Console</h1>
        <p className="mt-1 text-sm text-[#5C5852]">
          Hidden from regular diners. Safety guardrails (prompt-injection isolation, allergen
          blocking, and the ₹2,000 cap) remain locked in server code.
        </p>
      </div>

      {/* GST Setting */}
      <form onSubmit={handleSaveGst} className="rounded-xl border border-[#E5E2DC] bg-white p-6">
        <h2 className="text-lg font-medium text-[#171614]">GST Rate</h2>
        <label className="mt-3 block text-sm">
          <div className="flex items-center gap-3">
            <input
              type="number"
              min={0}
              max={18}
              step={0.5}
              value={rateInput}
              onChange={(e) => setRateInput(e.target.value)}
              className="w-32 rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 font-mono text-base text-[#171614] tabular-nums outline-none focus:border-[#0F5132]"
            />
            <span className="font-mono text-sm text-[#5C5852]">%</span>
            <button
              type="submit"
              disabled={savingGst}
              className="ml-auto rounded-lg bg-[#0F5132] px-5 py-2 text-sm font-medium text-white transition hover:bg-[#0B3D25] disabled:opacity-60"
            >
              {savingGst ? 'Updating…' : 'Save GST Rate'}
            </button>
          </div>
        </label>

        <div className="mt-4 flex items-start gap-2.5 rounded-lg bg-[#FFFBEB] p-3.5 text-xs text-[#92400E]">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[#B45309]" />
          <div>
            Saving a new GST rate immediately invalidates all pending order previews. Use 5% for
            typical food delivery, or 0% for automated tests assuming zero tax.
          </div>
        </div>
      </form>

      {/* AI Model Selector & Masked Key Status */}
      <section className="rounded-xl border border-[#E5E2DC] bg-white p-6">
        <h2 className="text-lg font-medium text-[#171614]">AI Model &amp; Server Key Status</h2>
        <p className="mt-1 text-xs text-[#5C5852]">
          API keys live in your server <code className="font-mono text-[#171614]">.env</code> file
          (or your AI Studio workspace Secrets panel, outside this app) and are never displayed or
          edited in the browser.
        </p>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-[180px_1fr_auto] sm:items-end">
          <label className="block text-xs text-[#5C5852]">
            AI Provider
            <select
              value={selectedProvider}
              onChange={(e) => handleProviderChange(e.target.value as AiProviderId)}
              className="mt-1 w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-sm text-[#171614] outline-none focus:border-[#0F5132]"
            >
              {catalog.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-xs text-[#5C5852]">
            Model
            <select
              value={activeModel}
              onChange={(e) => setActiveModel(e.target.value)}
              className="mt-1 w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-sm text-[#171614] outline-none focus:border-[#0F5132]"
            >
              {activeGroup.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            disabled={savingModel}
            onClick={handleSaveModel}
            className="rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white transition hover:bg-[#0B3D25] disabled:opacity-60"
          >
            {savingModel ? 'Saving…' : 'Apply Model'}
          </button>
        </div>

        {meta && !selectedKeyConfigured && (
          <div className="mt-3 flex items-start gap-2 rounded-lg bg-[#FFFBEB] p-3 text-xs text-[#92400E]">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[#B45309]" />
            <div>
              <code className="font-mono font-medium">{activeGroup.envVar}</code> is not set yet.
              Add it to your server <code className="font-mono">.env</code> file or your AI Studio
              workspace Secrets panel (not an in-app tab) so Genie can reply with{' '}
              {activeGroup.label}.
            </div>
          </div>
        )}

        {meta && (
          <div className="mt-5 grid grid-cols-1 gap-3 border-t border-[#E5E2DC] pt-4 text-xs sm:grid-cols-3">
            {catalog.map((group) => {
              const configured = isKeySetForProvider(group.id, meta.providerKeys);
              return (
                <div
                  key={group.id}
                  className={`rounded-lg border p-3 ${
                    group.id === selectedProvider
                      ? 'border-[#0F5132]/40 bg-[#F2F7F4]'
                      : 'border-transparent bg-[#F8F7F4]'
                  }`}
                >
                  <div className="font-mono text-[#5C5852]">{group.envVar}</div>
                  <div
                    className={`mt-1 font-mono ${
                      configured ? 'text-[#0F5132]' : 'text-[#92400E]'
                    }`}
                  >
                    {configured ? '•••••••••••• Configured' : 'Not set — add in Secrets / .env'}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="mt-4 rounded-lg border border-[#E5E2DC] bg-[#FAF9F6] p-3 text-xs text-[#5C5852]">
          LLM API keys are server environment secrets and cannot be entered or stored from a browser
          form. Update them in your server <code className="font-mono text-[#171614]">.env</code> file
          or the AI Studio workspace Secrets panel.
        </div>
      </section>

      {/* Editable Order & Delivery Settings */}
      <form
        onSubmit={handleSaveCommerce}
        className="rounded-xl border border-[#E5E2DC] bg-white p-6"
      >
        <h2 className="text-lg font-medium text-[#171614]">Order &amp; Delivery Rules</h2>
        <p className="mt-1 text-xs text-[#5C5852]">
          Updates apply immediately to carts, order previews, checkout totals, and ETA estimates.
          Saving invalidates pending previews so diners never confirm an outdated total.
        </p>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
          <label className="block text-xs text-[#5C5852]">
            High-value gate (₹)
            <input
              type="number"
              min={100}
              max={100000}
              step={50}
              value={highValueInput}
              onChange={(e) => setHighValueInput(e.target.value)}
              className="mt-1 w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 font-mono text-sm text-[#171614] tabular-nums outline-none focus:border-[#0F5132]"
            />
          </label>

          <label className="block text-xs text-[#5C5852]">
            Delivery fee (₹)
            <input
              type="number"
              min={0}
              max={500}
              step={5}
              value={deliveryFeeInput}
              onChange={(e) => setDeliveryFeeInput(e.target.value)}
              className="mt-1 w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 font-mono text-sm text-[#171614] tabular-nums outline-none focus:border-[#0F5132]"
            />
          </label>

          <label className="block text-xs text-[#5C5852]">
            Travel speed (min/km)
            <input
              type="number"
              min={0.5}
              max={20}
              step={0.5}
              value={travelSpeedInput}
              onChange={(e) => setTravelSpeedInput(e.target.value)}
              className="mt-1 w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 font-mono text-sm text-[#171614] tabular-nums outline-none focus:border-[#0F5132]"
            />
          </label>
        </div>

        <div className="mt-4 flex justify-end">
          <button
            type="submit"
            disabled={savingCommerce}
            className="rounded-lg bg-[#0F5132] px-5 py-2 text-sm font-medium text-white transition hover:bg-[#0B3D25] disabled:opacity-60"
          >
            {savingCommerce ? 'Saving…' : 'Save Order Rules'}
          </button>
        </div>
      </form>

      {/* Admin Access Management */}
      <section className="rounded-xl border border-[#E5E2DC] bg-white p-6">
        <h2 className="text-lg font-medium text-[#171614]">Admin Access</h2>
        <p className="mt-1 text-xs text-[#5C5852]">
          Grant or revoke admin console access by email. New admins receive the Admin tab the next
          time they sign in with Google.
        </p>

        <form onSubmit={handleGrantAdmin} className="mt-4 flex flex-col gap-3 sm:flex-row">
          <input
            type="email"
            required
            value={newAdminEmail}
            onChange={(e) => setNewAdminEmail(e.target.value)}
            placeholder="teammate@example.com"
            className="flex-1 rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-sm text-[#171614] outline-none focus:border-[#0F5132]"
          />
          <button
            type="submit"
            disabled={savingRole}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white transition hover:bg-[#0B3D25] disabled:opacity-60"
          >
            <UserPlus className="h-4 w-4" />
            {savingRole ? 'Granting…' : 'Grant Admin'}
          </button>
        </form>

        <div className="mt-5 divide-y divide-[#E5E2DC] border-t border-[#E5E2DC]">
          {users.length === 0 ? (
            <p className="py-4 text-xs text-[#5C5852]">No user accounts found yet.</p>
          ) : (
            users.map((row) => {
              const isSelf = row.email.toLowerCase() === currentUserEmail.toLowerCase();
              return (
                <div key={row.id} className="flex items-center justify-between gap-4 py-3 text-sm">
                  <div className="min-w-0">
                    <div className="truncate font-medium text-[#171614]">
                      {row.email}{' '}
                      <span className="font-mono text-[11px] font-normal text-[#5C5852]">
                        · {row.role}
                      </span>
                    </div>
                    <div className="text-xs text-[#5C5852]">
                      {row.displayName} · {row.city}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={isSelf && row.role === 'admin'}
                    onClick={() => handleToggleRole(row)}
                    className="rounded-lg border border-[#E5E2DC] px-3 py-1.5 text-xs font-medium text-[#171614] hover:bg-[#F8F7F4] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {row.role === 'admin' ? 'Remove Admin' : 'Make Admin'}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}

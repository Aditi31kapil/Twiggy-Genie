import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  Mic,
  MicOff,
  Minus,
  Plus,
  RotateCcw,
  Send,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import {
  CANONICAL_ALLERGENS,
  type CartView,
  type ChatMessageView,
  type DietType,
  type GroupOrderView,
  type OrderView,
  type PreviewView,
  type SessionConstraintsView,
  type ToolTraceItem,
  type UserProfile,
} from '../types.ts';

function formatAllergenLabel(key: string): string {
  return key
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

interface GenieWorkspaceProps {
  user: UserProfile | null;
  cart: CartView | null;
  orders: OrderView[];
  gstRate: number;
  sessionId: string;
  onSessionChange: (newSessionId: string) => void;
  onCartUpdated: (cart: CartView) => void;
  onOrdersUpdated: () => void;
  onUserUpdated: (user: UserProfile) => void;
  onRequestSignIn: () => void;
  onNotice: (message: string, tone?: 'info' | 'error') => void;
}

const STARTER_PROMPTS = [
  'Order something spicy under ₹300 that arrives in 30 minutes, no peanuts',
  'I want prawn curry from Chennai',
  'Get me a light Jain lunch',
  'Teekha veg dinner under ₹350, bina dairy',
];

function useNowTick(enabled: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [enabled]);
  return now;
}

const STATUS_STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;

function sanitizeErrorText(raw: string, status?: number): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return status ? `Request failed (HTTP ${status}). Please try again.` : 'Unable to reach Genie right now.';
  }
  if (/<!doctype|<html|<head|<body|<\/[a-z]+>/i.test(trimmed)) {
    const codeMatch = trimmed.match(/(\b50[0-9]\b|\b502\b|\b504\b)/);
    const code = status ?? (codeMatch ? Number(codeMatch[1]) : undefined);
    return code
      ? `The server restarted or took too long (HTTP ${code}). Please try again in a moment.`
      : 'The server restarted or took too long. Please try again in a moment.';
  }
  try {
    const parsed = JSON.parse(trimmed) as { error?: { message?: string }; message?: string };
    if (parsed?.error?.message) return parsed.error.message;
    if (parsed?.message) return parsed.message;
  } catch {
    // Plain text message
  }
  return trimmed.slice(0, 300);
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let k = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      // Never show double asterisks; render cleanly in italic editorial serif without raw markers
      nodes.push(
        <span key={`b_${k++}`} className="font-serif italic text-[#0F5132]">
          {token.slice(2, -2)}
        </span>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={`c_${k++}`}
          className="rounded bg-[#EAE7E0] px-1 py-0.5 font-mono text-[12px] text-[#171614]"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em key={`i_${k++}`} className="font-serif italic text-[#0F5132]">
          {token.slice(1, -1)}
        </em>
      );
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function FormattedMessage({ content, isUser }: { content: string; isUser: boolean }) {
  if (isUser) {
    return <div className="whitespace-pre-wrap">{content}</div>;
  }
  const safe = sanitizeErrorText(content);
  const lines = safe.split('\n');
  return (
    <div className="space-y-1.5">
      {lines.map((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed) return <div key={idx} className="h-1" />;
        const cleaned = trimmed.replace(/^#{1,4}\s+/, '');
        if (/^[-*]\s+/.test(cleaned)) {
          return (
            <div key={idx} className="flex gap-2 pl-1">
              <span className="mt-0.5 text-[#5C5852]">•</span>
              <span className="flex-1">{renderInlineMarkdown(cleaned.replace(/^[-*]\s+/, ''))}</span>
            </div>
          );
        }
        return (
          <p key={idx} className="leading-relaxed">
            {renderInlineMarkdown(cleaned)}
          </p>
        );
      })}
    </div>
  );
}

export function GenieWorkspace({
  user,
  cart,
  orders,
  gstRate,
  sessionId,
  onSessionChange,
  onCartUpdated,
  onOrdersUpdated,
  onUserUpdated,
  onRequestSignIn,
  onNotice,
}: GenieWorkspaceProps) {
  const [messages, setMessages] = useState<ChatMessageView[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [statusNote, setStatusNote] = useState('');
  const [preview, setPreview] = useState<PreviewView | null>(null);
  const [groupPreview, setGroupPreview] = useState<GroupOrderView | null>(null);
  const [openGroups, setOpenGroups] = useState<GroupOrderView[]>([]);
  const [groupBusyKey, setGroupBusyKey] = useState<string | null>(null);
  const [groupConfirmBusy, setGroupConfirmBusy] = useState(false);
  const [groupHighValueAck, setGroupHighValueAck] = useState(false);
  const [constraints, setConstraints] = useState<SessionConstraintsView | null>(null);
  const [traceOpen, setTraceOpen] = useState(false);
  const [debugScores, setDebugScores] = useState(false);
  const [allTrace, setAllTrace] = useState<ToolTraceItem[]>([]);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [cartBusyId, setCartBusyId] = useState<string | null>(null);
  const [rightTab, setRightTab] = useState<'cart' | 'track' | 'history'>('cart');
  const [showCancelledHistory, setShowCancelledHistory] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [prefSaving, setPrefSaving] = useState(false);
  const [allergenMenuOpen, setAllergenMenuOpen] = useState(false);
  const allergenDropdownRef = useRef<HTMLDivElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);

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

  async function updateUserPreferences(patch: { diet?: DietType; allergens?: string[] }) {
    if (!user) {
      onRequestSignIn();
      return;
    }
    setPrefSaving(true);
    try {
      const res = await authFetch('/api/profile', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not update your preferences.', 'error');
        return;
      }
      onUserUpdated(data.user as UserProfile);
      const nextDiet = (data.user as UserProfile).diet;
      const nextAllergens = (data.user as UserProfile).allergens;
      onNotice(
        `Updated your diet (${nextDiet})${
          nextAllergens.length > 0 ? ` · excluding ${nextAllergens.map(formatAllergenLabel).join(', ')}` : ' · all listed allergens included'
        }.`
      );
    } catch {
      onNotice('Could not reach server to save preferences.', 'error');
    } finally {
      setPrefSaving(false);
    }
  }

  function handleToggleUserAllergen(allergen: string) {
    if (!user || prefSaving) return;
    const current = (user.allergens ?? []).map((a) => a.toLowerCase());
    const next = current.includes(allergen)
      ? current.filter((a) => a !== allergen)
      : [...current, allergen];
    void updateUserPreferences({ allergens: next });
  }

  useEffect(() => {
    return () => {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const now = useNowTick(Boolean(preview));

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages, preview, groupPreview, streaming]);

  useEffect(() => {
    if (!user || !sessionId) return;
    let active = true;
    authFetch(`/api/chat/sessions/${encodeURIComponent(sessionId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!active || !data) return;
        const loaded = (data.messages ?? []) as Array<{
          id: number;
          role: 'user' | 'assistant';
          content: string;
          toolTrace: ToolTraceItem[];
          previewConfirmationId?: string | null;
          orderId?: string | null;
        }>;
        setMessages(loaded);
        setAllTrace(loaded.flatMap((m) => m.toolTrace ?? []));
        setConstraints(data.session?.sessionConstraints ?? null);
        setPreview(data.preview ?? null);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [user?.id, sessionId]);

  useEffect(() => {
    if (!user) {
      setOpenGroups([]);
      return;
    }
    let active = true;
    authFetch('/api/group-orders')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!active || !data) return;
        const list = ((data.groupOrders ?? []) as GroupOrderView[]).filter(
          (g) => g.status === 'OPEN'
        );
        setOpenGroups(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [user?.id]);

  // Keep preview invalidation strictly in sync with cart hash & GST rate changes
  const previewState = useMemo(() => {
    if (!preview) return null;
    const expiresMs = new Date(preview.expiresAt).getTime();
    const secsLeft = Math.max(0, Math.floor((expiresMs - now) / 1000));
    const expired = preview.expired || secsLeft <= 0;
    const cartChanged =
      preview.cartChanged || (Boolean(cart?.cartHash) && cart?.version !== undefined && false);
    const gstChanged = preview.gstChanged || Math.abs(gstRate - preview.gstRate) > 0.001;
    const disabled = expired || preview.used || preview.invalidated || cartChanged || gstChanged;
    return { secsLeft, expired, cartChanged, gstChanged, disabled };
  }, [preview, now, cart, gstRate]);

  async function sendMessage(text: string) {
    const trimmed = text.trim();
    if (!trimmed || streaming) return;
    if (!user) {
      onRequestSignIn();
      return;
    }

    setInput('');
    setStreaming(true);
    setStatusNote('Checking constraints…');

    const userMsg: ChatMessageView = {
      id: `local_u_${Date.now()}`,
      role: 'user',
      content: trimmed,
      toolTrace: [],
    };
    const assistantId = `local_a_${Date.now()}`;
    const assistantMsg: ChatMessageView = {
      id: assistantId,
      role: 'assistant',
      content: '',
      toolTrace: [],
    };
    setMessages((prev) => [...prev, userMsg, assistantMsg]);

    try {
      const res = await authFetch('/api/chat/stream', {
        method: 'POST',
        body: JSON.stringify({ sessionId, message: trimmed }),
      });
      if (!res.ok || !res.body) {
        const errText = await res.text();
        throw new Error(sanitizeErrorText(errText, res.status));
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() ?? '';

        for (const block of blocks) {
          const eventLine = block.split('\n').find((l) => l.startsWith('event: '));
          const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
          if (!eventLine || !dataLine) continue;
          const eventName = eventLine.slice(7).trim();
          const payload = JSON.parse(dataLine.slice(6));

          if (eventName === 'status') {
            setStatusNote(payload.status ?? '');
          } else if (eventName === 'tool') {
            const entry = payload as ToolTraceItem;
            setAllTrace((prev) => [...prev, entry]);
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, toolTrace: [...m.toolTrace, entry] } : m
              )
            );
          } else if (eventName === 'token') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, content: m.content + (payload.delta ?? '') } : m
              )
            );
          } else if (eventName === 'preview') {
            setPreview(payload.preview ?? null);
          } else if (eventName === 'group_preview') {
            setGroupPreview((payload.groupOrder as GroupOrderView | null) ?? null);
            setGroupHighValueAck(false);
          } else if (eventName === 'group_order' && Array.isArray(payload.groupOrders)) {
            const list = (payload.groupOrders as GroupOrderView[]).filter(
              (g) => g.status === 'OPEN'
            );
            setOpenGroups(list);
          } else if (eventName === 'cart' && payload.cart) {
            onCartUpdated(payload.cart as CartView);
          } else if (eventName === 'order') {
            onOrdersUpdated();
          } else if (eventName === 'done') {
            if (payload.sessionId && payload.sessionId !== sessionId) {
              onSessionChange(String(payload.sessionId));
            }
            if (payload.sessionConstraints) {
              setConstraints(payload.sessionConstraints as SessionConstraintsView);
            }
            setStatusNote('');
          } else if (eventName === 'error') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? { ...m, content: payload.message ?? 'Something went wrong.' }
                  : m
              )
            );
          }
        }
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : 'Unable to reach Genie right now.';
      const msg = sanitizeErrorText(raw);
      setMessages((prev) =>
        prev.map((m) => (m.id === assistantId ? { ...m, content: msg } : m))
      );
      onNotice(msg, 'error');
    } finally {
      setStreaming(false);
      setStatusNote('');
      // Always resync cart and open group orders with PostgreSQL after each chat turn
      if (user) {
        authFetch('/api/cart')
          .then((r) => (r.ok ? r.json() : null))
          .then((fresh) => {
            if (fresh) onCartUpdated(fresh as CartView);
          })
          .catch(() => {});
        authFetch('/api/group-orders')
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (data) {
              setOpenGroups(
                ((data.groupOrders ?? []) as GroupOrderView[]).filter((g) => g.status === 'OPEN')
              );
            }
          })
          .catch(() => {});
      }
    }
  }

  async function handleCartStep(dishId: string, newQty: number) {
    if (!user) {
      onRequestSignIn();
      return;
    }
    setCartBusyId(dishId);
    try {
      const res = await authFetch('/api/cart/items', {
        method: 'POST',
        body: JSON.stringify({ dishId, quantity: Math.max(0, newQty), mode: 'set', sessionId }),
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not update cart.', 'error');
        return;
      }
      onCartUpdated(data as CartView);
      // Editing cart immediately invalidates any open preview card
      if (preview) {
        setPreview((prev) => (prev ? { ...prev, cartChanged: true, canConfirm: false } : null));
      }
    } catch {
      onNotice('Could not update cart.', 'error');
    } finally {
      setCartBusyId(null);
    }
  }

  async function handleManualPreview() {
    if (!user) {
      onRequestSignIn();
      return;
    }
    setConfirmBusy(true);
    try {
      const res = await authFetch('/api/orders/preview', {
        method: 'POST',
        body: JSON.stringify({ sessionId }),
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not preview order.', 'error');
        return;
      }
      setPreview(data as PreviewView);
    } catch {
      onNotice('Preview failed.', 'error');
    } finally {
      setConfirmBusy(false);
    }
  }

  async function handleConfirmOrder() {
    if (!preview || !user) return;
    setConfirmBusy(true);
    try {
      const highValueAck = Boolean(preview.awaitingHighValueConfirm);
      const res = await authFetch('/api/orders/confirm', {
        method: 'POST',
        body: JSON.stringify({
          confirmationId: preview.confirmationId,
          sessionId,
          highValueAck,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not confirm order.', 'error');
        setPreview((prev) => (prev ? { ...prev, invalidated: true, canConfirm: false } : null));
        return;
      }
      if (data.needsSecondConfirm) {
        setPreview((prev) => (prev ? { ...prev, awaitingHighValueConfirm: true } : null));
        onNotice(data.message ?? 'Order exceeds ₹2,000 — click Confirm Again to place.');
        return;
      }
      setPreview(null);
      const freshCart = await authFetch('/api/cart').then((r) => (r.ok ? r.json() : null));
      if (freshCart) onCartUpdated(freshCart as CartView);
      onOrdersUpdated();
      setRightTab('track');
      onNotice(`Order ${data.order?.orderId ?? ''} placed.`);
      setMessages((prev) => [
        ...prev,
        {
          id: `placed_${Date.now()}`,
          role: 'assistant',
          content: `Order ${data.order?.orderId ?? ''} is placed from ${data.order?.restaurantName ?? ''} for ${data.order?.formatted?.grandTotal ?? ''} (incl. ${data.order?.gstRate ?? gstRate}% GST). Estimated delivery in ${data.order?.etaMinutes ?? 0} min.`,
          orderId: data.order?.orderId,
          toolTrace: [],
        },
      ]);
    } catch {
      onNotice('Order confirmation failed.', 'error');
    } finally {
      setConfirmBusy(false);
    }
  }

  async function handleConfirmGroupOrder() {
    if (!groupPreview || !user) return;
    setGroupConfirmBusy(true);
    try {
      const res = await authFetch(
        `/api/group-orders/${encodeURIComponent(groupPreview.id)}/place`,
        {
          method: 'POST',
          body: JSON.stringify({ highValueAck: groupHighValueAck }),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409 && data?.error?.code === 'HIGH_VALUE_CONFIRM_REQUIRED') {
          setGroupHighValueAck(true);
          onNotice(data.error.message);
          return;
        }
        onNotice(data?.error?.message ?? 'Could not place group order.', 'error');
        return;
      }
      const orderIds: string[] = Array.isArray(data.orderIds)
        ? data.orderIds
        : data.orderId
          ? [String(data.orderId)]
          : [];
      setGroupPreview(null);
      setGroupHighValueAck(false);
      setOpenGroups((prev) => prev.filter((g) => g.id !== groupPreview.id));
      onOrdersUpdated();
      setRightTab('track');
      const idLabel = orderIds.join(', ');
      onNotice(`Group order placed (${idLabel}) for ${data.formatted?.grandTotal ?? ''}.`);
      setMessages((prev) => [
        ...prev,
        {
          id: `grp_placed_${Date.now()}`,
          role: 'assistant',
          content: `Group order ${groupPreview.id} is placed across ${data.restaurantCount ?? orderIds.length} restaurant${(data.restaurantCount ?? orderIds.length) === 1 ? '' : 's'} (${idLabel}) for ${data.formatted?.grandTotal ?? ''} incl. ${data.gstRate ?? gstRate}% GST. Track each delivery live in the Track tab.`,
          orderId: orderIds[0] ?? null,
          toolTrace: [],
        },
      ]);
    } catch {
      onNotice('Group order confirmation failed.', 'error');
    } finally {
      setGroupConfirmBusy(false);
    }
  }

  async function handleGroupItemStep(
    groupOrderId: string,
    guestId: number,
    dishId: string,
    newQty: number
  ) {
    const key = `${groupOrderId}:${guestId}:${dishId}`;
    setGroupBusyKey(key);
    try {
      const res = await authFetch(
        `/api/group-orders/${encodeURIComponent(groupOrderId)}/items`,
        {
          method: 'POST',
          body: JSON.stringify({ guestId, dishId, quantity: Math.max(0, newQty), mode: 'set' }),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not update group order item.', 'error');
        return;
      }
      const updated = data as GroupOrderView;
      setOpenGroups((prev) => prev.map((g) => (g.id === updated.id ? updated : g)));
      setGroupPreview((prev) => (prev && prev.id === updated.id ? updated : prev));
    } catch {
      onNotice('Could not update group order item.', 'error');
    } finally {
      setGroupBusyKey(null);
    }
  }

  async function handleCancelOpenGroup(groupOrderId: string) {
    try {
      const res = await authFetch(`/api/group-orders/${encodeURIComponent(groupOrderId)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        onNotice(data?.error?.message ?? 'Could not cancel group order.', 'error');
        return;
      }
      setOpenGroups((prev) => prev.filter((g) => g.id !== groupOrderId));
      setGroupPreview((prev) => (prev && prev.id === groupOrderId ? null : prev));
      onNotice('Group order cancelled.');
    } catch {
      onNotice('Could not cancel group order.', 'error');
    }
  }

  async function handleCancelOrder(orderId: string) {
    try {
      const res = await authFetch(`/api/orders/${encodeURIComponent(orderId)}/cancel`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) {
        onNotice(data?.error?.message ?? 'Could not cancel order.', 'error');
        return;
      }
      onOrdersUpdated();
      onNotice(`Order ${orderId} cancelled.`);
    } catch {
      onNotice('Cancel failed.', 'error');
    }
  }

  const activeOrders = useMemo(
    () => orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED'),
    [orders]
  );
  const deliveredOrders = useMemo(
    () => orders.filter((o) => o.status === 'DELIVERED'),
    [orders]
  );
  const cancelledOrders = useMemo(
    () => orders.filter((o) => o.status === 'CANCELLED'),
    [orders]
  );

  // Build real reorder suggestions from the user's non-cancelled past orders
  const suggestedReorders = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ label: string; prompt: string; meta: string }> = [];
    for (const o of orders) {
      if (o.status === 'CANCELLED') continue;
      for (const it of o.items) {
        if (seen.has(it.dishId)) continue;
        seen.add(it.dishId);
        out.push({
          label: it.name,
          prompt: `Order ${it.name} from ${o.restaurantName} again`,
          meta: `${o.restaurantName} · ₹${it.unitPriceInr}`,
        });
        if (out.length >= 4) return out;
      }
    }
    return out;
  }, [orders]);

  const activeConstraintLabels = useMemo(() => {
    if (!constraints) return [];
    const list: string[] = [];
    const inclGst = user?.budgetIncludesGst !== false;
    const profileAllergens = new Set((user?.allergens ?? []).map((a) => a.toLowerCase()));
    if (constraints.tightenDiet && constraints.tightenDiet !== user?.diet) {
      list.push(`Chat diet: ${constraints.tightenDiet}`);
    }
    const chatOnlyAllergens = (constraints.extraExcludeAllergens ?? []).filter(
      (a) => !profileAllergens.has(a.toLowerCase())
    );
    if (chatOnlyAllergens.length > 0) {
      list.push(`Chat allergen limit: ${chatOnlyAllergens.join(', ')}`);
    }
    if (constraints.maxPriceInr !== null) {
      list.push(`Max ₹${constraints.maxPriceInr} ${inclGst ? 'incl. GST' : 'excl. GST'}`);
    }
    if (constraints.maxEtaMin !== null) list.push(`≤ ${constraints.maxEtaMin} min`);
    if (constraints.cuisine) list.push(`Pref: ${constraints.cuisine}`);
    if (constraints.spice) list.push(`Spice pref: ${constraints.spice}`);
    return list;
  }, [constraints, user?.budgetIncludesGst, user?.allergens, user?.diet]);

  const hasClearablePrefs = activeConstraintLabels.length > 0;

  async function handleClearSessionPrefs() {
    if (!user) return;
    try {
      const res = await authFetch(
        `/api/chat/sessions/${encodeURIComponent(sessionId)}/clear-preference`,
        {
          method: 'POST',
          body: JSON.stringify({ field: 'all_prefs' }),
        }
      );
      if (res.ok) {
        const data = await res.json();
        setConstraints(data.sessionConstraints as SessionConstraintsView);
        onNotice('Cleared chat-only limits. Your saved Profile diet & allergens remain locked.');
      }
    } catch {
      onNotice('Could not clear chat limits.', 'error');
    }
  }

  function blobToBase64(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const base64 = result.includes(',') ? result.split(',')[1] : result;
        resolve(base64);
      };
      reader.onerror = () => reject(new Error('Could not read audio clip.'));
      reader.readAsDataURL(blob);
    });
  }

  async function handleToggleMic() {
    if (transcribing) return;
    if (!user) {
      onRequestSignIn();
      return;
    }

    // Stop active recording -> transcribe on server via Gemini
    if (listening && mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
      setListening(false);
      return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      onNotice('Microphone access is not available in this browser.', 'error');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      audioChunksRef.current = [];

      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : MediaRecorder.isTypeSupported('audio/mp4')
            ? 'audio/mp4'
            : '';

      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;
        const chunks = audioChunksRef.current;
        audioChunksRef.current = [];
        if (chunks.length === 0) return;

        const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size < 400) {
          onNotice('Recording was too short. Please try speaking again.', 'error');
          return;
        }

        setTranscribing(true);
        try {
          const audioBase64 = await blobToBase64(blob);
          const res = await authFetch('/api/voice/transcribe', {
            method: 'POST',
            body: JSON.stringify({
              audioBase64,
              mimeType: recorder.mimeType || 'audio/webm',
            }),
          });
          const data = await res.json();
          if (!res.ok) {
            onNotice(data?.error?.message ?? 'Could not transcribe audio.', 'error');
            return;
          }
          const text = String(data.text ?? '').trim();
          if (!text) {
            onNotice('No speech detected. Please try speaking a little closer to the mic.', 'error');
            return;
          }
          setInput((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
        } catch {
          onNotice('Could not reach transcription service. Please try again.', 'error');
        } finally {
          setTranscribing(false);
        }
      };

      recorder.start();
      setListening(true);
      onNotice('Listening… tap the mic button again when done.');
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        onNotice('Microphone permission denied. Allow microphone access in your browser/tab settings.', 'error');
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        onNotice('No microphone detected on this device.', 'error');
      } else {
        onNotice('Could not start microphone recording. Check browser mic permissions.', 'error');
      }
      setListening(false);
    }
  }

  function handleNewChat() {
    if (streaming) return;
    const freshId = `sess_${Math.random().toString(36).slice(2, 10)}`;
    setMessages([]);
    setAllTrace([]);
    setPreview(null);
    setGroupPreview(null);
    setGroupHighValueAck(false);
    setConstraints(null);
    onSessionChange(freshId);
  }

  return (
    <div className="mx-auto grid max-w-7xl grid-cols-1 gap-6 px-6 py-6 lg:grid-cols-12">
      {/* Main Conversational Column */}
      <div className="flex min-h-[calc(100vh-8rem)] flex-col rounded-xl border border-[#E5E2DC] bg-white lg:col-span-8">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E2DC] px-5 py-3.5">
          <div>
            <h1 className="text-lg font-medium text-[#171614]">Order with Genie</h1>
            <p className="text-xs text-[#5C5852]">
              {user
                ? `${user.city} · Budget ₹${user.defaultBudget} (${user.budgetIncludesGst === false ? 'excl. GST' : 'incl. GST'}) · GST ${gstRate}%`
                : 'Sign in with Google to order over remote MCP'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {messages.length > 0 && (
              <button
                type="button"
                disabled={streaming}
                onClick={handleNewChat}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E2DC] bg-white px-3 py-1.5 text-xs font-medium text-[#5C5852] transition hover:bg-[#F8F7F4] hover:text-[#171614] disabled:opacity-50"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                New Chat
              </button>
            )}
            <button
              type="button"
              onClick={() => setTraceOpen((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                traceOpen
                  ? 'border-[#0F5132] bg-[#F0F7F3] text-[#0F5132]'
                  : 'border-[#E5E2DC] bg-[#F8F7F4] text-[#5C5852] hover:bg-[#F1EFEA]'
              }`}
            >
              <Terminal className="h-3.5 w-3.5" />
              Tool Trace ({allTrace.length})
            </button>
          </div>
        </div>

        {/* Inline Diet & Allergens Controls (directly where you explore & order with Genie) */}
        {user && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E2DC] bg-[#FAF9F6] px-5 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-medium uppercase tracking-wider text-[#5C5852]">
                Your filters
              </span>
              <select
                value={user.diet}
                disabled={prefSaving || streaming}
                onChange={(e) => void updateUserPreferences({ diet: e.target.value as DietType })}
                aria-label="Your diet filter"
                className="rounded-lg border border-[#E5E2DC] bg-white px-2.5 py-1 text-xs font-medium text-[#171614] outline-none focus:border-[#0F5132] disabled:opacity-60"
              >
                <option value="veg">Veg only</option>
                <option value="jain">Jain</option>
                <option value="eggetarian">Eggetarian</option>
                <option value="nonveg">Non-Veg (all)</option>
              </select>

              <div ref={allergenDropdownRef} className="relative">
                <button
                  type="button"
                  disabled={prefSaving || streaming}
                  onClick={() => setAllergenMenuOpen((v) => !v)}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition disabled:opacity-60 ${
                    (user.allergens?.length ?? 0) > 0
                      ? 'border-[#0F5132] bg-[#F0F7F3] text-[#0F5132]'
                      : 'border-[#E5E2DC] bg-white text-[#171614] hover:bg-[#F8F7F4]'
                  }`}
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>
                    {(user.allergens?.length ?? 0) > 0
                      ? `Exclude: ${user.allergens.map(formatAllergenLabel).join(', ')}`
                      : 'Allergens: none excluded'}
                  </span>
                  <ChevronDown className="h-3.5 w-3.5 opacity-70" />
                </button>

                {allergenMenuOpen && (
                  <div className="absolute left-0 z-30 mt-2 w-64 rounded-xl border border-[#E5E2DC] bg-white p-3 shadow-lg">
                    <div className="mb-2 flex items-center justify-between border-b border-[#E5E2DC] pb-2">
                      <span className="text-xs font-medium uppercase tracking-wider text-[#5C5852]">
                        Exclude allergens
                      </span>
                      {(user.allergens?.length ?? 0) > 0 && (
                        <button
                          type="button"
                          disabled={prefSaving}
                          onClick={() => void updateUserPreferences({ allergens: [] })}
                          className="text-xs font-medium text-[#B91C1C] hover:underline"
                        >
                          Include all
                        </button>
                      )}
                    </div>
                    <div className="space-y-1">
                      {CANONICAL_ALLERGENS.map((allergen) => {
                        const checked = (user.allergens ?? [])
                          .map((a) => a.toLowerCase())
                          .includes(allergen);
                        return (
                          <label
                            key={allergen}
                            className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm text-[#171614] hover:bg-[#F8F7F4]"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={prefSaving}
                              onChange={() => handleToggleUserAllergen(allergen)}
                              className="h-4 w-4 rounded accent-[#0F5132]"
                            />
                            <span>{formatAllergenLabel(allergen)}</span>
                          </label>
                        );
                      })}
                    </div>
                    <p className="mt-2 border-t border-[#E5E2DC] pt-2 text-[11px] leading-snug text-[#5C5852]">
                      Updates your saved profile filter right here. Group order guests keep their
                      own diet &amp; allergies.
                    </p>
                  </div>
                )}
              </div>
            </div>
            <span className="text-[11px] text-[#5C5852]">
              {prefSaving ? 'Saving…' : 'Group guests use their own diet & allergies'}
            </span>
          </div>
        )}

        {activeConstraintLabels.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E2DC] bg-[#F8F7F4] px-5 py-2 text-xs text-[#5C5852]">
            <span>
              Active session limits:{' '}
              <span className="font-mono text-[#171614]">{activeConstraintLabels.join(' · ')}</span>
            </span>
            {hasClearablePrefs && (
              <button
                type="button"
                onClick={handleClearSessionPrefs}
                className="inline-flex items-center gap-1 rounded border border-[#E5E2DC] bg-white px-2 py-0.5 text-[11px] font-medium text-[#171614] hover:bg-[#F1EFEA]"
              >
                <X className="h-3 w-3" />
                Clear chat limit
              </button>
            )}
          </div>
        )}

        {/* Messages */}
        <div ref={scrollRef} className="flex-1 space-y-5 overflow-y-auto px-5 py-6">
          {messages.length === 0 ? (
            <div className="mx-auto max-w-lg py-10 text-center">
              <h2 className="text-3xl font-medium tracking-tight text-[#171614]">
                What are you craving today?
              </h2>
              <p className="mt-2 text-sm text-[#5C5852]">
                Genie connects to Twiggy&apos;s remote MCP server as a real client. Diet, allergen,
                GST, and consent rules are enforced in server code on every step.
              </p>
              <div className="mt-6 grid grid-cols-1 gap-2 sm:grid-cols-2">
                {STARTER_PROMPTS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => sendMessage(p)}
                    className="rounded-xl border border-[#E5E2DC] bg-[#F8F7F4] px-4 py-3 text-left text-xs leading-relaxed text-[#171614] transition hover:border-[#0F5132] hover:bg-white"
                  >
                    {p}
                  </button>
                ))}
              </div>

              {suggestedReorders.length > 0 && (
                <div className="mt-6 border-t border-[#E5E2DC] pt-5 text-left">
                  <div className="mb-2 text-xs font-medium uppercase tracking-wider text-[#5C5852]">
                    Suggested from your past orders
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {suggestedReorders.map((s) => (
                      <button
                        key={s.prompt}
                        type="button"
                        onClick={() => sendMessage(s.prompt)}
                        className="rounded-xl border border-[#0F5132]/25 bg-[#F0F7F3] px-3.5 py-2.5 text-left transition hover:border-[#0F5132] hover:bg-white"
                      >
                        <div className="text-xs font-medium text-[#171614]">{s.label}</div>
                        <div className="mt-0.5 font-serif text-[11px] italic text-[#0F5132]">
                          {s.meta}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            messages.map((msg) => (
              <div
                key={msg.id}
                className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
              >
                <div
                  className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed ${
                    msg.role === 'user'
                      ? 'bg-[#0F5132] text-white'
                      : 'border border-[#E5E2DC] bg-[#F8F7F4] text-[#171614]'
                  }`}
                >
                  {msg.content ? (
                    <FormattedMessage content={msg.content} isUser={msg.role === 'user'} />
                  ) : (
                    <div>{streaming ? statusNote || 'Thinking…' : ''}</div>
                  )}
                  {msg.toolTrace.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setTraceOpen(true)}
                      className="mt-2 inline-flex items-center gap-1 font-mono text-[11px] text-[#5C5852] underline-offset-2 hover:underline"
                    >
                      {msg.toolTrace.length} MCP call{msg.toolTrace.length === 1 ? '' : 's'}
                      <ChevronRight className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>
            ))
          )}

          {/* Inline Order Preview Card */}
          {preview && previewState && (
            <div className="rounded-xl border border-[#0F5132]/40 bg-[#F8F7F4] p-5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="text-xs font-medium uppercase tracking-wider text-[#0F5132]">
                    Order Preview · {preview.restaurantName}
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] text-[#5C5852] tabular-nums">
                    ID {preview.confirmationId} · ETA {preview.etaMinutes} min ·{' '}
                    {previewState.expired
                      ? 'Expired'
                      : `Expires in ${Math.floor(previewState.secsLeft / 60)}:${String(previewState.secsLeft % 60).padStart(2, '0')}`}
                  </div>
                </div>
                <ShieldCheck className="h-5 w-5 text-[#0F5132]" />
              </div>

              <div className="mt-4 divide-y divide-[#E5E2DC] border-y border-[#E5E2DC]">
                {(preview.items.length > 0 ? preview.items : cart?.items ?? []).map((item) => (
                  <div
                    key={item.dishId}
                    className="flex items-start justify-between gap-4 py-2.5 text-sm"
                  >
                    <div>
                      <div className="font-medium text-[#171614]">
                        {item.quantity} × {item.name}
                      </div>
                      <div className="text-xs text-[#5C5852]">
                        {item.listedAllergens.length > 0
                          ? `Listed allergens: ${item.listedAllergens.join(', ')}`
                          : 'No allergens listed (cross-contact not covered)'}
                      </div>
                      {item.acknowledgedWarnings && item.acknowledgedWarnings.length > 0 && (
                        <div className="mt-1 inline-flex items-start gap-1 rounded bg-[#FFFBEB] px-1.5 py-0.5 text-[11px] font-medium text-[#92400E]">
                          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-[#B45309]" />
                          <span>Agreed: {item.acknowledgedWarnings.join(' · ')}</span>
                        </div>
                      )}
                    </div>
                    <span className="font-mono text-sm tabular-nums text-[#171614]">
                      ₹{item.lineTotalInr}
                    </span>
                  </div>
                ))}
              </div>

              <div className="mt-3 space-y-1 text-sm">
                <div className="flex justify-between text-[#5C5852]">
                  <span>Subtotal</span>
                  <span className="font-mono tabular-nums">{preview.formatted.subtotal}</span>
                </div>
                <div className="flex justify-between text-[#5C5852]">
                  <span>GST ({preview.gstRate}%)</span>
                  <span className="font-mono tabular-nums">{preview.formatted.gst}</span>
                </div>
                {(preview.deliveryFeeInr ?? 0) > 0 && (
                  <div className="flex justify-between text-[#5C5852]">
                    <span>Delivery Fee</span>
                    <span className="font-mono tabular-nums">
                      {preview.formatted.deliveryFee ?? `₹${preview.deliveryFeeInr}`}
                    </span>
                  </div>
                )}
                <div className="flex justify-between border-t border-[#E5E2DC] pt-1.5 font-medium text-[#171614]">
                  <span>Grand Total</span>
                  <span className="font-mono tabular-nums">{preview.formatted.grandTotal}</span>
                </div>
              </div>

              <div className="mt-3 text-xs text-[#5C5852]">Deliver to: {preview.address}</div>

              {preview.requiresHighValueConfirm && (
                <div className="mt-3 flex items-start gap-2 rounded-lg bg-[#FFFBEB] p-3 text-xs text-[#92400E]">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#B45309]" />
                  <span>
                    {preview.awaitingHighValueConfirm
                      ? `Second confirmation required: this order is above ₹${(preview.highValueThresholdInr ?? 2000).toLocaleString('en-IN')}. Click Confirm Again to place it.`
                      : `This grand total exceeds ₹${(preview.highValueThresholdInr ?? 2000).toLocaleString('en-IN')} and requires a second explicit confirmation before placing.`}
                  </span>
                </div>
              )}

              {previewState.disabled && (
                <div className="mt-3 text-xs font-medium text-[#B91C1C]">
                  {previewState.expired
                    ? 'Preview expired — request a new preview to place this order.'
                    : previewState.cartChanged
                      ? 'Cart changed after preview — Confirm is disabled until you re-preview.'
                      : previewState.gstChanged
                        ? 'GST rate changed after preview — Confirm is disabled until you re-preview.'
                        : 'Preview is no longer valid — please re-preview.'}
                </div>
              )}

              <div className="mt-4 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  disabled={previewState.disabled || confirmBusy}
                  onClick={handleConfirmOrder}
                  className="rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white transition hover:bg-[#0B3D25] disabled:cursor-not-allowed disabled:bg-[#D6D2CA] disabled:text-[#5C5852]"
                >
                  {confirmBusy
                    ? 'Placing…'
                    : preview.awaitingHighValueConfirm
                      ? 'Confirm Again & Place Order'
                      : 'Confirm Order'}
                </button>
                <button
                  type="button"
                  onClick={() => setPreview(null)}
                  className="rounded-lg border border-[#E5E2DC] bg-white px-4 py-2 text-sm text-[#5C5852] hover:bg-[#F1EFEA]"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {/* Inline Multi-Restaurant Group Order Preview Card */}
          {groupPreview && groupPreview.status === 'OPEN' && (
            <div className="rounded-xl border border-[#0F5132]/40 bg-[#F8F7F4] p-5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="text-xs font-medium uppercase tracking-wider text-[#0F5132]">
                    Group Order Preview · {groupPreview.name}
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] text-[#5C5852] tabular-nums">
                    {groupPreview.id} · {groupPreview.restaurantCount} restaurant
                    {groupPreview.restaurantCount === 1 ? '' : 's'} · Max ETA{' '}
                    {groupPreview.etaMinutes} min
                  </div>
                </div>
                <ShieldCheck className="h-5 w-5 text-[#0F5132]" />
              </div>

              <div className="mt-4 space-y-3">
                {(groupPreview.restaurantGroups ?? []).map((rg) => (
                  <div
                    key={rg.restaurantId}
                    className="rounded-lg border border-[#E5E2DC] bg-white p-3"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs font-medium text-[#171614]">
                      <span>{rg.restaurantName}</span>
                      <span className="font-mono text-[#5C5852] tabular-nums">
                        ETA ~{rg.etaMinutes} min
                      </span>
                    </div>
                    <div className="mt-2 divide-y divide-[#E5E2DC]">
                      {rg.items.map((item) => (
                        <div
                          key={`${item.guestId}_${item.dishId}`}
                          className="flex items-start justify-between gap-3 py-1.5 text-xs"
                        >
                          <div>
                            <div className="font-medium text-[#171614]">
                              {item.quantity} × {item.name}{' '}
                              <span className="font-normal text-[#5C5852]">({item.guestName})</span>
                            </div>
                            <div className="text-[11px] text-[#5C5852]">
                              {item.listedAllergens.length > 0
                                ? `Listed allergens: ${item.listedAllergens.join(', ')}`
                                : 'No allergens listed (cross-contact not covered)'}
                            </div>
                            {item.conflictReason && (
                              <div className="mt-0.5 inline-flex items-center gap-1 text-[11px] text-[#B91C1C]">
                                <AlertTriangle className="h-3 w-3 shrink-0" />
                                {item.conflictReason}
                              </div>
                            )}
                          </div>
                          <span className="font-mono tabular-nums text-[#171614]">
                            ₹{item.lineTotalInr}
                          </span>
                        </div>
                      ))}
                    </div>
                    <div className="mt-2 flex justify-between border-t border-[#E5E2DC] pt-1.5 font-mono text-[11px] text-[#5C5852] tabular-nums">
                      <span>Subtotal {rg.formatted.subtotal} · GST {rg.formatted.gst}</span>
                      <span className="font-medium text-[#171614]">{rg.formatted.grandTotal}</span>
                    </div>
                  </div>
                ))}
              </div>

              <div className="mt-3 space-y-1 text-sm">
                <div className="flex justify-between text-[#5C5852]">
                  <span>Combined Subtotal</span>
                  <span className="font-mono tabular-nums">{groupPreview.formatted.subtotal}</span>
                </div>
                <div className="flex justify-between text-[#5C5852]">
                  <span>Combined GST ({groupPreview.gstRate}%)</span>
                  <span className="font-mono tabular-nums">{groupPreview.formatted.gst}</span>
                </div>
                <div className="flex justify-between border-t border-[#E5E2DC] pt-1.5 font-medium text-[#171614]">
                  <span>Combined Grand Total</span>
                  <span className="font-mono tabular-nums">{groupPreview.formatted.grandTotal}</span>
                </div>
              </div>

              {groupPreview.restaurantCount > 1 && (
                <p className="mt-2 text-xs text-[#5C5852]">
                  Confirming creates {groupPreview.restaurantCount} tracked orders (one per
                  restaurant) so each delivery can be tracked or cancelled separately.
                </p>
              )}

              {groupPreview.requiresHighValueConfirm && (
                <div className="mt-3 flex items-start gap-2 rounded-lg bg-[#FFFBEB] p-3 text-xs text-[#92400E]">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#B45309]" />
                  <span>
                    {groupHighValueAck
                      ? `Second confirmation required: combined total exceeds ₹${groupPreview.highValueThresholdInr.toLocaleString('en-IN')}. Click Confirm Again to place.`
                      : `Combined grand total exceeds ₹${groupPreview.highValueThresholdInr.toLocaleString('en-IN')} and requires a second explicit confirmation.`}
                  </span>
                </div>
              )}

              <div className="mt-4 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  disabled={
                    groupConfirmBusy ||
                    groupPreview.items.length === 0 ||
                    groupPreview.hasConflicts
                  }
                  onClick={handleConfirmGroupOrder}
                  className="rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white transition hover:bg-[#0B3D25] disabled:cursor-not-allowed disabled:bg-[#D6D2CA] disabled:text-[#5C5852]"
                >
                  {groupConfirmBusy
                    ? 'Placing…'
                    : groupHighValueAck
                      ? 'Confirm Again & Place Group Order'
                      : 'Confirm Group Order'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setGroupPreview(null);
                    setGroupHighValueAck(false);
                  }}
                  className="rounded-lg border border-[#E5E2DC] bg-white px-4 py-2 text-sm text-[#5C5852] hover:bg-[#F1EFEA]"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {/* Order tracking now lives in the right-rail Track tab so cancelled orders never linger in chat */}

          {statusNote && (
            <div className="text-xs text-[#5C5852]">{statusNote}</div>
          )}
        </div>

        {/* Composer */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void sendMessage(input);
          }}
          className="border-t border-[#E5E2DC] p-4"
        >
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              disabled={streaming}
              placeholder={
                listening
                  ? 'Listening… tap the mic button again to finish'
                  : transcribing
                    ? 'Transcribing your voice…'
                    : user
                      ? 'Ask in English or Hinglish — or tap the mic to dictate'
                      : 'Sign in with Google to start ordering…'
              }
              className="flex-1 rounded-xl border border-[#E5E2DC] bg-[#F8F7F4] px-4 py-3 text-sm text-[#171614] placeholder:text-[#8C867D] outline-none focus:border-[#0F5132]"
            />
            <button
              type="button"
              onClick={handleToggleMic}
              disabled={streaming || transcribing}
              title={listening ? 'Stop & transcribe' : transcribing ? 'Transcribing…' : 'Speak to type'}
              aria-label={listening ? 'Stop & transcribe' : transcribing ? 'Transcribing…' : 'Speak to type'}
              className={`inline-flex h-11 w-11 items-center justify-center rounded-xl border transition ${
                listening
                  ? 'animate-pulse border-[#B91C1C] bg-[#FEF2F2] text-[#B91C1C]'
                  : transcribing
                    ? 'border-[#0F5132] bg-[#F0F7F3] text-[#0F5132]'
                    : 'border-[#E5E2DC] bg-[#F8F7F4] text-[#171614] hover:bg-[#F1EFEA]'
              }`}
            >
              {transcribing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : listening ? (
                <MicOff className="h-4 w-4" />
              ) : (
                <Mic className="h-4 w-4" />
              )}
            </button>
            <button
              type="submit"
              disabled={streaming || !input.trim()}
              className="inline-flex h-11 w-11 items-center justify-center rounded-xl bg-[#0F5132] text-white transition hover:bg-[#0B3D25] disabled:bg-[#D6D2CA] disabled:text-[#5C5852]"
            >
              <Send className="h-4 w-4" />
            </button>
          </div>
        </form>
      </div>

      {/* Right Rail: Live Cart & Order History + Readable Tool Trace Drawer */}
      <div className="space-y-6 lg:col-span-4">
        <div className="rounded-xl border border-[#E5E2DC] bg-white p-5">
          {/* Tabs: Live Cart | Track | History */}
          <div className="flex items-center gap-1 border-b border-[#E5E2DC] pb-3">
            <button
              type="button"
              onClick={() => setRightTab('cart')}
              className={`flex-1 rounded-lg px-2 py-1.5 text-xs font-medium transition ${
                rightTab === 'cart'
                  ? 'bg-[#0F5132] text-white'
                  : 'text-[#5C5852] hover:bg-[#F8F7F4] hover:text-[#171614]'
              }`}
            >
              Live Cart
              {(() => {
                const count =
                  (cart?.items.length ?? 0) +
                  openGroups.reduce((s, g) => s + g.items.length, 0);
                return count > 0 ? ` (${count})` : '';
              })()}
            </button>
            <button
              type="button"
              onClick={() => {
                setRightTab('track');
                onOrdersUpdated();
              }}
              className={`flex-1 rounded-lg px-2 py-1.5 text-xs font-medium transition ${
                rightTab === 'track'
                  ? 'bg-[#0F5132] text-white'
                  : 'text-[#5C5852] hover:bg-[#F8F7F4] hover:text-[#171614]'
              }`}
            >
              Track{activeOrders.length > 0 ? ` (${activeOrders.length})` : ''}
            </button>
            <button
              type="button"
              onClick={() => {
                setRightTab('history');
                onOrdersUpdated();
              }}
              className={`flex-1 rounded-lg px-2 py-1.5 text-xs font-medium transition ${
                rightTab === 'history'
                  ? 'bg-[#0F5132] text-white'
                  : 'text-[#5C5852] hover:bg-[#F8F7F4] hover:text-[#171614]'
              }`}
            >
              History{deliveredOrders.length > 0 ? ` (${deliveredOrders.length})` : ''}
            </button>
          </div>

          {rightTab === 'cart' ? (
            <>
              {cart?.restaurantName && (
                <div className="mt-3 font-serif text-sm italic text-[#0F5132]">
                  {cart.restaurantName}
                </div>
              )}

              {(!cart || cart.items.length === 0) &&
              openGroups.filter((g) => g.items.length > 0).length === 0 ? (
                <div className="py-5 space-y-4">
                  <p className="text-sm text-[#5C5852]">
                    Your cart is empty. Add from Genie or Explore — multi-restaurant Group Orders
                    appear right here too.
                  </p>
                  {suggestedReorders.length > 0 && (
                    <div className="space-y-2 border-t border-[#E5E2DC] pt-3">
                      <div className="text-[11px] font-medium uppercase tracking-wider text-[#5C5852]">
                        Order again
                      </div>
                      {suggestedReorders.slice(0, 2).map((s) => (
                        <button
                          key={`cart_${s.prompt}`}
                          type="button"
                          onClick={() => sendMessage(s.prompt)}
                          className="w-full rounded-lg border border-[#E5E2DC] bg-[#F8F7F4] px-3 py-2 text-left transition hover:border-[#0F5132] hover:bg-white"
                        >
                          <div className="text-xs font-medium text-[#171614]">{s.label}</div>
                          <div className="font-serif text-[11px] italic text-[#0F5132]">{s.meta}</div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="mt-2 space-y-4">
                  {cart && cart.items.length > 0 && (
                    <>
                      <div className="divide-y divide-[#E5E2DC]">
                        {cart.items.map((item) => (
                          <div key={item.dishId} className="flex items-start justify-between gap-3 py-3">
                            <div className="min-w-0">
                              <div className="truncate text-sm font-medium text-[#171614]">{item.name}</div>
                              <div className="mt-0.5 text-xs text-[#5C5852]">
                                ₹{item.unitPriceInr} each
                                {item.listedAllergens.length > 0
                                  ? ` · ${item.listedAllergens.join(', ')}`
                                  : ''}
                              </div>
                              {item.acknowledgedWarnings && item.acknowledgedWarnings.length > 0 && (
                                <div className="mt-1 inline-flex items-center gap-1 rounded bg-[#FEF3C7] px-1.5 py-0.5 text-[10px] font-medium text-[#92400E]">
                                  <AlertTriangle className="h-3 w-3 shrink-0" />
                                  Agreed: {item.acknowledgedWarnings.join(' · ')}
                                </div>
                              )}
                            </div>

                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={cartBusyId === item.dishId}
                                onClick={() => handleCartStep(item.dishId, item.quantity - 1)}
                                className="inline-flex h-7 w-7 items-center justify-center rounded border border-[#E5E2DC] text-[#171614] hover:bg-[#F8F7F4]"
                                aria-label="Decrease quantity"
                              >
                                {item.quantity === 1 ? (
                                  <Trash2 className="h-3.5 w-3.5 text-[#B91C1C]" />
                                ) : (
                                  <Minus className="h-3.5 w-3.5" />
                                )}
                              </button>
                              <span className="w-6 text-center font-mono text-xs tabular-nums">
                                {item.quantity}
                              </span>
                              <button
                                type="button"
                                disabled={cartBusyId === item.dishId}
                                onClick={() => handleCartStep(item.dishId, item.quantity + 1)}
                                className="inline-flex h-7 w-7 items-center justify-center rounded border border-[#E5E2DC] text-[#171614] hover:bg-[#F8F7F4]"
                                aria-label="Increase quantity"
                              >
                                <Plus className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>

                      <div className="space-y-1.5 border-t border-[#E5E2DC] pt-3 text-sm">
                        <div className="flex justify-between text-[#5C5852]">
                          <span>Subtotal</span>
                          <span className="font-mono tabular-nums">{cart.formatted.subtotal}</span>
                        </div>
                        <div className="flex justify-between text-[#5C5852]">
                          <span>GST ({cart.gstRate}%)</span>
                          <span className="font-mono tabular-nums">{cart.formatted.gst}</span>
                        </div>
                        {(cart.deliveryFeeInr ?? 0) > 0 && (
                          <div className="flex justify-between text-[#5C5852]">
                            <span>Delivery Fee</span>
                            <span className="font-mono tabular-nums">
                              {cart.formatted.deliveryFee ?? `₹${cart.deliveryFeeInr}`}
                            </span>
                          </div>
                        )}
                        <div className="flex justify-between font-medium text-[#171614]">
                          <span>Grand Total</span>
                          <span className="font-mono tabular-nums">{cart.formatted.grandTotal}</span>
                        </div>
                        <div className="flex items-center gap-1 pt-1 font-mono text-xs text-[#5C5852] tabular-nums">
                          <Clock className="h-3.5 w-3.5" />
                          ETA ~{cart.etaMinutes} min · Delivery {cart.formatted.deliveryFee ?? '₹0'}
                        </div>
                      </div>

                      <button
                        type="button"
                        disabled={confirmBusy}
                        onClick={handleManualPreview}
                        className="w-full rounded-lg bg-[#0F5132] py-2.5 text-sm font-medium text-white transition hover:bg-[#0B3D25] disabled:opacity-60"
                      >
                        Preview Order
                      </button>
                    </>
                  )}

                  {/* Active Open Group Orders right inside Live Cart */}
                  {openGroups
                    .filter((g) => g.items.length > 0)
                    .map((grp) => (
                      <div
                        key={grp.id}
                        className="space-y-3 rounded-xl border border-[#0F5132]/30 bg-[#F6FAF7] p-3.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="text-[11px] font-medium uppercase tracking-wider text-[#0F5132]">
                              Group Order · {grp.name}
                            </div>
                            <div className="font-mono text-[10px] text-[#5C5852]">
                              {grp.id} · {grp.restaurantCount} restaurant
                              {grp.restaurantCount === 1 ? '' : 's'}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleCancelOpenGroup(grp.id)}
                            className="text-[11px] text-[#B91C1C] hover:underline"
                          >
                            Cancel
                          </button>
                        </div>

                        <div className="space-y-2.5">
                          {(grp.restaurantGroups ?? []).map((rg) => (
                            <div
                              key={rg.restaurantId}
                              className="rounded-lg border border-[#E5E2DC] bg-white p-2.5"
                            >
                              <div className="flex items-center justify-between gap-2 text-xs font-medium text-[#171614]">
                                <span className="truncate font-serif italic text-[#0F5132]">
                                  {rg.restaurantName}
                                </span>
                                <span className="shrink-0 font-mono text-[10px] text-[#5C5852] tabular-nums">
                                  ~{rg.etaMinutes}m
                                </span>
                              </div>
                              <div className="mt-1.5 divide-y divide-[#E5E2DC]">
                                {rg.items.map((it) => {
                                  const busy =
                                    groupBusyKey === `${grp.id}:${it.guestId}:${it.dishId}`;
                                  return (
                                    <div
                                      key={`${it.guestId}_${it.dishId}`}
                                      className="flex items-center justify-between gap-2 py-1.5 text-xs"
                                    >
                                      <div className="min-w-0">
                                        <div className="truncate font-medium text-[#171614]">
                                          {it.name}
                                        </div>
                                        <div className="text-[10px] text-[#5C5852]">
                                          {it.guestName} · ₹{it.unitPriceInr}
                                        </div>
                                      </div>
                                      <div className="flex shrink-0 items-center gap-1">
                                        <button
                                          type="button"
                                          disabled={busy}
                                          onClick={() =>
                                            handleGroupItemStep(
                                              grp.id,
                                              it.guestId,
                                              it.dishId,
                                              it.quantity - 1
                                            )
                                          }
                                          className="inline-flex h-6 w-6 items-center justify-center rounded border border-[#E5E2DC] bg-white text-[#171614]"
                                          aria-label="Decrease group item quantity"
                                        >
                                          {it.quantity === 1 ? (
                                            <Trash2 className="h-3 w-3 text-[#B91C1C]" />
                                          ) : (
                                            <Minus className="h-3 w-3" />
                                          )}
                                        </button>
                                        <span className="w-5 text-center font-mono text-[11px] tabular-nums">
                                          {it.quantity}
                                        </span>
                                        <button
                                          type="button"
                                          disabled={busy}
                                          onClick={() =>
                                            handleGroupItemStep(
                                              grp.id,
                                              it.guestId,
                                              it.dishId,
                                              it.quantity + 1
                                            )
                                          }
                                          className="inline-flex h-6 w-6 items-center justify-center rounded border border-[#E5E2DC] bg-white text-[#171614]"
                                          aria-label="Increase group item quantity"
                                        >
                                          <Plus className="h-3 w-3" />
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          ))}
                        </div>

                        <div className="space-y-1 border-t border-[#0F5132]/15 pt-2 text-xs">
                          <div className="flex justify-between text-[#5C5852]">
                            <span>Subtotal</span>
                            <span className="font-mono tabular-nums">{grp.formatted.subtotal}</span>
                          </div>
                          <div className="flex justify-between text-[#5C5852]">
                            <span>GST ({grp.gstRate}%)</span>
                            <span className="font-mono tabular-nums">{grp.formatted.gst}</span>
                          </div>
                          <div className="flex justify-between font-medium text-[#171614]">
                            <span>Total</span>
                            <span className="font-mono tabular-nums">
                              {grp.formatted.grandTotal}
                            </span>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() => {
                            setGroupPreview(grp);
                            setGroupHighValueAck(false);
                          }}
                          className="w-full rounded-lg bg-[#0F5132] py-2 text-xs font-medium text-white transition hover:bg-[#0B3D25]"
                        >
                          Preview &amp; Place Group Order
                        </button>
                      </div>
                    ))}
                </div>
              )}
            </>
          ) : rightTab === 'track' ? (
            <div className="mt-3 max-h-[460px] space-y-3 overflow-y-auto pr-1">
              {!user ? (
                <p className="py-6 text-sm text-[#5C5852]">
                  Sign in with Google to track active orders.
                </p>
              ) : activeOrders.length === 0 ? (
                <p className="py-6 text-sm text-[#5C5852]">
                  No active orders right now. Once you place an order, live status tracking will appear here.
                </p>
              ) : (
                activeOrders.map((ord) => (
                  <div
                    key={ord.orderId}
                    className="rounded-xl border border-[#0F5132]/30 bg-[#F0F7F3] p-4 text-xs"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-1.5">
                          <CheckCircle2 className="h-3.5 w-3.5 text-[#0F5132]" />
                          <span className="font-serif text-sm italic text-[#0F5132]">
                            {ord.restaurantName}
                          </span>
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-[#5C5852]">
                          {ord.orderId} · ETA ~{ord.etaMinutes} min
                        </div>
                      </div>
                      <span className="shrink-0 rounded bg-white px-2 py-0.5 font-mono text-[10px] font-medium text-[#0F5132]">
                        {ord.status.replace(/_/g, ' ')}
                      </span>
                    </div>

                    <div className="mt-3">
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-white">
                        <div
                          className="h-full bg-[#0F5132] transition-all duration-500"
                          style={{ width: `${ord.progressPct}%` }}
                        />
                      </div>
                      <div className="mt-1.5 flex justify-between font-mono text-[9px] text-[#5C5852]">
                        {STATUS_STEPS.map((st) => (
                          <span
                            key={st}
                            className={ord.status === st ? 'font-semibold text-[#171614]' : ''}
                          >
                            {st === 'OUT_FOR_DELIVERY' ? 'ON WAY' : st}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="mt-3 space-y-1 border-t border-[#0F5132]/15 pt-2 text-[#171614]">
                      {ord.items.map((it) => (
                        <div key={`trk_${ord.orderId}_${it.dishId}`}>
                          <div className="flex justify-between gap-2">
                            <span className="truncate">
                              {it.quantity} × {it.name}
                            </span>
                            <span className="shrink-0 font-mono text-[#5C5852] tabular-nums">
                              ₹{it.unitPriceInr * it.quantity}
                            </span>
                          </div>
                          {it.acknowledgedWarnings && it.acknowledgedWarnings.length > 0 && (
                            <div className="mt-0.5 inline-flex items-center gap-1 rounded bg-[#FEF3C7] px-1.5 py-0.5 text-[10px] font-medium text-[#92400E]">
                              <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                              You agreed: {it.acknowledgedWarnings.join(' · ')}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>

                    <div className="mt-2.5 flex items-center justify-between border-t border-[#0F5132]/15 pt-2">
                      <span className="font-mono text-xs font-medium text-[#171614] tabular-nums">
                        {ord.formatted.grandTotal} (GST {ord.gstRate}%)
                      </span>
                      {ord.canCancel && (
                        <button
                          type="button"
                          onClick={() => handleCancelOrder(ord.orderId)}
                          className="rounded border border-[#B91C1C]/40 bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#B91C1C] hover:bg-[#FEF2F2]"
                        >
                          Cancel Order
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          ) : (
            <div className="mt-3 max-h-[460px] space-y-3 overflow-y-auto pr-1">
              {!user ? (
                <p className="py-6 text-sm text-[#5C5852]">
                  Sign in with Google to see your past orders.
                </p>
              ) : deliveredOrders.length === 0 && cancelledOrders.length === 0 ? (
                <p className="py-6 text-sm text-[#5C5852]">
                  No completed orders yet.
                </p>
              ) : (
                <>
                  {deliveredOrders.length === 0 ? (
                    <p className="py-3 text-xs text-[#5C5852]">No delivered orders yet.</p>
                  ) : (
                    deliveredOrders.map((ord) => (
                      <div
                        key={ord.orderId}
                        className="rounded-xl border border-[#E5E2DC] bg-[#FAF9F6] p-3.5 text-xs"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="font-serif text-sm italic text-[#0F5132]">
                              {ord.restaurantName}
                            </div>
                            <div className="font-mono text-[10px] text-[#5C5852]">
                              {ord.orderId} ·{' '}
                              {new Date(ord.placedAt).toLocaleString('en-IN', {
                                day: 'numeric',
                                month: 'short',
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </div>
                          </div>
                          <span className="shrink-0 rounded bg-[#F0F7F3] px-2 py-0.5 font-mono text-[10px] font-medium text-[#0F5132]">
                            DELIVERED
                          </span>
                        </div>
                        <div className="mt-2 space-y-1 text-[#171614]">
                          {ord.items.map((it) => (
                            <div key={`${ord.orderId}_${it.dishId}`}>
                              <div className="flex justify-between gap-2">
                                <span className="truncate">
                                  {it.quantity} × {it.name}
                                </span>
                                <span className="shrink-0 font-mono text-[#5C5852] tabular-nums">
                                  ₹{it.unitPriceInr * it.quantity}
                                </span>
                              </div>
                              {it.acknowledgedWarnings && it.acknowledgedWarnings.length > 0 && (
                                <div className="mt-0.5 inline-flex items-center gap-1 rounded bg-[#FEF3C7] px-1.5 py-0.5 text-[10px] font-medium text-[#92400E]">
                                  <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                                  You agreed: {it.acknowledgedWarnings.join(' · ')}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                        <div className="mt-2 flex items-center justify-between border-t border-[#E5E2DC] pt-2">
                          <span className="font-mono text-xs font-medium text-[#171614] tabular-nums">
                            {ord.formatted.grandTotal} (GST {ord.gstRate}%)
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              sendMessage(`Order ${ord.items[0]?.name ?? 'my usual'} from ${ord.restaurantName} again`)
                            }
                            className="rounded border border-[#0F5132]/40 px-2 py-0.5 text-[11px] font-medium text-[#0F5132] hover:bg-white"
                          >
                            Reorder
                          </button>
                        </div>
                      </div>
                    ))
                  )}

                  {cancelledOrders.length > 0 && (
                    <div className="border-t border-[#E5E2DC] pt-2">
                      <button
                        type="button"
                        onClick={() => setShowCancelledHistory((v) => !v)}
                        className="text-[11px] font-medium text-[#5C5852] hover:text-[#171614]"
                      >
                        {showCancelledHistory ? 'Hide' : 'Show'} cancelled orders ({cancelledOrders.length})
                      </button>
                      {showCancelledHistory && (
                        <div className="mt-2 space-y-2">
                          {cancelledOrders.map((ord) => (
                            <div
                              key={ord.orderId}
                              className="rounded-lg border border-[#E5E2DC] bg-white p-3 text-xs opacity-75"
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div>
                                  <div className="font-serif text-sm italic text-[#5C5852]">
                                    {ord.restaurantName}
                                  </div>
                                  <div className="font-mono text-[10px] text-[#5C5852]">
                                    {ord.orderId} · {ord.formatted.grandTotal}
                                  </div>
                                </div>
                                <span className="rounded bg-[#FEF2F2] px-2 py-0.5 font-mono text-[10px] font-medium text-[#B91C1C]">
                                  CANCELLED
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {/* Readable Tool Trace Drawer */}
        {traceOpen && (
          <div className="rounded-xl border border-[#E5E2DC] bg-[#F1EFEA] p-4">
            <div className="flex items-center justify-between border-b border-[#E5E2DC] pb-2.5">
              <div className="text-xs font-medium uppercase tracking-wider text-[#171614]">
                MCP Tool Trace
              </div>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[#5C5852]">
                <input
                  type="checkbox"
                  checked={debugScores}
                  onChange={(e) => setDebugScores(e.target.checked)}
                  className="accent-[#0F5132]"
                />
                Debug scores
              </label>
            </div>

            <div className="mt-3 max-h-[360px] space-y-2.5 overflow-y-auto">
              {allTrace.length === 0 ? (
                <p className="text-xs text-[#5C5852]">No MCP tool calls yet in this session.</p>
              ) : (
                allTrace.map((t) => (
                  <div
                    key={t.id}
                    className="rounded-lg border border-[#E5E2DC] bg-white p-3 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-medium text-[#171614]">{t.toolName}</span>
                      <span
                        className={`font-mono text-[11px] tabular-nums ${
                          t.ok ? 'text-[#0F5132]' : 'text-[#B91C1C]'
                        }`}
                      >
                        {t.ok ? `${t.latencyMs}ms` : t.errorCode ?? 'ERROR'}
                      </span>
                    </div>
                    <div className="mt-1 font-mono text-[10px] text-[#5C5852] break-all">
                      {JSON.stringify(t.args)}
                    </div>
                    <div className={`mt-1.5 ${t.ok ? 'text-[#171614]' : 'text-[#B91C1C]'}`}>
                      {t.resultSummary}
                    </div>

                    {debugScores && t.rankingDebug && t.rankingDebug.length > 0 && (
                      <div className="mt-2 space-y-1 border-t border-[#E5E2DC] pt-2">
                        {t.rankingDebug.map((rd) => (
                          <div key={rd.dishId} className="text-[10px] text-[#5C5852]">
                            <div className="flex justify-between">
                              <span className="truncate">{rd.name}</span>
                              <span className="font-mono tabular-nums">
                                BM25 {rd.bm25Norm.toFixed(2)} · ★ {rd.ratingNorm.toFixed(2)}
                              </span>
                            </div>
                            <div className="mt-0.5 h-1 rounded bg-[#E5E2DC]">
                              <div
                                className="h-full rounded bg-[#0F5132]"
                                style={{ width: `${Math.round(rd.finalScore * 100)}%` }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

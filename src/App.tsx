import { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import { LogOut, ShieldCheck, ShoppingBag, User } from 'lucide-react';
import {
  auth,
  authFetch,
  getIdTokenOrNull,
  isFirebaseConfigured,
  logOut,
  signInWithGoogle,
} from './lib/firebase.ts';
import { GenieWorkspace } from './components/GenieWorkspace.tsx';
import { ExploreView } from './components/ExploreView.tsx';
import { GroupOrdersView } from './components/GroupOrdersView.tsx';
import { ProfileView } from './components/ProfileView.tsx';
import { AdminGstView } from './components/AdminGstView.tsx';
import type { CartView, OrderView, UserProfile } from './types.ts';

type Tab = 'genie' | 'explore' | 'groups' | 'profile' | 'admin';

export default function App() {
  const [fbUser, setFbUser] = useState<FirebaseUser | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [tab, setTab] = useState<Tab>('genie');
  const [gstRate, setGstRate] = useState<number>(5);
  const [cart, setCart] = useState<CartView | null>(null);
  const [orders, setOrders] = useState<OrderView[]>([]);
  const [sessionId, setSessionId] = useState<string>(() => {
    if (typeof window === 'undefined') return 'sess_default';
    return localStorage.getItem('twiggy_session_id') ?? `sess_${Math.random().toString(36).slice(2, 10)}`;
  });
  const [notice, setNotice] = useState<{ message: string; tone: 'info' | 'error' } | null>(null);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const profileMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    function handleOutsideClick(e: MouseEvent) {
      if (profileMenuRef.current && !profileMenuRef.current.contains(e.target as Node)) {
        setProfileMenuOpen(false);
      }
    }
    function handleEscape(e: KeyboardEvent) {
      if (e.key === 'Escape') setProfileMenuOpen(false);
    }
    if (profileMenuOpen) {
      document.addEventListener('mousedown', handleOutsideClick);
      document.addEventListener('keydown', handleEscape);
    }
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [profileMenuOpen]);

  const showNotice = useCallback((message: string, tone: 'info' | 'error' = 'info') => {
    setNotice({ message, tone });
    setTimeout(() => {
      setNotice((prev) => (prev?.message === message ? null : prev));
    }, 4500);
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem('twiggy_session_id', sessionId);
    }
  }, [sessionId]);

  useEffect(() => {
    fetch('/api/settings/public')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && typeof data.gstRate === 'number') {
          setGstRate(data.gstRate);
        }
      })
      .catch(() => {});
  }, []);

  const refreshOrders = useCallback(async () => {
    try {
      const res = await authFetch('/api/orders');
      if (res.ok) {
        const data = await res.json();
        setOrders((data.orders ?? []) as OrderView[]);
      }
    } catch {
      // silent
    }
  }, []);

  const loadAuthenticatedState = useCallback(async () => {
    try {
      const [meRes, cartRes, ordRes] = await Promise.all([
        authFetch('/api/me'),
        authFetch('/api/cart'),
        authFetch('/api/orders'),
      ]);
      if (meRes.ok) {
        const me = await meRes.json();
        setUser(me.user as UserProfile);
        if (typeof me.gstRate === 'number') setGstRate(me.gstRate);
      } else {
        const body = await meRes.json().catch(() => null);
        const msg =
          typeof body?.error === 'string'
            ? body.error
            : body?.error?.message ?? `Could not verify your session (HTTP ${meRes.status}).`;
        showNotice(msg, 'error');
      }
      if (cartRes.ok) {
        setCart((await cartRes.json()) as CartView);
      }
      if (ordRes.ok) {
        const o = await ordRes.json();
        setOrders((o.orders ?? []) as OrderView[]);
      }
    } catch (err) {
      console.error('Failed loading authenticated state:', err);
      showNotice('Could not load your account state. Please try signing in again.', 'error');
    }
  }, [showNotice]);

  useEffect(() => {
    if (!isFirebaseConfigured || !auth) {
      setAuthReady(true);
      return;
    }
    const unsub = onAuthStateChanged(auth, (current) => {
      setFbUser(current);
      setAuthReady(true);
      if (current) {
        void loadAuthenticatedState();
      } else {
        setUser(null);
        setCart(null);
        setOrders([]);
      }
    });
    return () => unsub();
  }, [loadAuthenticatedState]);

  // Live SSE polling for derived order status (no server timers!)
  useEffect(() => {
    if (!fbUser) return;
    let cancelled = false;
    let abortCtrl = new AbortController();

    async function connectStream() {
      const token = await getIdTokenOrNull();
      if (!token || cancelled) return;
      try {
        const res = await fetch('/api/orders/stream', {
          headers: { Authorization: `Bearer ${token}` },
          signal: abortCtrl.signal,
        });
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const blocks = buf.split('\n\n');
          buf = blocks.pop() ?? '';
          for (const b of blocks) {
            const dataLine = b.split('\n').find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            try {
              const payload = JSON.parse(dataLine.slice(6));
              if (Array.isArray(payload.orders)) {
                setOrders(payload.orders as OrderView[]);
              }
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // ignore abort
      }
    }

    void connectStream();
    return () => {
      cancelled = true;
      abortCtrl.abort();
    };
  }, [fbUser?.uid]);

  async function handleSignIn() {
    if (!isFirebaseConfigured) {
      showNotice(
        'Google Sign-In requires VITE_FIREBASE_* environment variables in Settings → Secrets (or your local .env file).',
        'error'
      );
      return;
    }
    try {
      await signInWithGoogle();
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : '';
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        showNotice('Sign-in popup was closed before completing.', 'info');
      } else if (code === 'auth/popup-blocked') {
        showNotice('Your browser blocked the sign-in popup. Please allow popups and try again.', 'error');
      } else if (code === 'auth/unauthorized-domain') {
        showNotice('This preview domain is not yet authorized in Firebase Auth.', 'error');
      } else {
        console.error('Google sign-in failed:', err);
        showNotice(code ? `Sign-in failed (${code}).` : 'Sign-in failed. Please try again.', 'error');
      }
    }
  }

  async function handleSignOut() {
    setProfileMenuOpen(false);
    await logOut();
    setTab('genie');
  }

  const cartCount = cart?.items.reduce((s, i) => s + i.quantity, 0) ?? 0;

  return (
    <div className="min-h-screen bg-[#F8F7F4] text-[#171614]">
      {/* 3-Zone Editorial Top Bar */}
      <header className="sticky top-0 z-30 border-b border-[#E5E2DC] bg-[#F8F7F4]/95 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-4 px-6">
          <button
            type="button"
            onClick={() => setTab('genie')}
            className="font-display text-xl font-medium tracking-tight text-[#171614]"
          >
            Twiggy Genie
          </button>

          <nav className="flex items-center gap-1 text-sm">
            {(
              [
                { id: 'genie', label: 'Genie' },
                { id: 'explore', label: 'Explore' },
                { id: 'groups', label: 'Group Orders' },
              ] as Array<{ id: Tab; label: string }>
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`rounded-lg px-3 py-1.5 transition ${
                  tab === item.id
                    ? 'bg-[#F1EFEA] font-medium text-[#0F5132]'
                    : 'text-[#5C5852] hover:text-[#171614]'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setTab('genie')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E2DC] bg-white px-3 py-1.5 text-xs font-medium text-[#171614] hover:bg-[#F1EFEA]"
            >
              <ShoppingBag className="h-3.5 w-3.5 text-[#0F5132]" />
              <span className="font-mono tabular-nums">{cartCount}</span>
            </button>

            {authReady && !user ? (
              <button
                type="button"
                onClick={handleSignIn}
                className="rounded-lg bg-[#0F5132] px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-[#0B3D25]"
              >
                Sign In
              </button>
            ) : user ? (
              <div ref={profileMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() => setProfileMenuOpen((v) => !v)}
                  aria-label="Open account menu"
                  aria-expanded={profileMenuOpen}
                  className={`flex h-9 w-9 items-center justify-center rounded-full border text-sm font-medium transition ${
                    profileMenuOpen || tab === 'profile' || tab === 'admin'
                      ? 'border-[#0F5132] bg-[#0F5132] text-white'
                      : 'border-[#E5E2DC] bg-white text-[#171614] hover:bg-[#F1EFEA]'
                  }`}
                >
                  {user.displayName?.trim()
                    ? user.displayName.trim().charAt(0).toUpperCase()
                    : <User className="h-4 w-4" />}
                </button>

                {profileMenuOpen && (
                  <div className="absolute right-0 z-40 mt-2 w-60 rounded-xl border border-[#E5E2DC] bg-white p-1.5 shadow-lg">
                    <div className="border-b border-[#E5E2DC] px-3 py-2.5">
                      <div className="truncate text-sm font-medium text-[#171614]">
                        {user.displayName}
                      </div>
                      <div className="truncate text-xs text-[#5C5852]">{user.email}</div>
                    </div>

                    <div className="py-1">
                      <button
                        type="button"
                        onClick={() => {
                          setTab('profile');
                          setProfileMenuOpen(false);
                        }}
                        className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition ${
                          tab === 'profile'
                            ? 'bg-[#F1EFEA] font-medium text-[#0F5132]'
                            : 'text-[#171614] hover:bg-[#F8F7F4]'
                        }`}
                      >
                        <User className="h-4 w-4 text-[#5C5852]" />
                        Profile
                      </button>

                      {user.isAdmin && (
                        <button
                          type="button"
                          onClick={() => {
                            setTab('admin');
                            setProfileMenuOpen(false);
                          }}
                          className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition ${
                            tab === 'admin'
                              ? 'bg-[#F1EFEA] font-medium text-[#0F5132]'
                              : 'text-[#171614] hover:bg-[#F8F7F4]'
                          }`}
                        >
                          <ShieldCheck className="h-4 w-4 text-[#0F5132]" />
                          Admin Console
                        </button>
                      )}
                    </div>

                    <div className="border-t border-[#E5E2DC] pt-1">
                      <button
                        type="button"
                        onClick={() => void handleSignOut()}
                        className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm font-medium text-[#B91C1C] transition hover:bg-[#FEF2F2]"
                      >
                        <LogOut className="h-4 w-4 text-[#B91C1C]" />
                        Log out
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </header>

      {notice && (
        <div
          className={`fixed bottom-5 right-5 z-50 max-w-sm rounded-xl border px-4 py-3 text-sm shadow-sm ${
            notice.tone === 'error'
              ? 'border-[#B91C1C]/30 bg-[#FEF2F2] text-[#B91C1C]'
              : 'border-[#0F5132]/30 bg-white text-[#171614]'
          }`}
        >
          {notice.message}
        </div>
      )}

      <main>
        {tab === 'genie' && (
          <GenieWorkspace
            user={user}
            cart={cart}
            orders={orders}
            gstRate={gstRate}
            sessionId={sessionId}
            onSessionChange={setSessionId}
            onCartUpdated={setCart}
            onOrdersUpdated={() => void refreshOrders()}
            onUserUpdated={setUser}
            onRequestSignIn={() => void handleSignIn()}
            onNotice={showNotice}
          />
        )}

        {tab === 'explore' && (
          <ExploreView
            user={user}
            gstRate={gstRate}
            onCartUpdated={setCart}
            onRequestSignIn={() => void handleSignIn()}
            onNotice={showNotice}
          />
        )}

        {tab === 'groups' && (
          <GroupOrdersView
            user={user}
            gstRate={gstRate}
            onOrdersUpdated={() => void refreshOrders()}
            onRequestSignIn={() => void handleSignIn()}
            onNotice={showNotice}
          />
        )}

        {tab === 'profile' &&
          (user ? (
            <ProfileView user={user} onUserUpdated={setUser} onNotice={showNotice} />
          ) : (
            <div className="mx-auto max-w-md px-6 py-16 text-center">
              <h2 className="text-2xl font-medium">Sign in to manage your profile</h2>
              <p className="mt-2 text-sm text-[#5C5852]">
                Save your city, diet, allergens, and mint personal Bearer tokens for Claude Desktop,
                Cursor, or MCP Inspector.
              </p>
              <button
                type="button"
                onClick={() => void handleSignIn()}
                className="mt-5 rounded-lg bg-[#0F5132] px-5 py-2.5 text-sm font-medium text-white hover:bg-[#0B3D25]"
              >
                Sign in with Google
              </button>
            </div>
          ))}

        {tab === 'admin' && user?.isAdmin && (
          <AdminGstView
            gstRate={gstRate}
            currentUserEmail={user.email}
            onGstUpdated={setGstRate}
            onNotice={showNotice}
          />
        )}
      </main>
    </div>
  );
}

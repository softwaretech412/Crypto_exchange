'use client';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { usePathname, useRouter } from 'next/navigation';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { io } from 'socket.io-client';
import { api, ApiError, getToken, type Me, refresh, setToken } from './api';

interface Session { me: Me | null; loading: boolean; live: boolean; can: (p: string) => boolean; reload: () => Promise<Me | null>; signOut: () => Promise<void> }
const Ctx = createContext<Session | null>(null);
export const useSession = () => useContext(Ctx)!;
const OPEN = ['/login', '/invite', '/recover', '/register'];

export function Providers({ wsOrigin, children }: { wsOrigin: string; children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { staleTime: 15_000, retry: (n, e) => n < 2 && !(e instanceof ApiError && e.status >= 400 && e.status < 500) } } }));
  return <QueryClientProvider client={client}><SessionProvider wsOrigin={wsOrigin}>{children}</SessionProvider></QueryClientProvider>;
}

function SessionProvider({ wsOrigin, children }: { wsOrigin: string; children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [live, setLive] = useState(false);
  const router = useRouter();
  const path = usePathname();
  const queries = useQueryClient();

  const reload = useCallback(async () => {
    try {
      if (!getToken()) await refresh();
      const m = await api<Me>('GET', '/auth/me');
      setMe(m);
      return m;
    } catch {
      setMe(null);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => { if (!loading && !me?.mfa && !OPEN.includes(path)) router.replace('/login'); }, [loading, me, path, router]);

  const ready = me?.mfa ?? false;
  useEffect(() => {
    if (!ready) return;
    // Events only say what changed. The data itself is read again through the API.
    const socket = io(wsOrigin, { path: '/ws', transports: ['websocket'], auth: (cb) => cb({ token: getToken() }), reconnectionDelay: 2000 });
    let timer: ReturnType<typeof setTimeout>;
    socket.on('ready', () => setLive(true));
    socket.on('disconnect', (why) => { setLive(false); if (why === 'io server disconnect') timer = setTimeout(() => void refresh().then(() => socket.connect(), () => setMe(null)), 2000); });
    for (const event of ['transaction', 'deposit']) socket.on(event, () => void queries.invalidateQueries());
    return () => { clearTimeout(timer); socket.close(); };
  }, [ready, wsOrigin, queries]);

  const value = useMemo<Session>(() => ({
    me, loading, live, reload, can: (p) => me?.permissions.includes(p) ?? false,
    signOut: async () => { await api('POST', '/auth/logout').catch(() => undefined); setToken(null); setMe(null); queries.clear(); router.replace('/login'); },
  }), [me, loading, live, reload, queries, router]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useApi = <T,>(path: string | null, every?: number) => useQuery<T, ApiError>({ queryKey: [path], queryFn: () => api<T>('GET', path!), enabled: !!path, refetchInterval: every });

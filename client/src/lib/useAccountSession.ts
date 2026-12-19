import { useEffect, useState } from 'react';
import { ApiError } from './api';
import { ACCOUNT_CHANGED, ACCOUNT_EXPIRED, fetchAccount, type Account } from './accountApi';

export function useAccountSession() {
  const [account, setAccount] = useState<Account | null>(null); const [loading, setLoading] = useState(true);
  const [error, setError] = useState(''); const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); let version = 0;
    const refresh = () => {
      const current = ++version; setLoading(true); setError('');
      void fetchAccount(controller.signal).then(value => { if (!controller.signal.aborted && current === version) setAccount(value); })
        .catch(cause => { if (!controller.signal.aborted && current === version) { setAccount(null); if (!(cause instanceof ApiError && cause.code === 'ACCOUNT_AUTH_REQUIRED')) setError(cause instanceof Error ? cause.message : 'Could not check your account.'); } })
        .finally(() => { if (!controller.signal.aborted && current === version) setLoading(false); });
    };
    const expired = () => { version++; setAccount(null); setLoading(false); setError(''); };
    const changed = (event: StorageEvent) => { if (event.key === ACCOUNT_CHANGED) refresh(); };
    refresh(); window.addEventListener('focus', refresh); window.addEventListener('pageshow', refresh);
    window.addEventListener(ACCOUNT_EXPIRED, expired); window.addEventListener('storage', changed);
    return () => { controller.abort(); window.removeEventListener('focus', refresh); window.removeEventListener('pageshow', refresh); window.removeEventListener(ACCOUNT_EXPIRED, expired); window.removeEventListener('storage', changed); };
  }, [retry]);
  return { account, setAccount, loading, error, setError, reload: () => setRetry(value => value + 1) };
}

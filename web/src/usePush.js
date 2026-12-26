import { useCallback, useEffect, useState } from 'react';
import { supabase } from './supabaseClient';
import { pushSupport, urlBase64ToUint8Array } from './pushLogic.js';

// Web push for the EQ / CORP lists (Phase 29). One row in push_subscriptions per
// browser/device, keyed by the push service's endpoint; RLS makes it the
// caller's own (and admin-only to create — sql/013). The sender (push/send.mjs,
// end of every collect round) reads those rows with the service role.
//
// status: 'loading' | 'unsupported' | 'ios-install' | 'off' | 'on' | 'denied' | 'busy'
const ua = () => navigator.userAgent || '';
const isIos = () => /iPad|iPhone|iPod/.test(ua()) || (/Macintosh/.test(ua()) && navigator.maxTouchPoints > 1);
const isStandalone = () =>
  window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

const ALL = ['eq', 'corp'];

export function usePush() {
  const [status, setStatus] = useState('loading');
  const [lists, setLists] = useState(ALL);
  const [error, setError] = useState('');

  // The service worker is registered in production only (main.jsx), so in dev
  // there is no registration and push reads as unsupported — by design.
  const registration = useCallback(
    () => ('serviceWorker' in navigator ? navigator.serviceWorker.getRegistration() : Promise.resolve(undefined)),
    [],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const support = pushSupport({
        hasServiceWorker: 'serviceWorker' in navigator,
        hasPushManager: 'PushManager' in window,
        hasNotification: 'Notification' in window,
        isIos: isIos(),
        isStandalone: isStandalone(),
      });
      if (support !== 'ok') return !cancelled && setStatus(support);
      const reg = await registration();
      if (cancelled) return undefined;
      if (!reg) return setStatus('unsupported');
      if (Notification.permission === 'denied') return setStatus('denied');
      const sub = await reg.pushManager.getSubscription();
      if (!sub) return !cancelled && setStatus('off');
      // The browser holds a subscription: it counts only if the server knows it.
      const { data } = await supabase.from('push_subscriptions').select('lists').eq('endpoint', sub.endpoint).maybeSingle();
      if (cancelled) return undefined;
      if (data) setLists(data.lists || []);
      return setStatus(data ? 'on' : 'off');
    })().catch(() => !cancelled && setStatus('off'));
    return () => {
      cancelled = true;
    };
  }, [registration]);

  // MUST be called from a tap: browsers only show the permission prompt (and
  // iOS only allows subscribing) inside a user gesture.
  const enable = useCallback(async () => {
    setError('');
    setStatus('busy');
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') return setStatus(permission === 'denied' ? 'denied' : 'off');
      const reg = await registration();
      if (!reg) return setStatus('unsupported');
      const { data: cfg } = await supabase.from('push_config').select('value').eq('key', 'vapid_public').maybeSingle();
      if (!cfg?.value) {
        // The sender creates the key pair on its first run (within ~15 minutes
        // of going live); until then there is nothing to subscribe against.
        setError('ההתראות עוד לא מוכנות בשרת. נסה שוב בעוד רבע שעה.');
        return setStatus('off');
      }
      const options = { userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(cfg.value) };
      let sub;
      try {
        sub = await reg.pushManager.subscribe(options);
      } catch {
        // A leftover subscription made with another key blocks a new one.
        const old = await reg.pushManager.getSubscription();
        if (old) await old.unsubscribe();
        sub = await reg.pushManager.subscribe(options);
      }
      const json = sub.toJSON();
      const { error: e } = await supabase.from('push_subscriptions').upsert(
        { endpoint: json.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth, lists: ALL, user_agent: ua().slice(0, 200) },
        { onConflict: 'endpoint' },
      );
      if (e) {
        await sub.unsubscribe().catch(() => {});
        setError('לא הצלחתי לשמור את המנוי. נסה שוב.');
        return setStatus('off');
      }
      setLists(ALL);
      return setStatus('on');
    } catch {
      setError('הפעלת ההתראות נכשלה. נסה שוב.');
      return setStatus('off');
    }
  }, [registration]);

  const disable = useCallback(async () => {
    setError('');
    setStatus('busy');
    try {
      const reg = await registration();
      const sub = reg && (await reg.pushManager.getSubscription());
      if (sub) {
        await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
        await sub.unsubscribe();
      }
    } catch {
      /* fall through to 'off': the worst case is a row the sender prunes on its next 410 */
    }
    setStatus('off');
  }, [registration]);

  // Which lists this device hears about. Optimistic; reverted if the save fails.
  const saveLists = useCallback(
    async (next) => {
      const prev = lists;
      setLists(next);
      try {
        const reg = await registration();
        const sub = reg && (await reg.pushManager.getSubscription());
        if (!sub) throw new Error('no subscription');
        const { error: e } = await supabase.from('push_subscriptions').update({ lists: next }).eq('endpoint', sub.endpoint);
        if (e) throw e;
      } catch {
        setLists(prev);
        setError('השינוי לא נשמר. נסה שוב.');
      }
    },
    [lists, registration],
  );

  return { status, lists, error, enable, disable, saveLists };
}

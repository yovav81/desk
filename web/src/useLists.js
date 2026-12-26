import { useEffect, useState } from 'react';
import { supabase } from './supabaseClient';
import { groupLists } from './feedScopes.js';

// EQ / CORP list membership -> { eq: [sec_id…], corp: [sec_id…] }, fetched once
// per session (the lists change at most daily). Admin-only by RLS (sql/012):
// for anyone else the table answers with an empty array, so the tabs never
// appear — the isAdmin guard here only saves that pointless request. Fail-soft:
// an error (table not created yet) simply means no list tabs.
export function useLists(isAdmin) {
  const [lists, setLists] = useState({});
  useEffect(() => {
    if (!isAdmin) return undefined;
    let cancelled = false;
    supabase
      .from('list_members')
      .select('list_key, sec_id')
      .eq('status', 'ok')
      .then(({ data, error }) => {
        if (!cancelled && !error) setLists(groupLists(data));
      });
    return () => {
      cancelled = true;
    };
  }, [isAdmin]);
  return lists;
}

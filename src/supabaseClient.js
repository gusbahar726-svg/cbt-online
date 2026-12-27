import { createClient } from '@supabase/supabase-js';

export const SUPABASE_URL = 'https://exylkvtuediamnnacyxn.supabase.co';
export const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_ZRXhHipDUVSyDsOP9-e1VQ_kcDT1ls5';

export const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
  },
});

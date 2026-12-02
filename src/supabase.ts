import { createClient } from '@supabase/supabase-js';

export type UserRole = 'medico' | 'assistente' | 'segreteria';

export interface UserProfile {
  id: string;
  email: string | null;
  full_name: string | null;
  role: UserRole;
}

export interface SupabasePatientRow {
  id: string;
  first_name: string;
  last_name: string;
  tax_code: string | null;
  phone: string | null;
  email: string | null;
  created_at: string;
}

export interface SupabaseReportRow {
  id: string;
  patient_id: string | null;
  content: string;
  template_used: string | null;
  created_at: string;
}

export interface SupabaseVademecumRow {
  id: string;
  condition: string;
  therapy: string;
  notes: string | null;
}

export interface SupabasePatientPhotoRow {
  id: string;
  patient_id: string;
  file_path: string;
  visit_date: string;
  body_site: string;
  notes: string | null;
  created_at?: string;
}

const rawSupabaseUrl = import.meta.env.VITE_SUPABASE_URL || '';
const supabaseUrl = rawSupabaseUrl.trim().replace(/\/+$/, '').replace(/\/rest\/v1$/i, '');
const supabaseAnonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
  },
});

export const splitFullName = (fullName: string): { first_name: string; last_name: string } => {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return { first_name: 'Paziente', last_name: '' };
  }
  if (parts.length === 1) {
    return { first_name: parts[0], last_name: '' };
  }
  return {
    first_name: parts[0],
    last_name: parts.slice(1).join(' '),
  };
};

export const joinFullName = (firstName?: string | null, lastName?: string | null): string => {
  return [firstName || '', lastName || ''].filter((s) => s.trim().length > 0).join(' ').trim();
};

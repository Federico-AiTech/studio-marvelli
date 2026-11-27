import React, { useState } from 'react';
import { Eye, EyeOff, AlertCircle } from 'lucide-react';
import { supabase } from './supabase';

const mapSupabaseAuthError = (message: string): string => {
  const lower = (message || '').toLowerCase();
  if (lower.includes('invalid login credentials') || lower.includes('invalid_credentials')) {
    return 'Email o password non corretti.';
  }
  if (lower.includes('email not confirmed')) {
    return 'Email non ancora confermata. Controlla la casella di posta.';
  }
  if (lower.includes('too many requests') || lower.includes('rate limit')) {
    return 'Troppi tentativi ravvicinati. Attendi qualche istante e riprova.';
  }
  if (lower.includes('invalid email')) {
    return 'Indirizzo email non valido.';
  }
  return 'Impossibile completare l’accesso. Verifica email e password e riprova.';
};

export default function AuthScreen() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const trimmedEmail = email.trim();
    if (!trimmedEmail || trimmedEmail.length > 200) {
      setErrorMsg('Inserisci un indirizzo email valido.');
      return;
    }
    if (!password || password.length < 6) {
      setErrorMsg('Inserisci la password (almeno 6 caratteri).');
      return;
    }

    setLoading(true);
    try {
      const { error } = await supabase.auth.signInWithPassword({
        email: trimmedEmail,
        password,
      });
      if (error) {
        setErrorMsg(mapSupabaseAuthError(error.message));
      }
    } catch {
      setErrorMsg('Si è verificato un errore di connessione. Riprova.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F8F9FA] text-[#1D2C43] flex flex-col items-center justify-center p-4">
      <div className="w-full max-w-md bg-white rounded-2xl border border-slate-200 shadow-lg p-7 sm:p-8">
        <div className="flex flex-col items-center text-center mb-6">
          <img
            src="/assets/aistudio/Logo-Photoroom_fe59010a.png"
            alt="Logo Studio Medico Marvelli"
            className="w-16 h-16 object-contain mb-3 drop-shadow-xs"
          />
          <h1 className="text-2xl font-bold font-serif-clinical text-[#1D2C43] tracking-tight">
            Studio Marvelli Suite
          </h1>
          <p className="text-xs text-slate-500 mt-1">
            Accesso all’area clinica
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="login-email" className="block text-xs font-bold text-slate-700 mb-1">
              Email
            </label>
            <input
              id="login-email"
              type="email"
              required
              autoComplete="email"
              maxLength={200}
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
              placeholder="nome@studio.it"
              className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2.5 text-sm text-[#1D2C43] font-medium focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
            />
          </div>

          <div>
            <label htmlFor="login-password" className="block text-xs font-bold text-slate-700 mb-1">
              Password
            </label>
            <div className="relative">
              <input
                id="login-password"
                type={showPassword ? 'text' : 'password'}
                required
                autoComplete="current-password"
                minLength={6}
                maxLength={128}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (errorMsg) setErrorMsg(null);
                }}
                placeholder="Inserisci la password"
                className="w-full bg-white border border-slate-300 rounded-lg pl-3.5 pr-10 py-2.5 text-sm text-[#1D2C43] font-medium focus:outline-none focus:ring-2 focus:ring-[#AE9260]/40 focus:border-[#AE9260]"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-[#1D2C43] cursor-pointer"
                aria-label={showPassword ? 'Nascondi password' : 'Mostra password'}
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {errorMsg && (
            <div className="rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-xs text-[#7F1D2C] flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full py-3 rounded-xl bg-[#1D2C43] hover:bg-[#253A59] text-white text-sm font-bold transition-colors cursor-pointer shadow-sm disabled:opacity-60"
          >
            {loading ? 'Attendere...' : 'Accedi'}
          </button>
        </form>
      </div>
    </div>
  );
}

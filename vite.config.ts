import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, loadEnv } from 'vite';

const DEFAULT_SUPABASE_URL = 'https://gciqqjwjjswcpskrjbte.supabase.co';
const DEFAULT_SUPABASE_ANON_KEY = 'sb_publishable_o9-p5F9z0GchaM9DJk7dGQ_du-G6RSe';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  const rawUrl =
    process.env.SUPABASE_URL ||
    env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    env.VITE_SUPABASE_URL ||
    DEFAULT_SUPABASE_URL;
  const normalizedUrl = rawUrl.trim().replace(/\/+$/, '').replace(/\/rest\/v1$/i, '');

  const anonKey = (
    process.env.SUPABASE_ANON_KEY ||
    env.SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    env.VITE_SUPABASE_ANON_KEY ||
    DEFAULT_SUPABASE_ANON_KEY
  ).trim();

  const openRouterKey = (
    process.env.OPENROUTER_API_KEY ||
    env.OPENROUTER_API_KEY ||
    process.env.VITE_OPENROUTER_API_KEY ||
    env.VITE_OPENROUTER_API_KEY ||
    ''
  ).trim();

  return {
    plugins: [react(), tailwindcss()],
    define: {
      'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(normalizedUrl),
      'import.meta.env.VITE_SUPABASE_ANON_KEY': JSON.stringify(anonKey),
      'process.env.SUPABASE_URL': JSON.stringify(normalizedUrl),
      'process.env.SUPABASE_ANON_KEY': JSON.stringify(anonKey),
      'import.meta.env.VITE_OPENROUTER_API_KEY': JSON.stringify(openRouterKey),
      'process.env.OPENROUTER_API_KEY': JSON.stringify(openRouterKey),
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});

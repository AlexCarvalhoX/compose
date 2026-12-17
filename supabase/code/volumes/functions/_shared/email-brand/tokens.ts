import { APP_STORE_URL_EMAIL, PLAY_URL_EMAIL } from '../appStoreLink.ts'

/**
 * Fonte única da identidade visual dos e-mails da Axia.
 * Todos os modelos (auth, clientes e alertas internos) importam daqui.
 */
const SUPABASE_PUBLIC_BASE = (
  Deno.env.get('PUBLIC_SUPABASE_URL') ||
  Deno.env.get('SUPABASE_URL') ||
  'https://api-teste.app-axia.com.br'
).replace(/\/+$/, '')

const EMAIL_APP_BASE = (
  Deno.env.get('PUBLIC_APP_URL') || 'https://app-axia.com.br'
).replace(/\/+$/, '')

export const EMAIL_LOGO_URL =
  `${SUPABASE_PUBLIC_BASE}/storage/v1/object/public/email-assets/logo-axia-email-v3.png`

export const APP_STORE_BADGE_URL =
  `${SUPABASE_PUBLIC_BASE}/storage/v1/object/public/email-assets/badge-app-store-ptbr-v1.png`

export const GOOGLE_PLAY_BADGE_URL =
  `${SUPABASE_PUBLIC_BASE}/storage/v1/object/public/email-assets/badge-google-play-ptbr-v1.png`

export const EMAIL_STORE_LINKS = {
  appStore: APP_STORE_URL_EMAIL,
  googlePlay: PLAY_URL_EMAIL,
} as const

export const EMAIL_URLS = {
  app: EMAIL_APP_BASE,
  dashboard: `${EMAIL_APP_BASE}/dashboard`,
  settings: `${EMAIL_APP_BASE}/configuracoes`,
  whatsappSetup: `${EMAIL_APP_BASE}/configuracoes?tab=whatsapp`,
  reactivate: `${EMAIL_APP_BASE}/reativar`,
  upgrade: `${EMAIL_APP_BASE}/upgrade`,
  dreams: `${EMAIL_APP_BASE}/meus-sonhos`,
  newDream: `${EMAIL_APP_BASE}/meus-sonhos?new=1`,
  wrapped: `${EMAIL_APP_BASE}/wrapped`,
  farewell: `${EMAIL_APP_BASE}/despedida`,
} as const

export const EMAIL_COLORS = {
  pageBg: '#FFFFFF',
  headerBg: '#111113',
  cardBg: '#FFFFFF',
  surface: '#FAF9F7',
  surfaceWarm: '#FFF7ED',
  surfaceSuccess: '#F0FDF4',
  surfaceWarning: '#FFFBEB',
  surfaceDanger: '#FEF2F2',
  surfaceInfo: '#EFF6FF',
  border: '#E7E5E4',
  borderLight: '#F4F4F5',
  borderWarm: '#FED7AA',
  borderSuccess: '#BBF7D0',
  borderWarning: '#FDE68A',
  borderDanger: '#FECACA',
  borderInfo: '#BFDBFE',
  brand: '#F97316',
  brandDark: '#EA580C',
  ink: '#18181B',
  inkBody: '#3F3F46',
  inkMuted: '#71717A',
  inkSubtle: '#A1A1AA',
  positive: '#15803D',
  negative: '#DC2626',
  warningInk: '#92400E',
  dangerInk: '#991B1B',
  infoInk: '#1E40AF',
  white: '#FFFFFF',
} as const

export const EMAIL_FONT =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"

export const EMAIL_MONO_FONT =
  "'SF Mono', Menlo, Consolas, 'Courier New', monospace"

export const EMAIL_COMPANY_LINE =
  'Axia Gestão Financeira Inteligente · CNPJ 60.106.541/0001-20'

export function formatBRL(value?: number | string | null): string {
  if (value === undefined || value === null || value === '') return '—'
  const n = typeof value === 'string' ? Number(value) : value
  if (Number.isNaN(n)) return String(value)
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(n)
}

export function formatInt(value?: number | null): string {
  if (typeof value !== 'number' || Number.isNaN(value)) return '0'
  return new Intl.NumberFormat('pt-BR').format(Math.round(value))
}

export function firstNameOf(raw?: string | null): string | undefined {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return undefined
  return trimmed.split(/\s+/)[0]
}
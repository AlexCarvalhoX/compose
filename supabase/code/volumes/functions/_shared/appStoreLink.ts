/**
 * Fonte única dos links da Google Play e da App Store no backend (edge functions / e-mails / WhatsApp).
 * Espelha `src/lib/appStore.ts`. Não hardcode a URL em outro lugar.
 */
export const ANDROID_PACKAGE_ID = 'br.com.app_axia';

export function buildPlayUrl(source: 'email_footer' | 'whatsapp'): string {
  const params = new URLSearchParams({
    id: ANDROID_PACKAGE_ID,
    hl: 'pt_BR',
    utm_source: 'axia',
    utm_medium: source,
    utm_campaign: 'app_android',
  });
  return `https://play.google.com/store/apps/details?${params.toString()}`;
}

export const PLAY_URL_EMAIL = buildPlayUrl('email_footer');
export const PLAY_URL_WHATSAPP = buildPlayUrl('whatsapp');

export const IOS_APP_ID = '6800046145';
export const APP_STORE_URL = `https://apps.apple.com/br/app/axia/id${IOS_APP_ID}`;

export function buildAppStoreUrl(source: 'email_footer' | 'whatsapp'): string {
  const params = new URLSearchParams({ pt: 'axia', ct: source, mt: '8' });
  return `${APP_STORE_URL}?${params.toString()}`;
}

export const APP_STORE_URL_EMAIL = buildAppStoreUrl('email_footer');
export const APP_STORE_URL_WHATSAPP = buildAppStoreUrl('whatsapp');

/**
 * Link único e curto para mensagens de texto (WhatsApp/lifecycle).
 * A página `/app` detecta iPhone/iPad ou Android e abre a loja certa com atribuição,
 * sem expor URLs longas com UTM na conversa.
 */
export const APP_DOWNLOAD_URL = 'https://app-axia.com.br/app';
export const APP_DOWNLOAD_DISPLAY_URL = 'app-axia.com.br/app';
export const APP_DOWNLOAD_URL_WHATSAPP = 'https://app-axia.com.br/app?o=whatsapp';

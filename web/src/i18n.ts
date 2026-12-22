export type Lang = 'fr' | 'en';
/** Set by the web server from APP_LANGUAGE, the same key as the brain and runner (English when absent). */
export const lang: Lang = document.documentElement.lang === 'fr' ? 'fr' : 'en';
export const LOCALE = lang === 'fr' ? 'fr-FR' : 'en-GB';

/** The UI string in the current language: `t('Corbeille', 'Trash')`. */
export const t = (fr: string, en: string): string => (lang === 'fr' ? fr : en);

/** Language of what the brain writes itself (digest, pushes, status details): `APP_LANGUAGE`. */
export type Lang = 'fr' | 'en';
export const LANGS = ['fr', 'en'] as const;

/** The text in `lang`: `pick(lang, 'Rappel', 'Reminder')`. */
export const pick = (lang: Lang, fr: string, en: string): string => (lang === 'fr' ? fr : en);

/** The language's English name, for an instruction to an LLM ("in French"). */
export const languageName = (lang: Lang): string => (lang === 'fr' ? 'French' : 'English');

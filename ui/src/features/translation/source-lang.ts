import type { Lang } from '../localization/i18n';

function latinLanguage(text: string): Lang | null {
  const words = text.match(/\p{L}+/gu) ?? [];
  const german = words.filter(word => /^(der|die|das|den|dem|ein|eine|ist|bin|bist|sind|ich|wir|dir|und|mit|wie|nicht|für)$/.test(word)).length;
  const spanish = words.filter(word => /^(el|la|los|las|un|una|es|en|de|del|que|con|por|para|yo|está)$/.test(word)).length;
  const vi = /[ăâđêôĩũơư\u1ea0-\u1ef9]/u.test(text) && (text.match(/[àáâãèéêìíòóôõùúýăđĩũơư\u1ea0-\u1ef9]/gu) ?? []).length >= 2;
  const de = german >= 2 || /[äöß]/u.test(text) || (text.includes('ü') && (german > 0 || !spanish));
  const es = spanish >= 2 || /[ñ¿¡]/u.test(text);
  if (Number(vi) + Number(de) + Number(es) > 1) return null;
  return vi ? 'vi' : de ? 'de' : es ? 'es' : 'en';
}

export function guessSourceLang(text: string, candidates: readonly string[]): string | null {
  const normalized = text.normalize('NFC').toLowerCase();
  const letters = normalized.match(/\p{L}/gu) ?? [];
  if (letters.length < 4) return null;
  // Requiring one script avoids guessing from the first word of a mixed message.
  const script = letters.join('');
  let lang: Lang | null = null;
  if (/^\p{Script=Cyrillic}+$/u.test(script)) lang = /[іїєґ]/u.test(script) ? 'uk' : 'ru';
  else if (/^\p{Script=Devanagari}+$/u.test(script)) lang = 'hi';
  else if (/^\p{Script=Khmer}+$/u.test(script)) lang = 'km';
  else if (/^\p{Script=Han}+$/u.test(script)) lang = 'zh';
  else if (/^\p{Script=Latin}+$/u.test(script)) lang = latinLanguage(normalized);
  return lang && candidates.includes(lang) ? lang : null;
}

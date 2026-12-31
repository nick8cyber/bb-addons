export const locale = typeof navigator !== "undefined" && /^ru\b/i.test(navigator.language) ? "ru" : "en";
export function text(ru: string, en: string) {
  return locale === "ru" ? ru : en;
}

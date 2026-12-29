// Shared bounds for free text on read surfaces, including plain-text email facts.
export const cleanText = (value) =>
  String(value ?? '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export function clipText(value, max = 240) {
  const text = cleanText(value);
  if (text.length <= max) return text;
  let prefix = text.slice(0, max - 1);
  if (!/\s/.test(text[max - 1])) prefix = prefix.replace(/\S+$/, '');
  if (!prefix.trimEnd()) prefix = text.slice(0, max - 1);
  return prefix.trimEnd() + '…';
}

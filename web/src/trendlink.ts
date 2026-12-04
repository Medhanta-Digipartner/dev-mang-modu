// R10-2: the Historian files its deviation notes with one line "Open the trend in Historian: <url>" (D-70).
// Only that one line becomes a link, and only for an https address; everything else in a description stays plain text
// (React escapes it). Returns the description split around the link, or null when there is none.
const LINE = /^Open the trend in Historian: (https:\/\/[^\s<>"']+)$/m;

export function trendLink(text: string): { before: string; url: string; after: string } | null {
  const m = LINE.exec(text);
  const url = m?.[1];
  if (!m || !url) return null;
  try {
    if (new URL(url).protocol !== 'https:') return null;
  } catch {
    return null;
  }
  const start = m.index + 'Open the trend in Historian: '.length;
  return { before: text.slice(0, start), url, after: text.slice(start + url.length) };
}

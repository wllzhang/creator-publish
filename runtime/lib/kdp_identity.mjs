// This function also runs inside page.evaluate. Keep it self-contained.
export function readKindleShelf({ title, draftId }) {
  const rows = Array.from(document.querySelectorAll('tr[id^="title-"], .mt-row'));
  const matches = [];
  for (const row of rows) {
    const ids = new Set(Array.from(row.querySelectorAll('a[href*="/title-setup/kindle/"]'), a =>
      a.pathname.match(/\/title-setup\/kindle\/([a-z0-9]+)\//i)?.[1]).filter(Boolean));
    const lines = row.innerText.split(/\n/).map(text => text.trim().toLowerCase());
    if (draftId ? !ids.has(draftId) : !lines.includes(title.trim().toLowerCase())) continue;
    const states = lines
      .filter(s => ['draft', 'in review', 'publishing', 'live'].includes(s));
    matches.push({ id: ids.size === 1 ? [...ids][0] : null, state: states.length === 1 && !row.querySelector('a[href*="/title-setup/paperback/"], a[href*="/title-setup/hardcover/"]') ? states[0] : null });
  }
  return matches;
}

export function kindlePageId(url, step) {
  const parsed = new URL(url);
  if (parsed.origin !== 'https://kdp.amazon.com') return null;
  const match = parsed.pathname.match(/\/title-setup\/kindle\/([a-z0-9]+)\/(details|content|pricing)\/?$/i);
  return match?.[2] === step ? match[1] : null;
}

export function explicitSubmission(text) {
  return /^Your Kindle eBook has been submitted(?: for (?:review|publication))?[.!]?(?:\n|$)/im.test(text || '');
}

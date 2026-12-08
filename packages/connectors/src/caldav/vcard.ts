// ---------------------------------------------------------------------------
// Minimal vCard (RFC 6350 / 2426) reader for contact search: FN/N, EMAIL, TEL, ORG, TITLE.
// ---------------------------------------------------------------------------

export interface VCardContact {
  name?: string | undefined;
  emails: string[];
  phones: string[];
  organization?: string | undefined;
}

const unescapeText = (s: string) =>
  s
    .replace(/\\n/gi, '\n')
    .replace(/\\([,;\\])/g, '$1')
    .trim();

export function parseVCard(data: string): VCardContact {
  const lines = data.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const c: VCardContact = { emails: [], phones: [] };
  let n: string | undefined;
  let title: string | undefined;
  for (const line of lines) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const name = line.slice(0, i).split(';')[0]!.split('.').at(-1)!.toUpperCase();
    const value = line.slice(i + 1);
    switch (name) {
      case 'FN':
        c.name = unescapeText(value);
        break;
      case 'N': {
        const [family, given] = value.split(';').map(unescapeText);
        n = [given, family].filter(Boolean).join(' ');
        break;
      }
      case 'EMAIL':
        if (value.trim()) c.emails.push(unescapeText(value).replace(/^mailto:/i, ''));
        break;
      case 'TEL':
        if (value.trim()) c.phones.push(unescapeText(value).replace(/^tel:/i, ''));
        break;
      case 'ORG':
        c.organization = value.split(';').map(unescapeText).filter(Boolean).join(', ');
        break;
      case 'TITLE':
        title = unescapeText(value);
        break;
    }
  }
  if (!c.name && n) c.name = n;
  if (title) c.organization = c.organization ? `${title}, ${c.organization}` : title;
  return c;
}

/** Contacts whose name, address, phone or organisation contains every word of the query. */
export function matchContacts(cards: readonly VCardContact[], query: string, max: number): VCardContact[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const digits = query.replace(/\D/g, '');
  return cards
    .filter((c) => {
      const hay = [c.name, c.organization, ...c.emails].filter(Boolean).join(' ').toLowerCase();
      if (words.every((w) => hay.includes(w))) return true;
      return digits.length >= 4 && c.phones.some((p) => p.replace(/\D/g, '').includes(digits));
    })
    .slice(0, max);
}

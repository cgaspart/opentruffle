import { ConnectorError } from '../imap/kit.js';
import { GOOGLE_HOSTS, type GoogleClient } from './api.js';

// ---------------------------------------------------------------------------
// Google People API: contact search across saved contacts and "other contacts" (people the
// user has emailed), merged and de-duplicated by address.
// ---------------------------------------------------------------------------

interface PeoplePerson {
  resourceName?: string;
  names?: { displayName?: string }[];
  emailAddresses?: { value?: string }[];
  phoneNumbers?: { value?: string }[];
  organizations?: { name?: string; title?: string }[];
}

export interface Contact {
  name?: string | undefined;
  emails: string[];
  phones: string[];
  organization?: string | undefined;
  source: 'contacts' | 'other_contacts';
}

function toContact(p: PeoplePerson, source: Contact['source']): Contact {
  const org = p.organizations?.[0];
  return {
    ...(p.names?.[0]?.displayName ? { name: p.names[0].displayName } : {}),
    emails: (p.emailAddresses ?? []).map((e) => e.value).filter((v): v is string => !!v),
    phones: (p.phoneNumbers ?? []).map((e) => e.value).filter((v): v is string => !!v),
    ...(org?.name ? { organization: org.title ? `${org.title}, ${org.name}` : org.name } : {}),
    source,
  };
}

export async function searchContacts(
  client: GoogleClient,
  query: string,
  max: number,
  signal?: AbortSignal,
): Promise<Contact[]> {
  const run = async (path: string, readMask: string, source: Contact['source']) => {
    try {
      const r = await client.get<{ results?: { person: PeoplePerson }[] }>(
        `${GOOGLE_HOSTS.people}/${path}`,
        { query, readMask, pageSize: Math.min(30, max) },
        signal,
      );
      return (r.results ?? []).map((x) => toContact(x.person, source));
    } catch (err) {
      // Accounts without the "other contacts" grant still get saved contacts.
      if (source === 'other_contacts' && err instanceof ConnectorError && (err.status === 403 || err.auth)) return [];
      throw err;
    }
  };
  const [saved, other] = await Promise.all([
    run('people:searchContacts', 'names,emailAddresses,phoneNumbers,organizations', 'contacts'),
    run('otherContacts:search', 'names,emailAddresses,phoneNumbers', 'other_contacts'),
  ]);
  const seen = new Set<string>();
  const out: Contact[] = [];
  for (const c of [...saved, ...other]) {
    const key = c.emails[0]?.toLowerCase() ?? `${c.name ?? ''}|${c.phones[0] ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out.slice(0, max);
}

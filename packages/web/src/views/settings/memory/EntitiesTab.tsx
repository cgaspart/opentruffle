import type { Entity, EntityKind } from '@opentruffle/shared';
import { Buildings, CalendarBlank, Folder, MagnifyingGlass, MapPin, Tag, User } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Dialog } from '../../../components/ui/Overlay';
import { api } from '../../../lib/api';
import { formatRelative } from '../../../lib/time';
import { sk } from '../data';
import { Badge, EmptyState, Loaded, SCROLL_DIALOG, Segmented } from '../ui';
import { formatValidity } from './history';
import { useDebounced } from './TagInput';

const KIND_ICON = { person: User, project: Folder, org: Buildings, place: MapPin, event: CalendarBlank, topic: Tag };
const KIND_LABEL: Record<EntityKind, string> = {
  person: 'Person',
  project: 'Project',
  org: 'Organisation',
  place: 'Place',
  event: 'Event',
  topic: 'Topic',
};

function EntityDetail({ id, onClose }: { id: string | null; onClose: () => void }) {
  const query = useQuery({
    queryKey: sk.entity(id ?? ''),
    queryFn: ({ signal }) => api.call('GET /memory/entities/:id', { params: { id: id! }, signal }),
    enabled: id !== null,
  });
  const e = query.data;
  return (
    <Dialog open={id !== null} onClose={onClose} title={e?.name ?? 'Details'} className={`max-w-lg ${SCROLL_DIALOG}`}>
      <Loaded query={query}>
        {(d) => {
          const active = d.links.filter((l) => l.valid_to === null);
          return (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap gap-1.5">
                <Badge tone="accent">{KIND_LABEL[d.kind]}</Badge>
                {d.aliases.map((a) => (
                  <Badge key={a}>{a}</Badge>
                ))}
              </div>
              {d.summary ? <p className="text-[15px] text-ink-2">{d.summary}</p> : null}
              <p className="text-[13px] text-ink-3">
                {active.length} current {active.length === 1 ? 'link' : 'links'}
                {d.links.length > active.length ? `, ${d.links.length - active.length} ended` : ''} · updated{' '}
                {formatRelative(d.updated_at)}
              </p>
              {d.memories?.length ? (
                <div>
                  <h3 className="mb-1.5 text-[13px] font-semibold text-ink-2">What it remembers</h3>
                  <ul className="flex max-h-72 flex-col gap-1.5 overflow-auto">
                    {d.memories.map((m) => (
                      <li key={m.id} className="rounded-xl bg-accent-soft px-3 py-2 text-[14px] text-ink">
                        {m.text}
                        {formatValidity(m) ? (
                          <span className="block text-[12px] text-ink-3">{formatValidity(m)}</span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          );
        }}
      </Loaded>
    </Dialog>
  );
}

/** People, projects, places and topics it has resolved (canonical entities, §4.6). */
export function EntitiesTab() {
  const [input, setInput] = useState('');
  const [kind, setKind] = useState<EntityKind | 'all'>('all');
  const [open, setOpen] = useState<string | null>(null);
  const q = useDebounced(input.trim(), 250);
  const query = useQuery({
    queryKey: [...sk.entities(q), kind],
    queryFn: ({ signal }) =>
      api
        .call('GET /memory/entities', { query: { ...(q ? { q } : {}), ...(kind !== 'all' ? { kind } : {}) }, signal })
        .then((r) => r.entities),
    placeholderData: (prev) => prev,
  });
  return (
    <div data-testid="entities-tab">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="glass flex min-w-0 flex-1 basis-[14rem] items-center gap-2 rounded-full pr-1 pl-4">
          <MagnifyingGlass size={17} className="shrink-0 text-ink-3" />
          <input
            type="search"
            aria-label="Search people, projects and places"
            placeholder="Search people, projects, places"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            className="h-11 min-w-0 flex-1 bg-transparent text-[16px] text-ink outline-none placeholder:text-ink-3 sm:text-[15px]"
          />
        </div>
        <Segmented
          label="Kind"
          value={kind}
          onChange={setKind}
          options={[
            { value: 'all', label: 'All' },
            { value: 'person', label: 'People' },
            { value: 'project', label: 'Projects' },
            { value: 'org', label: 'Orgs' },
            { value: 'place', label: 'Places' },
          ]}
        />
      </div>
      <Loaded query={query}>
        {(entities: Entity[]) =>
          entities.length === 0 ? (
            <EmptyState title={q ? 'Nothing matches.' : 'No people or projects yet.'} />
          ) : (
            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2" aria-label="Entities">
              {entities.map((e) => {
                const Icon = KIND_ICON[e.kind];
                return (
                  <li key={e.id}>
                    <button
                      type="button"
                      onClick={() => setOpen(e.id)}
                      className="glass flex w-full items-start gap-3 rounded-[20px] px-4 py-3 text-left transition-colors hover:bg-glass-strong"
                    >
                      <Icon size={20} weight="duotone" className="mt-0.5 shrink-0 text-accent" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[15px] font-medium text-ink">{e.name}</span>
                        <span className="line-clamp-2 text-[13px] text-ink-3">
                          {e.summary ?? (e.aliases.length ? `Also: ${e.aliases.join(', ')}` : KIND_LABEL[e.kind])}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )
        }
      </Loaded>
      <EntityDetail id={open} onClose={() => setOpen(null)} />
    </div>
  );
}

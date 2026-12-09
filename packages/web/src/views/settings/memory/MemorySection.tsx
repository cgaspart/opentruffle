import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useEvent } from '../../../lib/events';
import { sk } from '../data';
import { SectionHeader, Segmented } from '../ui';
import { EntitiesTab } from './EntitiesTab';
import { InsightsTab } from './InsightsTab';
import { MemoriesTab } from './MemoriesTab';
import { ProfileTab } from './ProfileTab';

const TABS = [
  { value: 'memories', label: 'Memories' },
  { value: 'profile', label: 'Profile' },
  { value: 'insights', label: 'Insights' },
  { value: 'entities', label: 'People & projects' },
] as const;
type Tab = (typeof TABS)[number]['value'];

/** Settings → Memory (§1.4 L5–L7): profile, memories, insights and entities. */
export function MemorySection() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { tab?: string };
  const tab: Tab = TABS.some((t) => t.value === search.tab) ? (search.tab as Tab) : 'memories';

  // The reflector, sweeper and weekly review change memory in the background.
  useEvent('memory.changed', (e) => {
    const entity = e.payload.entity;
    if (entity === 'memory') {
      void qc.invalidateQueries({ queryKey: sk.memoryItemsAll });
      void qc.invalidateQueries({ queryKey: sk.memoryTags });
    } else if (entity === 'profile') void qc.invalidateQueries({ queryKey: sk.profile });
    else if (entity === 'insight') void qc.invalidateQueries({ queryKey: sk.insightsAll });
    else if (entity === 'entity') {
      void qc.invalidateQueries({ queryKey: ['memory', 'entities'] });
      void qc.invalidateQueries({ queryKey: ['memory', 'entity'] });
    } else void qc.invalidateQueries({ queryKey: sk.customInstructions });
  });

  return (
    <div>
      <SectionHeader
        title="Memory"
        description="What it knows about you and has learned from working with you. Edits keep the earlier version as history."
      />
      <div className="mb-4">
        <Segmented
          label="Memory views"
          value={tab}
          options={TABS}
          onChange={(t) =>
            void navigate({
              to: '.',
              search: (s: Record<string, unknown>) => ({ ...s, tab: t === 'memories' ? undefined : t }),
              replace: true,
            })
          }
        />
      </div>
      {tab === 'memories' ? <MemoriesTab /> : null}
      {tab === 'profile' ? <ProfileTab /> : null}
      {tab === 'insights' ? <InsightsTab /> : null}
      {tab === 'entities' ? <EntitiesTab /> : null}
    </div>
  );
}

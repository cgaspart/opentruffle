import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { api } from '../../../lib/api';
import { qk } from '../../../lib/query';
import { errorMessage, toast } from '../../../lib/toast';
import { sk } from '../data';
import { Loaded, Panel, SectionHeader } from '../ui';

/**
 * A rough token estimate (≈4 characters per token) against a suggested length of 1.5K tokens.
 * Nothing cuts longer instructions: the prompt carries them whole (agent context.ts), so the
 * budget is advice about the room they take, not a limit.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.trim().length / 4);
}
const BUDGET = 1500;

const EXAMPLES = [
  'Keep replies short unless I ask for detail.',
  'Use metric units and 24-hour times.',
  'Before booking or buying anything, check my calendar.',
  'Write emails in my voice: warm, direct, no exclamation marks.',
];

/** Settings → Custom instructions (§1.4 L7): placed near the top of every prompt (§4.4). */
export function InstructionsSection() {
  const qc = useQueryClient();
  const id = useId();
  const query = useQuery({
    queryKey: sk.customInstructions,
    queryFn: ({ signal }) => api.call('GET /memory/custom-instructions', { signal }),
  });
  const [text, setText] = useState('');
  const [loaded, setLoaded] = useState<string | null>(null);
  useEffect(() => {
    if (query.data && loaded === null) {
      setText(query.data.text);
      setLoaded(query.data.text);
    }
  }, [query.data, loaded]);
  const save = useMutation({
    mutationFn: () => api.call('PUT /memory/custom-instructions', { body: { text } }),
    onSuccess: (r) => {
      setLoaded(r.text);
      setText(r.text);
      qc.setQueryData(sk.customInstructions, r);
      void qc.invalidateQueries({ queryKey: qk.settings });
      toast.success('Instructions saved', { body: 'They apply from the next reply.' });
    },
    onError: (e) => toast.error('Instructions not saved', { body: errorMessage(e) }),
  });
  const tokens = estimateTokens(text);
  // Said as a share of the suggested length: "tokens" means nothing to most people.
  const used = Math.round((tokens / BUDGET) * 100);
  const dirty = loaded !== null && text !== loaded;
  return (
    <div>
      <SectionHeader
        title="Custom instructions"
        description="Standing guidance it follows in every conversation, from Main to background work."
      />
      <Panel testId="instructions">
        <Loaded query={query}>
          {() => (
            <form
              className="flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                save.mutate();
              }}
            >
              <label htmlFor={id} className="text-[13px] font-medium text-ink-2">
                What should it always keep in mind?
              </label>
              <textarea
                id={id}
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={10}
                placeholder={EXAMPLES.join('\n')}
                className="min-h-56 resize-y rounded-2xl border border-line bg-glass-strong px-4 py-3 text-[16px] leading-relaxed text-ink outline-none sm:text-[15.5px] placeholder:text-ink-3 focus:border-accent focus:shadow-[0_0_0_4px_var(--accent-soft)]"
              />
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className={tokens > BUDGET ? 'text-[13px] text-stop' : 'text-[13px] text-ink-3'}>
                  {tokens > BUDGET
                    ? 'Longer than suggested. It still reads all of it, but long instructions leave less room for the conversation.'
                    : `About ${used}% of the suggested length`}
                </p>
                <div className="flex gap-2">
                  <Button variant="ghost" size="sm" disabled={!dirty} onClick={() => setText(loaded ?? '')}>
                    Revert
                  </Button>
                  <Button type="submit" variant="primary" size="sm" disabled={!dirty} loading={save.isPending}>
                    Save
                  </Button>
                </div>
              </div>
            </form>
          )}
        </Loaded>
      </Panel>
      {!text.trim() ? (
        <Panel title="Ideas">
          <ul className="flex flex-col gap-1.5">
            {EXAMPLES.map((ex) => (
              <li key={ex}>
                <button
                  type="button"
                  className="text-left text-[14.5px] text-accent hover:underline"
                  onClick={() => setText((cur) => (cur ? `${cur}\n${ex}` : ex))}
                >
                  + {ex}
                </button>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
    </div>
  );
}

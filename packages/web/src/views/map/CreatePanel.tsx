import type { MapItem } from '@opentruffle/shared';
import { CheckCircle, FolderSimplePlus, House, SquaresFour, X } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { motion, useReducedMotion } from 'motion/react';
import { type FormEvent, useEffect, useState } from 'react';
import { Button, buttonClass, IconButton } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { TextField } from '../../components/ui/Field';
import { Spinner } from '../../components/ui/Spinner';
import { errorMessage } from '../../lib/toast';
import {
  candidateTitles,
  type Moodboard,
  type ProjectProposal,
  useCreateMoodboard,
  useFileProject,
  useStartProject,
} from './create';
import { useMapItems } from './data';
import { ItemIcon, itemLabel } from './items';
import { MoodboardCollage } from './RichItems';
import { richKind } from './rich';
import { type CreateMode, type CreateState, useMapUi } from './store';

/**
 * Create on the Map (M8): "Start a project" turns one sentence into a project — the matching
 * items light up on the map, and File puts them in it (the same confirmation card Home shows) —
 * and "Mood board" builds a board from the saved images that fit a description.
 */
export function CreatePanel({ state, onShowBoard }: { state: CreateState; onShowBoard: (board: Moodboard) => void }) {
  const reduce = useReducedMotion();
  const [mode, setMode] = useState<CreateMode>(state.mode);
  // A new open (another link, the + button) brings its own mode.
  const [seen, setSeen] = useState(state.nonce);
  if (seen !== state.nonce) {
    setSeen(state.nonce);
    setMode(state.mode);
  }
  const close = () => useMapUi.getState().closeCreate();
  return (
    <motion.section
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: -10 }}
      animate={{ opacity: 1, y: 0 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, y: -8 }}
      transition={{ type: 'spring', stiffness: 420, damping: 36 }}
      className="glass-strong pointer-events-auto flex max-h-full w-full flex-col overflow-hidden rounded-[26px] sm:w-[380px]"
      aria-label={mode === 'project' ? 'Start a project' : 'Make a mood board'}
      data-testid="map-create"
      data-mode={mode}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          close();
        }
      }}
    >
      <div className="flex items-center gap-1 p-1.5">
        <div role="tablist" aria-label="Create" className="flex flex-1 gap-1 rounded-full bg-accent-soft p-1">
          {(
            [
              ['project', 'Project', FolderSimplePlus],
              ['moodboard', 'Mood board', SquaresFour],
            ] as const
          ).map(([m, label, I]) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              onClick={() => {
                setMode(m);
                useMapUi.getState().setProjectHighlight([]);
              }}
              className={cx(
                'flex h-8 flex-1 items-center justify-center gap-1.5 rounded-full text-[13.5px] font-medium transition-colors',
                mode === m ? 'bg-glass-strong text-ink shadow-sm' : 'text-ink-2 hover:text-ink',
              )}
            >
              <I size={15} weight="duotone" aria-hidden="true" /> {label}
            </button>
          ))}
        </div>
        <IconButton label="Close" size="sm" onClick={close}>
          <X size={15} weight="bold" />
        </IconButton>
      </div>
      <div className="min-h-0 overflow-y-auto border-t border-line p-4">
        {mode === 'project' ? (
          <ProjectForm key={`p${state.nonce}`} initialName={state.name} initialQuery={state.query} />
        ) : (
          <MoodboardForm key={`m${state.nonce}`} initialQuery={state.query} onShow={onShowBoard} />
        )}
      </div>
    </motion.section>
  );
}

function ProjectForm({ initialName, initialQuery }: { initialName: string; initialQuery: string }) {
  const [name, setName] = useState(initialName);
  const [query, setQuery] = useState(initialQuery);
  const start = useStartProject();
  const file = useFileProject();
  const [proposal, setProposal] = useState<ProjectProposal | null>(null);
  const candidates = useMapItems(proposal?.cardId ? proposal.candidateIds : []);
  const setHighlight = useMapUi((s) => s.setProjectHighlight);

  useEffect(() => {
    setHighlight(proposal?.cardId && !file.isSuccess ? proposal.candidateIds : []);
  }, [proposal, file.isSuccess, setHighlight]);
  useEffect(() => () => setHighlight([]), [setHighlight]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !query.trim()) return;
    file.reset();
    start.mutate({ name: name.trim(), query: query.trim() }, { onSuccess: setProposal });
  };

  // Filed (from here, or straight away because nothing needed confirming).
  if (proposal && (file.isSuccess || !proposal.cardId)) {
    const filed = file.data?.filed ?? proposal.filed;
    return (
      <div className="flex flex-col gap-3" data-testid="project-done">
        <p className="flex items-start gap-2 text-[15px] text-ink">
          <CheckCircle size={20} weight="duotone" className="mt-0.5 shrink-0 text-go" aria-hidden="true" />
          <span>
            {file.data?.approval
              ? `Filing into “${proposal.name}” needs your approval. It’s waiting on Home.`
              : filed > 0
                ? `Filed ${filed} item${filed === 1 ? '' : 's'} into “${proposal.name}”.`
                : `Started “${proposal.name}”. Nothing on the map matches yet; related items can be filed later.`}
          </span>
        </p>
        {filed > 0 ? (
          <p className="text-[13.5px] text-ink-2">Saved images in it make a mood board, on Home and on the map.</p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Link to="/" className={buttonClass('quiet', 'sm')}>
            <House size={15} /> Home
          </Link>
          <Button
            variant="quiet"
            size="sm"
            onClick={() => {
              setProposal(null);
              file.reset();
              start.reset();
              setName('');
              setQuery('');
            }}
          >
            Start another
          </Button>
        </div>
      </div>
    );
  }

  if (proposal?.cardId) {
    const items = candidates.data ?? [];
    const { shown, more } = candidateTitles(items);
    const n = proposal.candidateIds.length;
    return (
      <div className="flex flex-col gap-3" data-testid="project-proposal" data-candidates={n}>
        <p className="text-[15px] text-ink">
          {n} item{n === 1 ? '' : 's'} match “{proposal.query}”. They’re lit up on the map.
        </p>
        {candidates.isLoading ? (
          <span className="flex items-center gap-2 text-[13px] text-ink-3">
            <Spinner size={13} /> Loading the matches
          </span>
        ) : (
          <ul className="flex flex-col gap-1" aria-label="Matches" data-testid="project-candidates">
            {shown.map((it) => (
              <CandidateRow key={it.id} item={it} />
            ))}
            {more > 0 ? <li className="px-1 text-[12.5px] text-ink-3">…and {more} more</li> : null}
          </ul>
        )}
        {file.isError ? (
          <p className="text-[13.5px] text-stop" role="alert">
            {errorMessage(file.error)}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="primary"
            size="sm"
            loading={file.isPending}
            icon={<FolderSimplePlus size={15} weight="bold" />}
            onClick={() => file.mutate(proposal.cardId!)}
            data-testid="project-file"
          >
            File {n} into “{proposal.name}”
          </Button>
          <Button variant="quiet" size="sm" onClick={() => setProposal(null)} disabled={file.isPending}>
            Change
          </Button>
        </div>
        <p className="text-[12.5px] text-ink-3">
          The same confirmation is waiting on Home if you’d rather decide later.
        </p>
      </div>
    );
  }

  return (
    <form className="flex flex-col gap-3" onSubmit={submit} data-testid="project-form">
      <p className="text-[14px] text-ink-2">
        Name it and say what belongs in it. I’ll gather the related items so you can file them in one go.
      </p>
      <TextField
        label="Project"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Fall campaign"
        autoComplete="off"
        maxLength={200}
        data-testid="project-name"
      />
      <TextField
        label="What belongs in it"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="the autumn coats shoot, shot lists and location scouting"
        autoComplete="off"
        maxLength={500}
        data-testid="project-query"
      />
      {start.isError ? (
        <p className="text-[13.5px] text-stop" role="alert">
          {errorMessage(start.error)}
        </p>
      ) : null}
      <Button
        type="submit"
        variant="primary"
        loading={start.isPending}
        disabled={!name.trim() || !query.trim()}
        data-testid="project-find"
      >
        Find the items
      </Button>
    </form>
  );
}

function CandidateRow({ item }: { item: MapItem }) {
  return (
    <li className="flex items-center gap-2.5 rounded-[14px] px-1 py-1" data-testid="project-candidate">
      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
        <ItemIcon type={item.item_type} kind={richKind(item)} size={13} />
      </span>
      <span className="min-w-0 flex-1 truncate text-[13.5px] text-ink">{item.title}</span>
      <span className="shrink-0 text-[11.5px] text-ink-3">{itemLabel(item)}</span>
    </li>
  );
}

function MoodboardForm({ initialQuery, onShow }: { initialQuery: string; onShow: (board: Moodboard) => void }) {
  const [query, setQuery] = useState(initialQuery);
  const [title, setTitle] = useState('');
  const build = useCreateMoodboard();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!query.trim()) return;
    build.mutate({ query: query.trim(), ...(title.trim() ? { title: title.trim() } : {}) });
  };

  if (build.data) {
    const b = build.data.moodboard;
    return (
      <div className="flex flex-col gap-3" data-testid="moodboard-done">
        <MoodboardCollage ids={b.attachment_ids} layout={b.layout} max={9} className="overflow-hidden rounded-[16px]" />
        <div>
          <h3 className="font-serif text-[20px] leading-tight text-ink" data-testid="moodboard-title">
            {b.title}
          </h3>
          <p className="text-[13.5px] text-ink-2">
            {b.attachment_ids.length} saved images · {build.data.created ? 'new' : 'updated'}
            {b.card_id ? ' · on Home' : ''}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" size="sm" onClick={() => onShow(b)} data-testid="moodboard-show">
            Show on the map
          </Button>
          <Button variant="quiet" size="sm" onClick={() => build.reset()}>
            Make another
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form className="flex flex-col gap-3" onSubmit={submit} data-testid="moodboard-form">
      <p className="text-[14px] text-ink-2">
        Describe the look or the subject. I’ll collect the saved images that fit — uploads, screenshots and pictures
        from your apps.
      </p>
      <TextField
        label="What it’s about"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="warm autumn tones, wool coats, golden hour"
        autoComplete="off"
        maxLength={500}
        data-testid="moodboard-query"
      />
      <TextField
        label="Title (optional)"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder="Fall campaign mood board"
        autoComplete="off"
        maxLength={120}
      />
      {build.isError ? (
        <p className="text-[13.5px] text-stop" role="alert" data-testid="moodboard-error">
          {errorMessage(build.error)}
        </p>
      ) : null}
      <Button
        type="submit"
        variant="primary"
        loading={build.isPending}
        disabled={!query.trim()}
        data-testid="moodboard-build"
      >
        Build the mood board
      </Button>
    </form>
  );
}

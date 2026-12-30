import { type AttachmentMeta, type SendMode, THREAD_IDS } from '@opentruffle/shared';
import { ArrowUp, Camera, Paperclip, Plus, Sparkle, Stop, X } from '@phosphor-icons/react';
import { AnimatePresence, motion } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { IconButton } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { Spinner } from '../../components/ui/Spinner';
import { api } from '../../lib/api';
import { useAssistantName } from '../../lib/auth';
import { useNode, useSendMessage } from '../../lib/convo';
import { clearDraft, loadDraft, readPref, saveDraft, writePref } from '../../lib/drafts';
import { isTouchPrimary } from '../../lib/platform';
import { unlockAudio } from '../../lib/speech';
import { useUiStore } from '../../lib/stores';
import { formatBytes } from '../../lib/time';
import { errorMessage, toast } from '../../lib/toast';
import { AskCapsule } from '../../shell/BottomBar';
import { QuickMenu } from '../../shell/QuickMenu';
import { quoteText } from './format';
import { PrivateChatButton, PrivateChatPill } from './PrivateChat';
import { useConvoUi } from './store';
import { VoiceInput } from './VoiceInput';

interface Upload {
  key: string;
  name: string;
  size: number;
  progress: number;
  meta?: AttachmentMeta;
  previewUrl?: string;
  error?: string;
}

const RUN_MODE_PREF = 'composer.run-mode';
const MAX_FILE_BYTES = 64 * 1024 * 1024;

/**
 * Maximum height of the auto-growing composer textarea for the visible viewport height. On short
 * viewports (e.g. an unfolded foldable in landscape with the iOS keyboard open), keep enough room
 * above the composer for the conversation to stay readable.
 */
export function composerMaxHeight(viewportHeight: number): number {
  if (viewportHeight <= 0) return 160;
  if (viewportHeight > 480) return Math.round(viewportHeight * 0.38);
  return Math.max(64, Math.min(Math.round(viewportHeight * 0.32), Math.round(viewportHeight - 160)));
}

function ReplyPreview({ nodeId, onClear }: { nodeId: number; onClear: () => void }) {
  const { data: node } = useNode(nodeId);
  return (
    <div
      className="glass flex items-center gap-2 rounded-[18px] py-1.5 pr-1.5 pl-3.5 text-[13.5px]"
      data-testid="reply-preview"
    >
      <span className="shrink-0 text-ink-3">Replying to</span>
      <span className="min-w-0 flex-1 truncate text-ink">{(node && quoteText(node)) || '…'}</span>
      <IconButton label="Cancel reply" size="sm" onClick={onClear}>
        <X size={14} />
      </IconButton>
    </div>
  );
}

/**
 * Convo composer (§5.3): drafts persist per thread, images and files can be pasted, dropped or
 * picked, and while a run is active the message can be queued or used to steer it; Stop
 * interrupts the run.
 */
export function Composer({
  threadId,
  runActive,
  onInterrupt,
  interrupting,
  onSent,
}: {
  threadId: number;
  runActive: boolean;
  onInterrupt: () => void;
  interrupting: boolean;
  onSent: () => void;
}) {
  const name = useAssistantName();
  const isPrivate = threadId === THREAD_IDS.private;
  const send = useSendMessage(threadId);
  const [text, setText] = useState('');
  const [viaVoice, setViaVoice] = useState(false);
  const [deepThink, setDeepThink] = useState(false);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [runMode, setRunMode] = useState<Exclude<SendMode, 'send'>>(() => readPref(RUN_MODE_PREF, 'steer'));
  const [dragging, setDragging] = useState(false);
  const replyTo = useConvoUi((s) => s.replyTo[threadId]);
  const setReplyTo = useConvoUi((s) => s.setReplyTo);
  const quickOpen = useUiStore((s) => s.quickMenuOpen);
  const setQuick = useUiStore((s) => s.setQuickMenu);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const extrasRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const loadedFor = useRef<number | null>(null);
  const dirtyDraft = useRef<{ threadId: number; text: string; replyTo?: number } | null>(null);
  const previewUrls = useRef(new Set<string>());
  const uploadControllers = useRef(new Map<string, AbortController>());

  const revokePreview = useCallback((url: string | undefined) => {
    if (!url) return;
    if (previewUrls.current.delete(url)) URL.revokeObjectURL(url);
  }, []);

  const clearUploads = useCallback(() => {
    for (const ac of uploadControllers.current.values()) ac.abort();
    uploadControllers.current.clear();
    for (const u of previewUrls.current) URL.revokeObjectURL(u);
    previewUrls.current.clear();
    setUploads([]);
  }, []);

  // Load the draft when the thread changes (and flush/abort previous thread state on exit).
  useEffect(() => {
    const d = loadDraft(threadId);
    loadedFor.current = threadId;
    dirtyDraft.current = null;
    setText(d?.text ?? '');
    setViaVoice(false);
    setDeepThink(false);
    clearUploads();
    if (d?.replyTo !== undefined) setReplyTo(threadId, d.replyTo);
    return () => {
      if (dirtyDraft.current) {
        const pending = dirtyDraft.current;
        dirtyDraft.current = null;
        saveDraft(pending.threadId, {
          text: pending.text,
          ...(pending.replyTo !== undefined ? { replyTo: pending.replyTo } : {}),
        });
      }
      for (const ac of uploadControllers.current.values()) ac.abort();
      uploadControllers.current.clear();
      for (const u of previewUrls.current) URL.revokeObjectURL(u);
      previewUrls.current.clear();
    };
  }, [threadId, setReplyTo, clearUploads]);

  // Persist (debounced).
  useEffect(() => {
    // A draft is kept in the browser's storage.
    if (loadedFor.current !== threadId || isPrivate) return;
    // Keep the outgoing draft available until acknowledged, unless a new draft replaces it.
    if (send.isPending && !text && !replyTo) return;
    const draft = { threadId, text, ...(replyTo ? { replyTo } : {}) };
    dirtyDraft.current = draft;
    const t = setTimeout(() => {
      saveDraft(threadId, { text, ...(replyTo ? { replyTo } : {}) });
      if (dirtyDraft.current === draft) dirtyDraft.current = null;
    }, 250);
    return () => clearTimeout(t);
  }, [threadId, isPrivate, text, replyTo, send.isPending]);

  const placeholder = runActive ? (runMode === 'steer' ? 'Steer the reply…' : 'Queue a message…') : `Ask ${name}`;

  // Auto-size the textarea to its text. An empty field is one line whatever its placeholder: a
  // placeholder that wraps (a long assistant name on a phone, or the "opentruffle" fallback shown
  // until settings load) would otherwise count in scrollHeight and leave the field two lines tall.
  const fit = useCallback(() => {
    const el = areaRef.current;
    if (!el) return;
    if (!el.value) {
      el.style.height = '';
      return;
    }
    el.style.height = '0px';
    const vh = window.visualViewport?.height ?? window.innerHeight;
    const extras = extrasRef.current?.offsetHeight ?? 0;
    const available = Math.max(40, vh - extras - 166);
    el.style.height = `${Math.min(el.scrollHeight, composerMaxHeight(vh), available)}px`;
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure whenever the text or placeholder changes
  useLayoutEffect(fit, [text, placeholder, fit]);
  // The same text wraps differently at another width (rotation, fold/unfold, a resized window,
  // the composer growing a Stop button while a reply runs), and the visible height shrinks when
  // the iOS on-screen keyboard opens.
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const extras = extrasRef.current;
    let width = el.clientWidth;
    let height = extras?.offsetHeight ?? 0;
    const ro =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            if (el.clientWidth === width && (extras?.offsetHeight ?? 0) === height) return;
            width = el.clientWidth;
            height = extras?.offsetHeight ?? 0;
            fit();
          });
    ro?.observe(el);
    if (extras) ro?.observe(extras);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', fit);
    window.addEventListener('resize', fit);
    return () => {
      ro?.disconnect();
      vv?.removeEventListener('resize', fit);
      window.removeEventListener('resize', fit);
    };
  }, [fit]);

  useEffect(() => {
    if (replyTo) areaRef.current?.focus();
  }, [replyTo]);

  const addFiles = useCallback(
    (files: File[]) => {
      if (isPrivate) {
        toast.info('A private chat takes no files', { body: 'Attached files are stored on the box.' });
        return;
      }
      const accepted = files.filter((f) => {
        if (f.size > MAX_FILE_BYTES) {
          toast.error(`${f.name} is too large`, {
            body: `Files up to ${formatBytes(MAX_FILE_BYTES)} can be attached.`,
          });
          return false;
        }
        return true;
      });
      for (const f of accepted) {
        const key = `${f.name}-${f.size}-${Math.random().toString(36).slice(2)}`;
        const previewUrl = f.type.startsWith('image/') ? URL.createObjectURL(f) : undefined;
        if (previewUrl) previewUrls.current.add(previewUrl);
        const ac = new AbortController();
        uploadControllers.current.set(key, ac);
        setUploads((u) => [
          ...u,
          { key, name: f.name || 'Pasted image', size: f.size, progress: 0, ...(previewUrl ? { previewUrl } : {}) },
        ]);
        api
          .upload([f], {
            signal: ac.signal,
            onProgress: (p) =>
              setUploads((u) =>
                u.map((x) => (x.key === key ? { ...x, progress: p.total ? p.loaded / p.total : 0 } : x)),
              ),
          })
          .then(([meta]) => {
            uploadControllers.current.delete(key);
            setUploads((u) => u.map((x) => (x.key === key ? { ...x, progress: 1, ...(meta ? { meta } : {}) } : x)));
          })
          .catch((e) => {
            uploadControllers.current.delete(key);
            if ((e as Error)?.name === 'AbortError') return;
            setUploads((u) => u.map((x) => (x.key === key ? { ...x, error: errorMessage(e) } : x)));
          });
      }
    },
    [isPrivate],
  );

  const uploading = uploads.some((u) => !u.meta && !u.error);
  const ready = uploads.filter((u) => u.meta).map((u) => u.meta!.id);
  const canSend = (text.trim().length > 0 || ready.length > 0) && !uploading && !send.isPending;
  const mode: SendMode = runActive ? runMode : 'send';

  const submit = (override?: { text: string; voice: boolean }) => {
    const body = (override?.text ?? text).trim();
    if (!override && !canSend) return;
    if (!body && ready.length === 0) return;
    // A tap on send is the gesture iOS needs before an auto-spoken reply can play.
    unlockAudio();
    const voice = override?.voice ?? viaVoice;
    // Release just this message's fields now. A slow acknowledgement must not erase the next
    // draft, reply or file. Hold-to-talk sends its transcript alongside any existing typed draft.
    if (!override) {
      setText('');
      setViaVoice(false);
      if (!isTouchPrimary()) areaRef.current?.focus({ preventScroll: true });
    }
    const attached = uploads.filter((u) => u.meta);
    setUploads((current) => current.filter((u) => !attached.includes(u)));
    setDeepThink(false);
    setReplyTo(threadId, undefined);
    send.mutate(
      {
        text: body,
        attachmentIds: ready,
        mode,
        voice,
        ...(replyTo ? { replyTo } : {}),
        ...(deepThink ? { reasoning: 'high' as const } : {}),
      },
      {
        onSuccess: () => {
          for (const u of attached) revokePreview(u.previewUrl);
          if (!areaRef.current?.value && !useConvoUi.getState().replyTo[threadId]) {
            dirtyDraft.current = null;
            clearDraft(threadId);
          }
          onSent();
        },
        onError: (e) => {
          // Return unsent content for editing, including any follow-up already typed.
          const unsent = override?.text ?? text;
          if (unsent) setText((current) => (current ? `${unsent}\n\n${current}` : unsent));
          if (voice) setViaVoice(true);
          if (deepThink) setDeepThink(true);
          if (replyTo && !useConvoUi.getState().replyTo[threadId]) setReplyTo(threadId, replyTo);
          setUploads((current) => [...attached, ...current]);
          toast.error('Message not sent', { body: errorMessage(e) });
        },
      },
    );
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape' && replyTo) {
      setReplyTo(threadId, undefined);
      return;
    }
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
    const force = e.metaKey || e.ctrlKey;
    if (force || (!e.shiftKey && !isTouchPrimary())) {
      e.preventDefault();
      submit();
    }
  };

  const onPaste = (e: React.ClipboardEvent) => {
    const files = [...e.clipboardData.files];
    if (files.length > 0) {
      e.preventDefault();
      addFiles(files);
    }
  };

  const setMode = (m: Exclude<SendMode, 'send'>) => {
    setRunMode(m);
    writePref(RUN_MODE_PREF, m);
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a drop target for files; attaching also works from the + menu and by paste
    <div
      className="relative flex flex-col gap-2"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        if (e.dataTransfer.files.length === 0) return;
        e.preventDefault();
        setDragging(false);
        addFiles([...e.dataTransfer.files]);
      }}
    >
      <div ref={extrasRef} className="composer-extras">
        <AnimatePresence initial={false}>
          {runActive ? (
            <motion.div
              key="modes"
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 6 }}
              className="flex items-center gap-2 pl-1"
            >
              <div
                role="radiogroup"
                aria-label="While it is answering"
                className="glass flex rounded-full p-0.5 text-[13px]"
              >
                {(['steer', 'queue'] as const).map((m) => (
                  // biome-ignore lint/a11y/useSemanticElements: a segmented control styled as pills
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={runMode === m}
                    onClick={() => setMode(m)}
                    className={cx(
                      "relative rounded-full px-3 py-1 font-medium transition-colors [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:inset-x-0 [@media(pointer:coarse)]:after:-inset-y-2 [@media(pointer:coarse)]:after:content-['']",
                      runMode === m ? 'bg-ink text-canvas' : 'text-ink-2 hover:text-ink',
                    )}
                  >
                    {m === 'steer' ? 'Steer' : 'Queue'}
                  </button>
                ))}
              </div>
              <span className="composer-mode-help text-[12.5px] text-ink-2">
                {runMode === 'steer' ? 'Adjusts the reply in progress' : 'Sends after this reply'}
              </span>
            </motion.div>
          ) : null}
        </AnimatePresence>

        {isPrivate ? <PrivateChatPill /> : null}

        {replyTo ? <ReplyPreview nodeId={replyTo} onClear={() => setReplyTo(threadId, undefined)} /> : null}

        {deepThink ? (
          <div
            className="glass flex items-center gap-2 rounded-[18px] py-1.5 pr-1.5 pl-3.5 text-[13.5px]"
            data-testid="deep-think-pill"
          >
            <Sparkle size={14} weight="fill" className="shrink-0 text-accent" />
            <span className="min-w-0 flex-1 truncate text-ink">Deep thinking for next message</span>
            <IconButton label="Cancel deep thinking" size="sm" onClick={() => setDeepThink(false)}>
              <X size={14} />
            </IconButton>
          </div>
        ) : null}

        {uploads.length > 0 ? (
          <ul className="no-scrollbar flex gap-2 overflow-x-auto pb-0.5" aria-label="Attachments">
            {uploads.map((u) => (
              <li
                key={u.key}
                className={cx(
                  'glass relative flex h-14 shrink-0 items-center gap-2 overflow-hidden rounded-[16px] pr-2',
                  u.previewUrl ? 'pl-0' : 'pl-3',
                  u.error && 'border-stop/40',
                )}
                data-testid="upload"
                data-state={u.error ? 'error' : u.meta ? 'done' : 'uploading'}
              >
                {u.previewUrl ? <img src={u.previewUrl} alt="" className="h-full w-14 object-cover" /> : null}
                <span className="max-w-36 min-w-0">
                  <span className="block truncate text-[13px] font-medium text-ink">{u.name}</span>
                  <span className={cx('block text-[11.5px]', u.error ? 'text-stop' : 'text-ink-3')}>
                    {u.error ?? (u.meta ? formatBytes(u.size) : `${Math.round(u.progress * 100)}%`)}
                  </span>
                </span>
                {!u.meta && !u.error ? <Spinner size={14} className="text-accent" /> : null}
                <IconButton
                  label={`Remove ${u.name}`}
                  size="sm"
                  onClick={() => {
                    uploadControllers.current.get(u.key)?.abort();
                    uploadControllers.current.delete(u.key);
                    revokePreview(u.previewUrl);
                    setUploads((list) => list.filter((x) => x.key !== u.key));
                  }}
                >
                  <X size={13} />
                </IconButton>
                {!u.meta && !u.error ? (
                  <span
                    className="absolute bottom-0 left-0 h-0.5 bg-accent transition-[width]"
                    style={{ width: `${Math.round(u.progress * 100)}%` }}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <div className="relative">
        <QuickMenu
          open={quickOpen}
          onClose={() => setQuick(false)}
          lead={[
            ...(isPrivate
              ? []
              : [
                  { id: 'attach', label: 'Attach files', icon: Paperclip, run: () => fileRef.current?.click() },
                  { id: 'photo', label: 'Take a photo', icon: Camera, run: () => cameraRef.current?.click() },
                ]),
            {
              id: 'deep-think',
              label: deepThink ? 'Standard thinking' : 'Think harder',
              icon: Sparkle,
              run: () => setDeepThink((v) => !v),
            },
          ]}
        />
        <AskCapsule className={cx(dragging && 'shadow-[0_0_0_2px_var(--accent),var(--shadow-float)]')}>
          <IconButton
            label="Quick actions"
            onClick={() => setQuick(!quickOpen)}
            aria-haspopup="menu"
            aria-expanded={quickOpen}
          >
            <Plus size={20} weight="bold" className={cx('transition-transform', quickOpen && 'rotate-45')} />
          </IconButton>
          {isPrivate ? null : <PrivateChatButton />}
          <label htmlFor={`composer-${threadId}`} className="sr-only">
            Message {name}
          </label>
          <textarea
            ref={areaRef}
            id={`composer-${threadId}`}
            data-bar-field=""
            rows={1}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setViaVoice(false);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            placeholder={placeholder}
            enterKeyHint={isTouchPrimary() ? 'enter' : 'send'}
            className="composer-field no-scrollbar max-h-[38dvh] min-h-10 min-w-0 flex-1 resize-none bg-transparent px-1 py-[9px] text-[16px] leading-[22px] text-ink outline-none placeholder:text-ink-3"
          />
          {/* On a phone, Stop and Send together leave no room for the text: the mic steps aside
              until the draft is sent or cleared. */}
          <VoiceInput
            key={threadId}
            stepAside={runActive && (canSend || send.isPending)}
            onTranscript={(t, how) => {
              if (how === 'hold' && !send.isPending && !uploading) {
                submit({ text: t, voice: true });
                return;
              }
              setText((cur) => (cur.trim() ? `${cur.trimEnd()} ${t}` : t));
              setViaVoice(true);
              areaRef.current?.focus();
            }}
          />
          {runActive ? (
            <IconButton
              label="Stop"
              tone="stop"
              onClick={onInterrupt}
              disabled={interrupting}
              data-testid="interrupt"
              className={cx(!canSend && 'mr-0')}
            >
              {interrupting ? <Spinner size={14} /> : <Stop size={15} weight="fill" />}
            </IconButton>
          ) : null}
          {!runActive || canSend || send.isPending ? (
            <IconButton
              label={runActive ? (runMode === 'steer' ? 'Steer' : 'Queue') : 'Send'}
              tone="accent"
              disabled={!canSend}
              onClick={() => submit()}
              data-testid="send"
              className={cx(!canSend && 'bg-accent-soft text-ink-3')}
            >
              {send.isPending ? <Spinner size={15} /> : <ArrowUp size={18} weight="bold" />}
            </IconButton>
          ) : null}
        </AskCapsule>
      </div>

      <input
        ref={fileRef}
        type="file"
        multiple
        hidden
        data-testid="file-input"
        onChange={(e) => {
          addFiles([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />
      <input
        ref={cameraRef}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        onChange={(e) => {
          addFiles([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />
    </div>
  );
}

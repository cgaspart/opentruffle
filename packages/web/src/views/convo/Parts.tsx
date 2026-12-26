import type { AttachmentMeta, Citation, LinkPreview } from '@opentruffle/shared';
import { ArrowBendUpLeft, BookOpenText, FileText, LinkSimple, Quotes } from '@phosphor-icons/react';
import { useNavigate } from '@tanstack/react-router';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import { cx } from '../../components/ui/cx';
import { api } from '../../lib/api';
import { useNode } from '../../lib/convo';
import { isHttpUrl, isLocalImageSrc } from '../../lib/markdown';
import { formatBytes, formatSeparator } from '../../lib/time';
import { quoteText } from './format';

/** "Sources" chip with a popover of quoted citations (§1.2 C6). */
export function SourcesChip({ citations }: { citations: Citation[] }) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as globalThis.Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  if (citations.length === 0) return null;
  const apps = [...new Set(citations.map((c) => c.app_id ?? c.owner_type))].slice(0, 3);
  return (
    <div ref={ref} className="relative inline-block">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex h-8 items-center gap-2 rounded-full border border-line bg-glass px-2.5 pr-3 text-[13px] font-medium text-ink-2 transition-colors hover:text-ink"
      >
        <span className="flex -space-x-1.5">
          {apps.map((a) => (
            <span
              key={a}
              className="flex size-5 items-center justify-center rounded-full border border-[var(--glass-edge)] bg-accent-soft text-[10px] font-semibold text-accent uppercase"
            >
              {a.slice(0, 1)}
            </span>
          ))}
        </span>
        Sources {citations.length}
      </button>
      <AnimatePresence>
        {open && (
          <motion.ul
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 4 }}
            transition={{ duration: 0.16 }}
            className="glass-strong absolute bottom-[calc(100%+8px)] left-0 z-20 max-h-[min(50dvh,calc(var(--viewport-h)-var(--keyboard-inset,0px)-10rem))] w-[min(380px,calc(100vw-max(32px,env(safe-area-inset-left)+env(safe-area-inset-right)+16px)))] overflow-y-auto rounded-[22px] p-1.5"
          >
            {citations.map((c, i) => {
              const canJump = c.node_id !== undefined && c.thread_id !== undefined;
              const body = (
                <>
                  <span className="flex items-center gap-2 text-[12.5px] text-ink-3">
                    <BookOpenText size={14} />
                    <span className="truncate">{c.title ?? c.app_id ?? c.owner_type}</span>
                    {c.occurred_at ? <span className="ml-auto shrink-0">{formatSeparator(c.occurred_at)}</span> : null}
                  </span>
                  {c.quote ? (
                    <span className="mt-1 block font-serif text-[15px] text-ink italic">“{c.quote}”</span>
                  ) : null}
                </>
              );
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: one source can be cited twice; the list never reorders
                <li key={`${c.owner_type}:${c.owner_id}:${i}`}>
                  {canJump ? (
                    <button
                      type="button"
                      className="block w-full rounded-[16px] px-3 py-2.5 text-left hover:bg-accent-soft"
                      onClick={() => {
                        setOpen(false);
                        void navigate({
                          to: '/convo/$threadId',
                          params: { threadId: String(c.thread_id) },
                          search: { node: c.node_id },
                        });
                      }}
                    >
                      {body}
                    </button>
                  ) : c.uri && isHttpUrl(c.uri) ? (
                    <a
                      href={c.uri}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="block rounded-[16px] px-3 py-2.5 hover:bg-accent-soft"
                    >
                      {body}
                    </a>
                  ) : (
                    <div className="px-3 py-2.5">{body}</div>
                  )}
                </li>
              );
            })}
          </motion.ul>
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * Link preview card (C14). Previews come from fetched pages, so they are untrusted: only http(s)
 * targets become links, and the preview image is shown only when the box stored it as an
 * attachment. A third-party image URL is never loaded (that would reach the open internet from
 * the browser without a click, around the box's air-gap and zero-telemetry promises).
 */
export function LinkCard({ preview }: { preview: LinkPreview }) {
  const href = isHttpUrl(preview.url) ? preview.url : null;
  let host = preview.site_name ?? '';
  try {
    host ||= href ? new URL(href).hostname.replace(/^www\./, '') : '';
  } catch {
    // keep site_name
  }
  const image = preview.image_url && isLocalImageSrc(preview.image_url) ? preview.image_url : null;
  const body = (
    <>
      {image ? <img src={image} alt="" loading="lazy" className="w-28 shrink-0 object-cover sm:w-36" /> : null}
      <span className="min-w-0 flex-1 p-3.5">
        <span className="flex items-center gap-1.5 text-[12px] text-ink-3">
          <LinkSimple size={13} /> {host}
        </span>
        <span className="mt-1 line-clamp-2 block font-medium text-[14.5px] text-ink group-hover:underline">
          {preview.title ?? preview.url}
        </span>
        {preview.description ? (
          <span className="mt-0.5 line-clamp-2 block text-[13px] text-ink-2">{preview.description}</span>
        ) : null}
      </span>
    </>
  );
  const cls = 'glass group flex max-w-[460px] overflow-hidden rounded-[20px]';
  return href ? (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cx(cls, 'transition-transform hover:-translate-y-px')}
      data-testid="link-card"
    >
      {body}
    </a>
  ) : (
    <div className={cls} data-testid="link-card">
      {body}
    </div>
  );
}

export function AttachmentRow({
  attachments,
  align = 'start',
}: {
  attachments: AttachmentMeta[];
  align?: 'start' | 'end';
}) {
  if (attachments.length === 0) return null;
  const images = attachments.filter((a) => a.mime.startsWith('image/'));
  const files = attachments.filter((a) => !a.mime.startsWith('image/'));
  return (
    <div className={cx('flex flex-col gap-2', align === 'end' ? 'items-end' : 'items-start')} data-testid="attachments">
      {images.length > 0 ? (
        <div className={cx('flex flex-wrap gap-2', align === 'end' && 'justify-end')}>
          {images.map((a) => (
            <a
              key={a.id}
              href={api.attachmentUrl(a.id)}
              target="_blank"
              rel="noopener noreferrer"
              className="block overflow-hidden rounded-[18px] border border-[var(--glass-edge)] shadow-float"
            >
              <img
                src={api.attachmentUrl(a.id, a.thumb_id ? 'thumb' : 'full')}
                alt={a.caption ?? a.filename ?? 'Image'}
                loading="lazy"
                className="h-36 max-w-[240px] object-cover"
              />
            </a>
          ))}
        </div>
      ) : null}
      {files.map((a) => (
        <a
          key={a.id}
          href={api.attachmentUrl(a.id)}
          target="_blank"
          rel="noopener noreferrer"
          className="glass flex max-w-[320px] items-center gap-2.5 rounded-[16px] py-2 pr-3.5 pl-2.5 text-[13.5px] hover:bg-glass-strong"
        >
          <span className="flex size-8 items-center justify-center rounded-[10px] bg-accent-soft text-accent">
            <FileText size={17} weight="duotone" />
          </span>
          <span className="min-w-0">
            <span className="block truncate font-medium text-ink">{a.filename ?? 'File'}</span>
            <span className="block text-[12px] text-ink-3">{formatBytes(a.bytes)}</span>
          </span>
        </a>
      ))}
    </div>
  );
}

/** The message a reply quotes (C14). Loads the node if it is not on screen. */
export function QuotedSource({ nodeId, onJump }: { nodeId: number; onJump?: (id: number) => void }) {
  const { data: node, isError } = useNode(nodeId);
  const text = isError ? 'Original message unavailable' : node ? quoteText(node) || 'Attachment' : '…';
  return (
    <button
      type="button"
      onClick={() => onJump?.(nodeId)}
      className="flex max-w-full items-start gap-1.5 rounded-[14px] px-2 py-1 text-left text-[13px] text-ink-3 hover:bg-accent-soft hover:text-ink-2"
    >
      <ArrowBendUpLeft size={14} className="mt-0.5 shrink-0" />
      <span className="line-clamp-2">
        {node?.role === 'assistant' ? <Quotes size={11} className="mr-1 inline" weight="fill" /> : null}
        {text}
      </span>
    </button>
  );
}

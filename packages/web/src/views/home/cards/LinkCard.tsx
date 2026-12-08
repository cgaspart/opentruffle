import { ArrowSquareOut, Globe, Paperclip } from '@phosphor-icons/react';
import { api } from '../../../lib/api';
import { CardImage } from '../CardImage';
import { hostOf } from '../format';
import { classifyHref } from '../links';
import type { CardRendererProps } from './types';

type Attachment = NonNullable<CardRendererProps<'link'>['data']['attachments']>[number];

function attachmentHref(a: Attachment): string | null {
  if (a.attachment_id) return api.attachmentUrl(a.attachment_id);
  if (a.url) {
    const t = classifyHref(a.url);
    return t.kind === 'external' || t.kind === 'server' ? t.url : null;
  }
  return null;
}

/** A link with its preview and attachments (H3 "link with attachments"). */
export function LinkCard({ data }: CardRendererProps<'link'>) {
  const target = classifyHref(data.url);
  const href = target.kind === 'external' || target.kind === 'server' ? target.url : null;
  const host =
    data.site_name ??
    (target.kind === 'external' ? hostOf(target.url) : target.kind === 'server' ? 'Your box' : null) ??
    '';
  const title = data.title ?? null;
  const attachments = data.attachments ?? [];

  const text = (
    <span className="block px-3.5 py-3">
      <span className="flex items-center gap-1.5 text-[12px] text-ink-3">
        <Globe size={13} /> <span className="truncate">{host}</span>
        {href ? <ArrowSquareOut size={12} className="ml-auto shrink-0" aria-label="(opens a new tab)" /> : null}
      </span>
      {title ? (
        <span className="mt-1 line-clamp-2 block font-medium text-[14.5px] text-ink group-hover/link:underline">
          {title}
        </span>
      ) : null}
      {data.description ? (
        <span className="mt-0.5 line-clamp-3 block text-[13px] text-ink-2">{data.description}</span>
      ) : null}
    </span>
  );

  return (
    <div data-testid="link-card" className="flex flex-col gap-2">
      <div className="overflow-hidden rounded-[18px] bg-[color-mix(in_oklab,var(--glass-strong)_70%,transparent)] ring-1 ring-[var(--line)]">
        {/* The image sits outside the link: an unloaded outside image is itself a "Show" button. */}
        {data.image_url ? (
          <CardImage src={data.image_url} alt="" seed={data.url} className="aspect-[1.91/1] w-full" />
        ) : null}
        {href ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="group/link block transition-colors hover:bg-accent-soft/40"
            onClick={(e) => e.stopPropagation()}
          >
            {text}
          </a>
        ) : (
          text
        )}
      </div>
      {attachments.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5" aria-label="Attachments">
          {attachments.map((a) => {
            const ah = attachmentHref(a);
            const chip = (
              <>
                <Paperclip size={13} className="shrink-0" />
                <span className="truncate">{a.name}</span>
              </>
            );
            const cls =
              'inline-flex max-w-full items-center gap-1.5 rounded-full border border-line bg-glass px-2.5 py-1 text-[12.5px] text-ink-2';
            return (
              <li key={a.attachment_id ?? a.url ?? a.name} className="min-w-0">
                {ah ? (
                  <a
                    href={ah}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`${cls} hover:text-ink`}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {chip}
                  </a>
                ) : (
                  <span className={cls}>{chip}</span>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

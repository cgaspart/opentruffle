import { useMemo } from 'react';
import { cx } from '../../../components/ui/cx';
import { renderMarkdown } from '../../../lib/markdown';
import type { CardRendererProps } from './types';

/** Free text from the assistant: markdown in the assistant's serif voice (sanitised). */
export function TextCard({ data, focused }: CardRendererProps<'text'>) {
  const html = useMemo(() => (data.markdown ? renderMarkdown(data.markdown) : ''), [data.markdown]);
  if (!html) return null;
  return (
    <div
      data-testid="text-card"
      className={cx(
        'prose-ot text-[16.5px] leading-[1.55] text-ink-2 [&_strong]:text-ink',
        !focused && 'line-clamp-[9]',
      )}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitised by DOMPurify in renderMarkdown
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

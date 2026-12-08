import { Copy, DownloadSimple } from '@phosphor-icons/react';
import { useState } from 'react';
import { Button } from '../../../components/ui/Button';

/** The ten one-time recovery codes with copy and download (shown once, §1.6 D7). */
export function RecoveryCodeList({ codes }: { codes: readonly string[] }) {
  const [copied, setCopied] = useState(false);
  const text = codes.join('\n');
  const download = () => {
    const url = URL.createObjectURL(new Blob([`opentruffle recovery codes\n\n${text}\n`], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'opentruffle-recovery-codes.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <div className="flex flex-col gap-3">
      <ol
        data-testid="recovery-code-list"
        className="grid grid-cols-2 gap-x-6 gap-y-2 rounded-[20px] bg-glass-strong px-5 py-4 font-mono text-[15px] text-ink"
      >
        {codes.map((c, i) => (
          <li key={c} className="flex gap-2 tabular-nums">
            <span className="w-5 text-right text-ink-3">{i + 1}.</span>
            <span>{c}</span>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          icon={<Copy size={14} />}
          onClick={() =>
            void navigator.clipboard
              ?.writeText(text)
              .then(() => setCopied(true))
              .catch(() => setCopied(false))
          }
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
        <Button size="sm" icon={<DownloadSimple size={14} />} onClick={download}>
          Download
        </Button>
      </div>
    </div>
  );
}

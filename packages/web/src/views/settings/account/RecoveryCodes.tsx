import { Copy, DownloadSimple } from '@phosphor-icons/react';
import { Button } from '../../../components/ui/Button';
import { COPY_LABEL, useCopy } from '../ui';

/** The ten one-time recovery codes with copy and download (shown once, §1.6 D7). */
export function RecoveryCodeList({ codes }: { codes: readonly string[] }) {
  const [copyState, copy] = useCopy();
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
    <div className="@container flex flex-col gap-3">
      {/* Two columns only where two whole codes fit side by side (a phone sheet is too narrow):
          a code never breaks at its hyphens. */}
      <ol
        data-testid="recovery-code-list"
        className="grid @sm:grid-cols-2 grid-cols-1 gap-x-5 gap-y-2 rounded-[20px] bg-glass-strong px-5 py-4 font-mono text-[15px] text-ink"
      >
        {codes.map((c, i) => (
          <li key={c} className="flex gap-2 tabular-nums">
            <span className="w-[3ch] shrink-0 text-right text-ink-3">{i + 1}.</span>
            <span className="whitespace-nowrap">{c}</span>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" icon={<Copy size={14} />} onClick={() => copy(text)}>
          {COPY_LABEL[copyState]}
        </Button>
        <Button size="sm" icon={<DownloadSimple size={14} />} onClick={download}>
          Download
        </Button>
      </div>
    </div>
  );
}

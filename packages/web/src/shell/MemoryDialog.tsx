import { useMutation } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Button } from '../components/ui/Button';
import { TextArea, TextField } from '../components/ui/Field';
import { Dialog } from '../components/ui/Overlay';
import { api } from '../lib/api';
import { useUiStore } from '../lib/stores';
import { errorMessage, toast } from '../lib/toast';

export function parseTags(raw: string): string[] {
  const seen = new Set<string>();
  for (const t of raw.split(/[,#\n]/)) {
    const tag = t.trim().toLowerCase().replace(/\s+/g, '-');
    if (tag) seen.add(tag);
  }
  return [...seen];
}

/** `+` → Create memory (§1.4 L9). */
export function MemoryDialog() {
  const open = useUiStore((s) => s.memoryDialogOpen);
  const setOpen = useUiStore((s) => s.setMemoryDialog);
  const [text, setText] = useState('');
  const [tags, setTags] = useState('');
  useEffect(() => {
    if (open) {
      setText('');
      setTags('');
    }
  }, [open]);
  const save = useMutation({
    mutationFn: () => api.call('POST /memory/items', { body: { text: text.trim(), tags: parseTags(tags) } }),
    onSuccess: () => {
      setOpen(false);
      toast.success('Memory saved');
    },
    onError: (e) => toast.error('Memory not saved', { body: errorMessage(e) }),
  });
  return (
    <Dialog open={open} onClose={() => setOpen(false)} title="Create memory">
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) save.mutate();
        }}
      >
        <TextArea
          label="What should it remember?"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Ada prefers calls after 4pm on weekdays."
          data-autofocus
          required
        />
        <TextField
          label="Tags"
          value={tags}
          onChange={(e) => setTags(e.target.value)}
          placeholder="people, ada"
          hint="Separate tags with commas."
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={save.isPending} disabled={!text.trim()}>
            Save memory
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

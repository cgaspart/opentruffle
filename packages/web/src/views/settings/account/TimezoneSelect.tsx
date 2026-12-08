import { useEffect, useMemo, useState } from 'react';
import { clockIn, timezoneOptions } from '../../onboarding/flow';
import { Select } from '../ui';

/** IANA time zone picker with the current local time in the chosen zone. */
export function TimezoneSelect({
  id,
  value,
  onChange,
  disabled,
}: {
  id?: string;
  value: string;
  onChange: (tz: string) => void;
  disabled?: boolean;
}) {
  const zones = useMemo(() => timezoneOptions(value), [value]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const h = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(h);
  }, []);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        options={zones.map((z) => ({ value: z, label: z.replace(/_/g, ' ') }))}
        className="max-w-[18rem]"
      />
      <span className="text-[13.5px] text-ink-3 tabular-nums">{clockIn(value, now)} there now</span>
    </div>
  );
}

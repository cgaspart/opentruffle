import { cx } from '../../../components/ui/cx';
import { type ColumnFormat, deltaTone, formatCell, toneClass } from '../format';
import type { CardRendererProps } from './types';

/** Rows shown on the canvas; focusing the card shows them all. */
const PREVIEW_ROWS = 6;
const NUMERIC: ReadonlySet<ColumnFormat> = new Set(['number', 'currency', 'percent', 'delta']);

/** Alert tables such as a watchlist (H3): compact, right-aligned figures, coloured deltas. */
export function TableCard({ data, focused, timeZone }: CardRendererProps<'table'>) {
  const rows = focused ? data.rows : data.rows.slice(0, PREVIEW_ROWS);
  const hidden = data.rows.length - rows.length;
  return (
    <div data-testid="table-card">
      <div className="-mx-1 overflow-x-auto">
        <table className="w-full border-collapse text-[13.5px]">
          <thead>
            <tr>
              {data.columns.map((c) => {
                const align = c.align ?? (c.format && NUMERIC.has(c.format) ? 'right' : 'left');
                return (
                  <th
                    key={c.key}
                    scope="col"
                    className={cx(
                      'border-b border-line px-1 pb-1.5 text-[11.5px] font-medium tracking-[0.02em] whitespace-nowrap text-ink-3 uppercase',
                      align === 'right' ? 'text-right' : align === 'center' ? 'text-center' : 'text-left',
                    )}
                  >
                    {c.label}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              // Rows have no ids in the contract; position is their identity.
              // biome-ignore lint/suspicious/noArrayIndexKey: see above
              <tr key={i} className="border-b border-line last:border-0">
                {data.columns.map((c, j) => {
                  const v = row[c.key];
                  const align = c.align ?? (c.format && NUMERIC.has(c.format) ? 'right' : 'left');
                  return (
                    <td
                      key={c.key}
                      className={cx(
                        'px-1 py-[7px] align-baseline',
                        align === 'right'
                          ? 'text-right tabular-nums'
                          : align === 'center'
                            ? 'text-center'
                            : 'text-left',
                        j === 0 ? 'font-medium text-ink' : 'text-ink-2',
                        c.format === 'delta' && cx('font-medium', toneClass(deltaTone(v))),
                        c.format && NUMERIC.has(c.format) && 'whitespace-nowrap',
                      )}
                    >
                      {formatCell(v, c.format, row, undefined, timeZone)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {hidden > 0 || data.caption ? (
        <p className="mt-2 text-[12.5px] text-ink-3">
          {data.caption}
          {hidden > 0 ? `${data.caption ? ' · ' : ''}${hidden} more` : null}
        </p>
      ) : null}
    </div>
  );
}

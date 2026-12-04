import { useEffect, useState, type ReactNode } from 'react';

// DV-8 (4 Dec 2026): every list shows 25 rows at first and "Show 25 more" below, so a long list (e.g. "All", 167 rows)
// stays short on a phone. A new list (another filter or search) starts again at 25.
export const PAGE = 25;
export function useShown<T>(rows: T[], step = PAGE): [T[], ReactNode] {
  const [n, setN] = useState(step);
  useEffect(() => setN(step), [rows, step]);
  const more = rows.length > n
    ? <p className="more"><button type="button" onClick={() => setN(n + step)}>Show {Math.min(step, rows.length - n)} more</button> <span className="muted small">{n} of {rows.length} shown</span></p>
    : null;
  return [rows.slice(0, n), more];
}

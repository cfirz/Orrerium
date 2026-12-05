// Shared compound-duration formatter: "45s", "3m 20s", "14m", "21h 30m".
// For elapsed durations only - the relative-time helpers ("5m ago", "in 2h")
// in the panels have different semantics and stay where they are.
export function fmtDur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) {
    const rs = s % 60;
    return m >= 10 || rs === 0 ? `${m}m` : `${m}m ${rs}s`;
  }
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm === 0 ? `${h}h` : `${h}h ${rm}m`;
}

// Compact token counts: "0", "940", "12.3k", "4.1M". Exact figures go in a
// title attribute next to wherever this is shown.
export function fmtTokens(n) {
  const v = Math.max(0, Math.round(n ?? 0));
  if (v < 1000) return String(v);
  const [div, unit] = v < 999_500 ? [1e3, 'k'] : v < 999_500_000 ? [1e6, 'M'] : [1e9, 'B'];
  const x = v / div;
  return `${x < 100 ? x.toFixed(1).replace(/\.0$/, '') : Math.round(x)}${unit}`;
}

// The four counters as one exact line, for tooltips. "fresh" input is what the
// model read uncached (plain input plus what it wrote to the cache).
export function tokenTitle(t) {
  const n = (v) => (v ?? 0).toLocaleString('en-US');
  return `input ${n(t?.input)} · cache write ${n(t?.cacheWrite)} · cache read ${n(t?.cacheRead)} · output ${n(t?.output)}`;
}

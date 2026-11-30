/** Scrolls to an element (smooth unless the user prefers reduced motion) and moves focus. */
export function goTo(sel: string, focusSel = sel) {
  const el = document.querySelector<HTMLElement>(sel);
  if (!el) return;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  document.querySelector<HTMLElement>(focusSel)?.focus({ preventScroll: true });
}

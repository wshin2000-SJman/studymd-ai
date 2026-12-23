// Tiny DOM helpers and the app's look (slate colours, 11–12 px), as inline styles:
// the app's Tailwind CSS only has the classes the app itself uses.

// The app's theme colours (CSS variables set per theme, see frontend/src/index.css), with the
// default dark values as fallback, so the panel follows the sepia/dark themes like the app does.
const v = (name: string, fallback: string) => `rgb(var(--c-${name}, ${fallback}))`;

export const C = {
  bg: v('slate-900', '15 23 42'),
  bg2: v('slate-800', '30 41 59'),
  border: v('slate-700', '51 65 85'),
  text: v('slate-300', '203 213 225'),
  dim: v('slate-400', '148 163 184'),
  bright: v('slate-100', '241 245 249'),
  accent: v('accent-500', '99 102 241'),
  warn: '#d97706', // amber-600: readable on light and dark backgrounds
  danger: '#dc2626', // red-600
};

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  style: Partial<CSSStyleDeclaration> = {},
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  Object.assign(e.style, style);
  if (text !== undefined) e.textContent = text;
  return e;
}

export function button(text: string, primary = false): HTMLButtonElement {
  const b = h('button', {
    border: `1px solid ${primary ? C.accent : C.border}`,
    background: primary ? C.accent : C.bg2,
    color: primary ? '#fff' : C.text,
    borderRadius: '6px',
    padding: '3px 10px',
    fontSize: '12px',
    cursor: 'pointer',
    lineHeight: '1.4',
  }, text);
  b.type = 'button';
  return b;
}

export function input(type = 'text'): HTMLInputElement {
  const i = h('input', {
    width: '100%',
    boxSizing: 'border-box',
    background: C.bg2,
    border: `1px solid ${C.border}`,
    borderRadius: '6px',
    color: C.bright,
    fontSize: '12px',
    padding: '4px 6px',
  });
  i.type = type;
  return i;
}

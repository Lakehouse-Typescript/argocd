/** Text with the colours of a terminal. */
import { paletteColor, type StyledText, type TextStyle } from '../lib/ansi.ts';

const colorOf = (color: number | string | undefined): string | undefined => {
  if (typeof color !== 'number') return color;
  return color < 16 ? `var(--ansi-${color})` : paletteColor(color);
};

/** The styles of the browser for a style of a terminal. */
export function cssOf(style: TextStyle): Record<string, string | number> {
  const front = colorOf(style.color);
  const back = colorOf(style.background);
  const color = style.isInverse ? (back ?? 'var(--terminal-back)') : front;
  const background = style.isInverse ? (front ?? 'currentcolor') : back;
  return {
    ...(color ? { color } : {}),
    // The colour of the text is changed at the same time, so its old value has to be named.
    ...(background
      ? { background: background === 'currentcolor' ? 'var(--terminal-text)' : background }
      : {}),
    ...(style.isBold ? { fontWeight: 700 } : {}),
    ...(style.isDim ? { opacity: 0.75 } : {}),
    ...(style.isItalic ? { fontStyle: 'italic' } : {}),
    ...(style.isUnderlined ? { textDecoration: 'underline' } : {}),
  };
}

export const Styled = ({ parts }: { parts: readonly StyledText[] }) => (
  <>
    {parts.map(({ text, style }, index) => (
      <span key={index} style={cssOf(style)}>
        {text}
      </span>
    ))}
  </>
);

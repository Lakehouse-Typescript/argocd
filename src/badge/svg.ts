/** Draws status badges with the look of the original. */
import { LOGO } from './logo.ts';

/** Colours of the user interface. */
export const COLORS = {
  blue: 'rgb(16, 61, 102)',
  green: 'rgb(11, 97, 42)',
  purple: 'rgb(115, 31, 77)',
  orange: 'rgb(189, 115, 0)',
  red: 'rgb(167, 46, 38)',
  grey: 'rgb(41, 52, 61)',
} as const;

/** One half of a badge. */
export interface BadgePart {
  readonly text: string;
  readonly color: string;
}

/** What a badge shows. */
export interface BadgeContent {
  readonly left: BadgePart;
  readonly right: BadgePart;
  /** In a third part, coloured like the right one. An empty text only makes room. */
  readonly revision?: string;
  /** Above the other parts. */
  readonly title?: string;
  /** In pixels; by default what the parts need. */
  readonly width?: number;
}

const LEFT_WIDTH = 77;
const ROW_HEIGHT = 20;
const WIDTH = 131;
const WIDTH_WITH_REVISION = 192;
const WIDTH_WITH_LONG_REVISION = 400;
const SHORT_REVISION = 7;
/** Width of a letter in the title. */
const TITLE_LETTER = 6;
/** Width of a letter in a revision, in tenths of a pixel. */
const REVISION_LETTER = 62;

const ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&#34;',
  "'": '&#39;',
};
const escapeText = (text: string): string => text.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);

function defaultWidth(revision: string | undefined): number {
  if (!revision) return WIDTH;
  return revision.length > SHORT_REVISION ? WIDTH_WITH_LONG_REVISION : WIDTH_WITH_REVISION;
}

/** The measures of a badge in pixels, but those of texts in tenths of them. */
function measuresOf({ revision, title = '', width }: BadgeContent) {
  const inner = width ?? defaultWidth(revision);
  const isFitted = width !== undefined || Boolean(revision);
  const outer = title === '' ? inner : Math.max(title.length * TITLE_LETTER, inner);
  const standard = { right: 57, revision: 62, revisionText: 1560 };
  if (isFitted && revision === undefined) standard.right = inner - LEFT_WIDTH;
  if (isFitted && revision !== undefined) {
    standard.revision = inner - WIDTH;
    standard.revisionText = WIDTH * 10 + Math.trunc(((revision.length + 1) * REVISION_LETTER) / 2);
  }
  if (title === '')
    return { ...standard, width: inner, title: 0, height: ROW_HEIGHT, top: 0, text: 130, logo: 2 };
  const right = outer - LEFT_WIDTH;
  return { ...standard, right, width: outer, title: outer, height: 40, top: ROW_HEIGHT, text: 330, logo: 22 };
}

/** The badge as an SVG image. */
export function drawBadge(content: BadgeContent): string {
  const { left, right, revision = '', title = '' } = content;
  const at = measuresOf(content);
  const revisionDisplay = revision === '' ? 'none' : 'inline';
  const revisionColor = revision === '' ? '#4c1' : right.color;
  const revisionText = revision === '' ? '' : `(${revision})`;
  return `<svg width="${at.width}" height="${at.height}" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" >

    <clipPath id="roundedCorners">
        <rect width="100%" height="100%" rx="3" opacity="1" />
    </clipPath>

    <g clip-path="url(#roundedCorners)">
        <rect id="titleRect" fill="#29343D" x="0" y="0" width="${at.title}" height="20" />
        <rect id="leftRect" fill="${left.color}" x="0" y="${at.top}" width="76" height="20" />
        <rect id="rightRect" fill="${right.color}" x="77" y="${at.top}" width="${at.right}" height="20" />
        <rect id="revisionRect" fill="${revisionColor}" x="131" y="${at.top}" width="${at.revision}" height="20" display="${revisionDisplay}"/>
    </g>

    <g fill="#fff" text-anchor="middle" font-family="DejaVu Sans, sans-serif" font-size="90">
       <image x="5" y="${at.logo}" width="14" height="14" xlink:href="data:image/png;base64,${LOGO}"/>
        <text id="titleText" x="100" y="130" transform="scale(.1)" text-anchor="start" letter-spacing="-2">${escapeText(title)}</text>
        <text id="leftText" x="475" y="${at.text}" transform="scale(.1)" text-anchor="middle" letter-spacing="-2">${escapeText(left.text)}</text>
        <text id="rightText" x="1035" y="${at.text}" transform="scale(.1)" text-anchor="middle" letter-spacing="-2">${escapeText(right.text)}</text>
        <text id="revisionText" x="${at.revisionText}" y="${at.text}" font-family="monospace" transform="scale(.1)" font-size="100" letter-spacing="2" display="${revisionDisplay}">${escapeText(revisionText)}</text>
    </g>
</svg>
`;
}

/**
 * Looks for problems of accessibility in a page. It is bundled and run in the page, and leaves its functions in
 * `pageChecks`. Files that use the document end in `.tsx`, see `src/ui/browser.tsx`.
 */

type Color = readonly [red: number, green: number, blue: number, alpha: number];

const canvas = document.createElement('canvas');
canvas.width = 1;
canvas.height = 1;
const pen = canvas.getContext('2d', { willReadFrequently: true });
const known = new Map<string, Color>();

/** Colors come in many notations. The browser itself knows how to read them. */
function readColor(text: string): Color {
  const before = known.get(text);
  if (before) return before;
  if (!pen) throw new Error('there is no canvas');
  pen.clearRect(0, 0, 1, 1);
  pen.fillStyle = text;
  pen.fillRect(0, 0, 1, 1);
  const [red = 0, green = 0, blue = 0, alpha = 0] = pen.getImageData(0, 0, 1, 1).data;
  const color: Color = [red, green, blue, alpha / 255];
  known.set(text, color);
  return color;
}

const over = ([red, green, blue, alpha]: Color, below: Color): Color => {
  const mix = (a: number, b: number): number => a * alpha + b * (1 - alpha);
  return [mix(red, below[0]), mix(green, below[1]), mix(blue, below[2]), 1];
};

function luminance([red, green, blue]: Color): number {
  const [r = 0, g = 0, b = 0] = [red, green, blue].map((value) => {
    const part = value / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Color, b: Color): number {
  const [high = 0, low = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

function* ancestors(element: Element | null): Generator<Element> {
  for (let current = element; current; current = current.parentElement) yield current;
}

function backgroundOf(element: Element): Color {
  const layers: Color[] = [];
  for (const ancestor of ancestors(element)) {
    const color = readColor(getComputedStyle(ancestor).backgroundColor);
    layers.push(color);
    if (color[3] === 1) break;
    // What lies in the top layer has the page below it, not its ancestors.
  }
  return layers.reduceRight(
    (below, color) => over(color, below),
    readColor(getComputedStyle(document.documentElement).backgroundColor),
  );
}

const isShown = (element: Element): boolean =>
  element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true });

/** Parts below an open dialog cannot be used, and disabled controls need no contrast. */
const isInactive = (element: Element): boolean =>
  element.closest(':disabled, [aria-disabled=true]') !== null ||
  (document.querySelector('dialog:modal') !== null && element.closest('dialog:modal') === null);

/** Text for screen readers only is one pixel large. */
const isForReaders = (element: Element): boolean =>
  [...ancestors(element)].some((ancestor) => getComputedStyle(ancestor).clipPath.startsWith('inset(50%'));

const describeElement = (element: Element): string => {
  const words = (element.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
  const names = element.getAttribute('class')?.trim().split(/\s+/).join('.');
  return `${element.localName}${names ? `.${names}` : ''} "${words}"`;
};

function checkContrast(): string[] {
  const problems = new Set<string>();
  const check = (element: Element, color: Color, needed: number, what: string): void => {
    const background = backgroundOf(element);
    const opacity = [...ancestors(element)].reduce(
      (all, item) => all * Number(getComputedStyle(item).opacity),
      1,
    );
    const [red, green, blue, alpha] = color;
    const ratio = contrast(over([red, green, blue, alpha * opacity], background), background);
    if (ratio < needed)
      problems.add(`${what} ${describeElement(element)} has a contrast of ${ratio.toFixed(2)}`);
  };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const element = walker.currentNode.parentElement;
    if (!element || !walker.currentNode.textContent?.trim()) continue;
    if (!isShown(element) || isInactive(element) || isForReaders(element)) continue;
    const { color, fontSize, fontWeight } = getComputedStyle(element);
    const size = Number.parseFloat(fontSize);
    const isLarge = size >= 24 || (size >= 18.66 && Number(fontWeight) >= 700);
    check(element, readColor(color), isLarge ? 3 : 4.5, 'the text of');
  }
  for (const icon of document.querySelectorAll('svg.icon'))
    if (isShown(icon) && !isInactive(icon) && !isForReaders(icon))
      check(icon.parentElement ?? icon, readColor(getComputedStyle(icon).color), 3, 'the icon in');
  return [...problems];
}

function checkStructure(): string[] {
  const problems: string[] = [];
  const ids = [...document.querySelectorAll('[id]')].map(({ id }) => id);
  for (const id of new Set(ids.filter((item, index) => ids.indexOf(item) !== index)))
    problems.push(`the id ${id} is used twice`);
  for (const attribute of ['aria-labelledby', 'aria-describedby', 'aria-controls', 'for'])
    for (const element of document.querySelectorAll(`[${attribute}]`))
      for (const id of (element.getAttribute(attribute) ?? '').split(/\s+/))
        if (!ids.includes(id)) problems.push(`${attribute} of ${describeElement(element)} leads nowhere`);
  const headings = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')];
  const levels = headings.map(({ localName }) => Number(localName[1]));
  if (levels.filter((level) => level === 1).length !== 1) problems.push('there is not one main heading');
  levels.forEach((level, index) => {
    const before = levels[index - 1] ?? 0;
    const heading = headings[index];
    if (level > before + 1 && heading) problems.push(`${describeElement(heading)} skips a level`);
  });
  if (document.querySelectorAll('main').length !== 1) problems.push('there is not one main part');
  if (document.title === '') problems.push('the page has no title');
  return problems;
}

const CONTROLS = 'a[href], button, input, select, textarea, summary, [tabindex="0"]';

/** Whether something else lies above the middle of an element, or a scrolled part cuts it off. */
function isCovered(element: Element, { left, top, width, height }: DOMRect): boolean {
  const hit = document.elementFromPoint(left + width / 2, top + height / 2);
  return hit !== null && !element.contains(hit) && !hit.contains(element);
}

/** Controls have to be large enough for fingers, or have room around them (WCAG 2.5.8). */
function checkSizes(): string[] {
  const targets = [...document.querySelectorAll(CONTROLS)].flatMap((control) => {
    if (!isShown(control) || isInactive(control) || isForReaders(control)) return [];
    // A label is a part of its field.
    const labels = control instanceof HTMLInputElement ? [...(control.labels ?? [])] : [];
    const boxes = [control, ...labels].map((element) => element.getBoundingClientRect());
    const box = boxes.reduce((best, next) =>
      next.width * next.height > best.width * best.height ? next : best,
    );
    if (labels.length === 0 && isCovered(control, box)) return [];
    return [{ control, box, isSmall: Math.min(box.width, box.height) < 24 }];
  });
  return targets.flatMap(({ control, box, isSmall }) => {
    if (!isSmall || getComputedStyle(control).display === 'inline') return [];
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    const neighbor = targets.find(({ control: other, box: { left, right, top, bottom } }) => {
      if (other === control || other.contains(control) || control.contains(other)) return false;
      const nearest = [Math.min(Math.max(x, left), right), Math.min(Math.max(y, top), bottom)] as const;
      return Math.hypot(nearest[0] - x, nearest[1] - y) < 12;
    });
    const size = `${Math.round(box.width)} by ${Math.round(box.height)}`;
    return neighbor
      ? [
          `${describeElement(control)} is only ${size} pixels large, close to ${describeElement(neighbor.control)}`,
        ]
      : [];
  });
}

/** Parts that are wider than the window, so that the page scrolls sideways. */
function checkWidth(): string[] {
  const { scrollWidth, clientWidth } = document.documentElement;
  if (scrollWidth <= clientWidth) return [];
  const wide = [...document.querySelectorAll('body *')].filter(
    (element) => isShown(element) && element.getBoundingClientRect().right > clientWidth + 1,
  );
  return [
    `the page is ${scrollWidth - clientWidth} pixels too wide: ${wide.slice(0, 5).map(describeElement).join(', ')}`,
  ];
}

/** Whether people see where the focus is. Call it after a key was pressed. */
function checkFocus(): string[] {
  const element = document.activeElement;
  if (!element || element === document.body) return [];
  const name = describeElement(element);
  // Radio buttons are drawn by the element that follows them.
  const isMarked = [element, element.nextElementSibling].some((item) => {
    if (!item) return false;
    const { outlineStyle, outlineWidth } = getComputedStyle(item);
    return outlineStyle !== 'none' && Number.parseFloat(outlineWidth) >= 2;
  });
  const { top, left, bottom, right, width } = element.getBoundingClientRect();
  const isInside =
    bottom > 0 && right > 0 && top < window.innerHeight && left < window.innerWidth && width > 0;
  return [
    ...(isMarked ? [] : [`the focus on ${name} is not visible`]),
    ...(isInside ? [] : [`the focus is on ${name}, which is outside of the window`]),
    ...(isInactive(element) ? [`the focus is on ${name}, which cannot be used`] : []),
  ];
}

/** What tests call. */
const pageChecks = {
  contrast: checkContrast,
  structure: checkStructure,
  sizes: checkSizes,
  width: checkWidth,
  focus: checkFocus,
  /** Names the focused element, to see where a key leads. */
  focused: (): string => (document.activeElement ? describeElement(document.activeElement) : ''),
};
export type PageChecks = typeof pageChecks;

Object.assign(window, { pageChecks });

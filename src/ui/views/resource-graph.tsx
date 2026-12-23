/** Draws the resources of an application as a tree from left to right. It scrolls, zooms, folds and follows the arrow keys. */
import type { RefObject } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Application } from '../../api/types.ts';
import { setParameters } from '../browser.tsx';
import { healthOf, syncStatusOf } from '../lib/application.ts';
import { shortKind } from '../lib/kinds.ts';
import {
  BOX_HEIGHT,
  BOX_WIDTH,
  type Box,
  type Folding,
  layoutTree,
  neighbour,
  type Resource,
  worstHealth,
} from '../lib/resource-tree.ts';
import { formatSpan, parseTime } from '../lib/time.ts';
import { px } from '../lib/virtual.ts';
import { IconButton } from '../parts/controls.tsx';
import { HealthMark, SyncMark } from '../parts/status.tsx';

const MARGIN = 20;
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 1.6;
/** A tree that is too wide starts smaller, but not so small that it is hard to read. */
const MIN_FIRST_ZOOM = 0.75;
/** Smaller drawings are rendered as a whole. */
const VIRTUAL_FROM = 150;

const ROOT = 'root';
const limited = (zoom: number): number => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

interface View {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** Follows which part of a scrolling element is visible. */
function useView(ref: RefObject<HTMLElement | null>): View {
  const [view, setView] = useState<View>({ left: 0, top: 0, width: 1600, height: 1000 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    let frame = 0;
    const measure = (): void => {
      frame = 0;
      const { scrollLeft: left, scrollTop: top, clientWidth: width, clientHeight: height } = element;
      setView({ left, top, width, height });
    };
    const plan = (): void => {
      if (frame === 0) frame = requestAnimationFrame(measure);
    };
    measure();
    element.addEventListener('scroll', plan, { passive: true });
    const observer = new ResizeObserver(plan);
    observer.observe(element);
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener('scroll', plan);
      observer.disconnect();
    };
  }, []);
  return view;
}

export function ResourceGraph({
  application,
  roots,
  isComplete,
  isFiltered,
  selected,
  onSelect,
}: {
  application: Application;
  roots: readonly Resource[];
  /** False while only the resources of the application itself are known, without what belongs to them. */
  isComplete: boolean;
  isFiltered: boolean;
  selected: string | undefined;
  onSelect: (key: string) => void;
}) {
  const [folding, setFolding] = useState<Folding>({ folded: new Set(), unfolded: new Set() });
  const [zoom, setZoom] = useState(1);
  const [focused, setFocused] = useState(ROOT);
  const scroller = useRef<HTMLDivElement>(null);
  const view = useView(scroller);
  const layout = useMemo(() => layoutTree(roots, ROOT, folding), [roots, folding]);
  const { boxes, width, height } = layout;
  const byId = useMemo(() => new Map(boxes.map((box) => [box.id, box])), [boxes]);
  const rootY = useMemo(() => middleOf(boxes.filter(({ parent }) => parent === ROOT)), [boxes]);

  const zoomTo = useCallback((next: number, center?: { x: number; y: number }) => {
    const element = scroller.current;
    if (!element) return;
    const x = center?.x ?? element.clientWidth / 2;
    const y = center?.y ?? element.clientHeight / 2;
    setZoom((current) => {
      const wanted = limited(next);
      const factor = wanted / current;
      // The point under the pointer stays where it is. The new size has to exist before the scroll.
      requestAnimationFrame(() =>
        element.scrollTo((element.scrollLeft + x) * factor - x, (element.scrollTop + y) * factor - y),
      );
      return wanted;
    });
  }, []);
  usePinch(scroller, zoom, zoomTo);
  useDrag(scroller);

  const fit = (): void => {
    const element = scroller.current;
    if (!element) return;
    const byWidth = element.clientWidth / (width + 2 * MARGIN);
    const byHeight = element.clientHeight / (height + 2 * MARGIN);
    setZoom(limited(Math.min(1, byWidth, byHeight)));
    element.scrollTo(0, 0);
  };
  const toggleFold = (box: Box): void => {
    if (box.id === ROOT) return;
    const folded = new Set(folding.folded);
    const unfolded = new Set(folding.unfolded);
    if (box.isFolded) {
      folded.delete(box.id);
      unfolded.add(box.id);
    } else {
      unfolded.delete(box.id);
      folded.add(box.id);
    }
    setFolding({ folded, unfolded });
  };

  const isVirtual = boxes.length > VIRTUAL_FROM;
  const isVisible = ({ x, y }: { x: number; y: number }): boolean =>
    !isVirtual ||
    ((x + BOX_WIDTH + 400) * zoom >= view.left &&
      (x - 400) * zoom <= view.left + view.width &&
      (y + BOX_HEIGHT + 400) * zoom >= view.top &&
      (y - 400) * zoom <= view.top + view.height);

  const focusBox = (id: string): void => {
    setFocused(id);
    const target = id === ROOT ? { x: 0, y: rootY } : byId.get(id);
    const element = scroller.current;
    if (!target || !element) return;
    reveal(element, target, zoom);
    // Boxes outside of the window appear only after it was scrolled to them.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => document.getElementById(domId(id))?.focus({ preventScroll: true })),
    );
  };
  const move = (event: KeyboardEvent): void => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === '+' || event.key === '-') {
      event.preventDefault();
      zoomTo(zoom * (event.key === '+' ? 1.2 : 1 / 1.2));
      return;
    }
    const direction = DIRECTIONS.get(event.key);
    if (!direction) return;
    event.preventDefault();
    const current = byId.get(focused);
    if (current && direction === 'right' && current.isFolded) {
      toggleFold(current);
      return;
    }
    const next =
      focused === ROOT
        ? direction === 'right'
          ? boxes.find(({ parent }) => parent === ROOT)?.id
          : undefined
        : neighbour(boxes, focused, direction);
    if (next !== undefined) focusBox(next);
  };

  const isSized = useRef(false);
  useLayoutEffect(() => {
    const available = scroller.current?.clientWidth ?? 0;
    if (isSized.current || !isComplete || available === 0) return;
    isSized.current = true;
    if (selected === undefined)
      setZoom(Math.min(1, Math.max(MIN_FIRST_ZOOM, available / (width + 2 * MARGIN))));
  }, [isComplete]);

  // A link to a resource leads to its box.
  const isPlaced = useRef(false);
  useEffect(() => {
    const box = selected === undefined ? undefined : byId.get(selected);
    if (!box || isPlaced.current || !scroller.current) return;
    isPlaced.current = true;
    reveal(scroller.current, box, zoom);
  }, [selected, byId]);
  useEffect(() => {
    if (focused !== ROOT && !byId.has(focused)) setFocused(ROOT);
  }, [byId]);

  return (
    <div class="graph">
      <div class="graph-tools">
        <IconButton label="Zoom out" icon="minus" onClick={() => zoomTo(zoom / 1.25)} />
        <button type="button" class="zoom-level" title="Back to 100 %" onClick={() => zoomTo(1)}>
          {Math.round(zoom * 100)} %
        </button>
        <IconButton label="Zoom in" icon="add" onClick={() => zoomTo(zoom * 1.25)} />
        <IconButton label="Show everything" icon="fit" onClick={fit} />
      </div>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the keys move the focus between the boxes inside. */}
      <div class="graph-scroller" ref={scroller} onKeyDown={move}>
        <div
          class="graph-size"
          style={{ width: px((width + 2 * MARGIN) * zoom), height: px((height + 2 * MARGIN) * zoom) }}
        >
          <div
            class="graph-canvas"
            style={{
              transform: `scale(${zoom}) translate(${px(MARGIN)}, ${px(MARGIN)})`,
              '--fold-scale': Math.min(1 / MIN_FIRST_ZOOM, Math.max(1, 1 / zoom)),
            }}
          >
            <svg class="graph-lines" width={width} height={height} aria-hidden="true">
              {boxes.map((box) => {
                const parent = box.parent === ROOT ? { x: 0, y: rootY } : byId.get(box.parent ?? '');
                if (!parent || (!isVisible(box) && !isVisible(parent))) return null;
                return <path key={box.id} d={lineBetween(parent, box)} />;
              })}
            </svg>
            <ul aria-label={`Resources of ${application.metadata.name}${isFiltered ? ', filtered' : ''}`}>
              <li style={{ left: 0, top: px(rootY) }} class="box-place">
                <button
                  type="button"
                  class="box box-root"
                  id={domId(ROOT)}
                  tabIndex={focused === ROOT ? 0 : -1}
                  onFocus={() => setFocused(ROOT)}
                  onClick={() => setParameters({ page: 'configuration' })}
                >
                  <span class="box-kind">app</span>
                  <span class="box-text">
                    <span class="box-name">{application.metadata.name}</span>
                    <span class="box-info">
                      <HealthMark status={healthOf(application)} size={13} /> {healthOf(application)}
                      <SyncMark status={syncStatusOf(application)} size={13} /> {syncStatusOf(application)}
                    </span>
                  </span>
                </button>
              </li>
              {boxes.filter(isVisible).map((box) => (
                <li key={box.id} class="box-place" style={{ left: px(box.x), top: px(box.y) }}>
                  <BoxView
                    box={box}
                    isSelected={box.id === selected}
                    isFocused={box.id === focused}
                    onFocus={() => setFocused(box.id)}
                    onSelect={() => (box.type === 'resource' ? onSelect(box.id) : toggleFold(box))}
                    onFold={() => toggleFold(box)}
                  />
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}

const DIRECTIONS: ReadonlyMap<string, 'left' | 'right' | 'up' | 'down'> = new Map([
  ['ArrowLeft', 'left'],
  ['ArrowRight', 'right'],
  ['ArrowUp', 'up'],
  ['ArrowDown', 'down'],
] as const);

const domId = (id: string): string => `box-${id}`;

const middleOf = (boxes: readonly { y: number }[]): number => {
  const first = boxes[0]?.y ?? 0;
  return (first + (boxes.at(-1)?.y ?? first)) / 2;
};

/** A line from the right edge of a box to the left edge of another one, with round corners. */
function lineBetween(from: { x: number; y: number }, to: { x: number; y: number }): string {
  const x1 = from.x + BOX_WIDTH;
  const y1 = from.y + BOX_HEIGHT / 2;
  const y2 = to.y + BOX_HEIGHT / 2;
  const middle = (x1 + to.x) / 2 + 6;
  const distance = y2 - y1;
  if (Math.abs(distance) < 1) return `M${x1} ${y1}H${to.x}`;
  const radius = Math.min(8, Math.abs(distance) / 2);
  const turn = Math.sign(distance) * radius;
  return `M${x1} ${y1}H${middle - radius}Q${middle} ${y1} ${middle} ${y1 + turn}V${y2 - turn}Q${middle} ${y2} ${middle + radius} ${y2}H${to.x}`;
}

/** Scrolls as far as needed to show a box with some space around it. */
function reveal(element: HTMLElement, { x, y }: { x: number; y: number }, zoom: number): void {
  const space = 48;
  const left = (x + MARGIN) * zoom;
  const top = (y + MARGIN) * zoom;
  const right = left + BOX_WIDTH * zoom;
  const bottom = top + BOX_HEIGHT * zoom;
  const { scrollLeft, scrollTop, clientWidth, clientHeight } = element;
  const nextLeft =
    left - space < scrollLeft
      ? left - space
      : right + space > scrollLeft + clientWidth
        ? right + space - clientWidth
        : scrollLeft;
  const nextTop =
    top - space < scrollTop
      ? top - space
      : bottom + space > scrollTop + clientHeight
        ? bottom + space - clientHeight
        : scrollTop;
  element.scrollTo(nextLeft, nextTop);
}

/** Zooms with the wheel and the control key, which is also what a pinch on a touchpad sends, and with two fingers. */
function usePinch(
  ref: RefObject<HTMLElement | null>,
  zoom: number,
  zoomTo: (zoom: number, center: { x: number; y: number }) => void,
): void {
  const latest = useRef(zoom);
  latest.current = zoom;
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const pointIn = (x: number, y: number): { x: number; y: number } => {
      const box = element.getBoundingClientRect();
      return { x: x - box.left, y: y - box.top };
    };
    const wheel = (event: WheelEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      zoomTo(latest.current * Math.exp(-event.deltaY / 300), pointIn(event.clientX, event.clientY));
    };
    let start: { distance: number; zoom: number } | undefined;
    const measure = ({ touches: [a, b] }: TouchEvent) =>
      a && b
        ? {
            distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
            center: pointIn((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2),
          }
        : undefined;
    const touch = (event: TouchEvent): void => {
      const fingers = measure(event);
      if (!fingers) {
        start = undefined;
        return;
      }
      event.preventDefault();
      if (!start) start = { distance: fingers.distance, zoom: latest.current };
      else zoomTo((start.zoom * fingers.distance) / start.distance, fingers.center);
    };
    const end = (): void => {
      start = undefined;
    };
    element.addEventListener('wheel', wheel, { passive: false });
    element.addEventListener('touchstart', touch, { passive: false });
    element.addEventListener('touchmove', touch, { passive: false });
    element.addEventListener('touchend', end);
    return () => {
      element.removeEventListener('wheel', wheel);
      element.removeEventListener('touchstart', touch);
      element.removeEventListener('touchmove', touch);
      element.removeEventListener('touchend', end);
    };
  }, [zoomTo]);
}

/** Moves the drawing with the mouse. Fingers scroll it without help. */
function useDrag(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let last: { x: number; y: number } | undefined;
    const down = (event: PointerEvent): void => {
      const isBox = event.target instanceof Element && event.target.closest('button') !== null;
      if (event.pointerType !== 'mouse' || event.button !== 0 || isBox) return;
      last = { x: event.clientX, y: event.clientY };
      element.setPointerCapture(event.pointerId);
      element.classList.add('is-dragged');
    };
    const move = (event: PointerEvent): void => {
      if (!last) return;
      element.scrollBy(last.x - event.clientX, last.y - event.clientY);
      last = { x: event.clientX, y: event.clientY };
    };
    const up = (): void => {
      last = undefined;
      element.classList.remove('is-dragged');
    };
    element.addEventListener('pointerdown', down);
    element.addEventListener('pointermove', move);
    element.addEventListener('pointerup', up);
    element.addEventListener('pointercancel', up);
    return () => {
      element.removeEventListener('pointerdown', down);
      element.removeEventListener('pointermove', move);
      element.removeEventListener('pointerup', up);
      element.removeEventListener('pointercancel', up);
    };
  }, []);
}

const infoOf = (resource: Resource, name: string): string | undefined =>
  resource.info.find((item) => item.name === name)?.value;

/** What matters most about a resource, in a few words. */
export function describeResource(resource: Resource): string {
  const ready = infoOf(resource, 'Containers');
  const reason = infoOf(resource, 'Status Reason');
  const restarts = Number(infoOf(resource, 'Restart Count') ?? 0);
  const revision = infoOf(resource, 'Revision')?.replace('Rev:', 'rev ');
  const created = parseTime(resource.createdAt);
  return [
    reason !== 'Running' ? reason : undefined,
    ready ? `${ready} ready` : undefined,
    restarts > 0 ? `${restarts} restarts` : undefined,
    revision,
    created === undefined ? undefined : formatSpan(Date.now() - created),
  ]
    .filter((text) => text !== undefined)
    .join(' · ');
}

interface BoxProps {
  box: Box;
  isSelected: boolean;
  isFocused: boolean;
  onFocus: () => void;
  onSelect: () => void;
  onFold: () => void;
}

function BoxView({ box, isSelected, isFocused, onFocus, onSelect, onFold }: BoxProps) {
  const shared = {
    type: 'button',
    id: domId(box.id),
    tabIndex: isFocused ? 0 : -1,
    onFocus,
    onClick: onSelect,
  } as const;
  if (box.type === 'group') {
    const { kind, members, isFolded } = box;
    const health = worstHealth(members);
    const drifted = members.some(({ sync }) => sync === 'OutOfSync');
    return (
      <button {...shared} class="box box-group" aria-expanded={!isFolded}>
        <span class="box-kind" title={kind}>
          {shortKind(kind)}
        </span>
        <span class="box-text">
          <span class="box-name">
            {members.length} × {kind}
          </span>
          <span class="box-info">
            {health && (
              <>
                <HealthMark status={health} size={13} /> {health}
              </>
            )}
            {drifted && (
              <>
                <SyncMark status="OutOfSync" size={13} /> OutOfSync
              </>
            )}
            {isFolded ? 'show' : 'hide'}
          </span>
        </span>
      </button>
    );
  }
  const { resource, isFolded, descendants } = box;
  const { kind, name, health, sync, isOrphan } = resource;
  const info = describeResource(resource);
  const words = [
    kind,
    name,
    health?.status,
    sync,
    info,
    isOrphan && 'orphaned',
    descendants > 0 && `${descendants} below`,
  ];
  return (
    <>
      <button
        {...shared}
        class={`box${isSelected ? ' is-selected' : ''}${isOrphan ? ' is-orphan' : ''} edge-${health?.status ?? 'None'}`}
        aria-label={words.filter(Boolean).join(', ')}
        aria-pressed={isSelected}
        title={`${kind} ${name}${health?.message ? `\n${health.message}` : ''}`}
      >
        <span class="box-kind">{shortKind(kind)}</span>
        <span class="box-text">
          <span class="box-name">{name}</span>
          <span class="box-info">
            {health?.status && <HealthMark status={health.status} size={13} />}
            {health?.status && health.status !== 'Healthy' && <span class="box-word">{health.status}</span>}
            {sync && <SyncMark status={sync} size={13} />}
            {sync && sync !== 'Synced' && <span class="box-word">{sync}</span>}
            <span class="box-extra">{info}</span>
          </span>
        </span>
      </button>
      {descendants > 0 && (
        <button
          type="button"
          class="box-fold"
          tabIndex={-1}
          aria-expanded={!isFolded}
          aria-label={`${isFolded ? 'Show' : 'Hide'} what belongs to ${name}`}
          title={isFolded ? `Show ${descendants} below` : 'Hide what is below'}
          onClick={onFold}
        >
          {isFolded ? `+${descendants}` : '−'}
        </button>
      )}
    </>
  );
}

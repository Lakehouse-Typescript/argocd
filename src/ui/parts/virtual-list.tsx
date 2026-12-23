/** A list of thousands of rows of which only the visible ones exist. It scrolls with the page. */
import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useSize } from '../hooks.tsx';
import { px, type VisibleRange, visibleRange } from '../lib/virtual.ts';

/** The element that scrolls the content of a view. */
export const scrollerOf = (element: Element): Element =>
  element.closest('[data-scroller]') ?? document.scrollingElement ?? document.documentElement;

/** The visible range of a list below its first element. */
export function useVisibleRange<E extends HTMLElement>(
  count: number,
  rowHeight: number,
): { ref: { current: E | null }; range: VisibleRange } {
  const ref = useRef<E>(null);
  const [position, setPosition] = useState({ offset: 0, height: 900 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || rowHeight === 0) return;
    const scroller = scrollerOf(element);
    let frame = 0;
    const measure = (): void => {
      frame = 0;
      const box = scroller.getBoundingClientRect();
      const top = scroller === document.documentElement ? 0 : box.top;
      const height = scroller === document.documentElement ? window.innerHeight : scroller.clientHeight;
      const offset = top - element.getBoundingClientRect().top;
      // Rows only change when a whole row has gone by, so most scrolling renders nothing.
      const step = Math.floor(offset / rowHeight) * rowHeight;
      setPosition((current) =>
        current.offset === step && current.height === height ? current : { offset: step, height },
      );
    };
    const plan = (): void => {
      if (frame === 0) frame = requestAnimationFrame(measure);
    };
    measure();
    const target = scroller === document.documentElement ? window : scroller;
    target.addEventListener('scroll', plan, { passive: true });
    const observer = new ResizeObserver(plan);
    observer.observe(element);
    observer.observe(scroller);
    return () => {
      cancelAnimationFrame(frame);
      target.removeEventListener('scroll', plan);
      observer.disconnect();
    };
  }, [rowHeight, count === 0]);
  return { ref, range: visibleRange(count, rowHeight, position.offset, position.height) };
}

/** Cards in as many columns as fit. All have the same height. */
export function CardGrid<T>({
  items,
  minWidth,
  rowHeight,
  keyOf,
  render,
  label,
}: {
  items: readonly T[];
  minWidth: number;
  /** Height of a card with the gap below it. */
  rowHeight: number;
  keyOf: (item: T) => string;
  render: (item: T) => ComponentChildren;
  label: string;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const { width } = useSize(frame);
  const columns = Math.max(1, Math.floor((width || 1000) / minWidth));
  const { ref, range } = useVisibleRange<HTMLDivElement>(Math.ceil(items.length / columns), rowHeight);
  return (
    <div ref={frame}>
      <div ref={ref} style={{ paddingTop: px(range.before), paddingBottom: px(range.after) }}>
        <ul
          class="card-grid"
          aria-label={label}
          style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
        >
          {items.slice(range.start * columns, range.end * columns).map((item, index) => (
            <li
              key={keyOf(item)}
              aria-setsize={items.length}
              aria-posinset={range.start * columns + index + 1}
              style={{ height: px(rowHeight) }}
            >
              {render(item)}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

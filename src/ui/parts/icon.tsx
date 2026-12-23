/** Icons, drawn with lines on a grid of 16 by 16. */

const PATHS = {
  add: 'M8 3v10M3 8h10',
  alert: 'M8 2 14.5 13.5h-13zM8 6.5v3.2M8 11.6v.1',
  application: 'M2.5 2.5h4.5v4.5H2.5zM9 9h4.5v4.5H9zM9 4.7h4.5M11.2 2.5v4.5M2.5 11.2h4.5',
  applicationSet: 'M8 2 14 5 8 8 2 5zM2.5 8 8 10.8 13.5 8M2.5 11 8 13.8 13.5 11',
  arrowDown: 'M8 3v10M4 9l4 4 4-4',
  arrowUp: 'M8 13V3M4 7l4-4 4 4',
  branch:
    'M4.5 5.5v5M4.5 5.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM4.5 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM11.5 5.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM11.5 5.5c0 3-7 2-7 5',
  certificate: 'M3 2.5h10v7H3zM5.5 5h5M5.5 7h3M10 8.5v5l1.5-1 1.5 1v-4',
  check: 'M3 8.5 6.5 12 13 4.5',
  chevronDown: 'M4 6l4 4 4-4',
  chevronLeft: 'M10 4 6 8l4 4',
  chevronRight: 'M6 4l4 4-4 4',
  close: 'M4 4l8 8M12 4l-8 8',
  cluster: 'M8 1.8 13.4 5v6L8 14.2 2.6 11V5zM8 5.4 10.3 6.7v2.6L8 10.6 5.7 9.3V6.7z',
  clock: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 4.8V8l2.3 1.5',
  copy: 'M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3',
  diff: 'M8 2.5v5M5.5 5h5M5.5 11.5h5',
  download: 'M8 2.5v7M5 7l3 3 3-3M2.5 12.5h11',
  edit: 'M3 13l.6-2.8L10.8 3 13 5.2 5.8 12.4z',
  external: 'M6 3H3v10h10v-3M9 2.8h4.2V7M13 3 7.5 8.5',
  filter: 'M2 3.5h12M4.5 8h7M6.8 12.5h2.4',
  fit: 'M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10',
  folder: 'M2 12.5v-9h4l1.5 2H14v7z',
  history: 'M2.6 8a5.4 5.4 0 1 0 1.7-3.9L2.5 5.8M2.5 2.6v3.2h3.2M8 5v3.2l2.2 1.3',
  info: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 7.2v3.8M8 5v.1',
  key: 'M6 9.8a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4zM8.4 8.6l5 5M11 11.2l1.5-1.5',
  list: 'M5.5 4h8.5M5.5 8h8.5M5.5 12h8.5M2.3 4h.1M2.3 8h.1M2.3 12h.1',
  logout: 'M6.5 2.5h-4v11h4M10 5l3 3-3 3M13 8H6',
  menu: 'M2.5 4h11M2.5 8h11M2.5 12h11',
  minus: 'M3 8h10',
  moon: 'M13 9.8A5.6 5.6 0 0 1 6.2 3 5.6 5.6 0 1 0 13 9.8z',
  more: 'M3.4 8h.1M8 8h.1M12.6 8h.1',
  narrow: 'M2.5 2.5h11v11h-11zM6 2.5v11M11 6 9 8l2 2',
  palette:
    'M8 2a6 6 0 1 0 0 12c1.3 0 1.4-1 1-1.8-.5-1 .2-1.9 1.2-1.9H12a2 2 0 0 0 2-2C14 4.8 11.3 2 8 2zM5 8h.1M6.5 5.2h.1M9.8 5.2h.1',
  pause: 'M5.5 3.5v9M10.5 3.5v9',
  play: 'M4.5 3 12.5 8l-8 5z',
  project: 'M2.5 4.5h11v8.5h-11zM5.5 4.5V2.8h5v1.7M2.5 8.2h11',
  refresh: 'M13.2 6.5A5.4 5.4 0 0 0 3.5 5M2.8 9.5a5.4 5.4 0 0 0 9.7 1.5M3 2.3V5.3h3M13 13.7v-3h-3',
  repository: 'M4 13.5a1.5 1.5 0 0 1 0-3h9v-8H4A1.5 1.5 0 0 0 2.5 4v8M4 13.5h9v-3',
  resources: 'M2.5 3h4v4h-4zM9.5 3h4v4h-4zM2.5 9.5h4v4h-4zM9.5 9.5h4v4h-4z',
  rollback: 'M6 3 2.8 6.2 6 9.4M3 6.2h6.5a3.5 3.5 0 0 1 0 7H6',
  search: 'M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.3 10.3l3.4 3.4',
  settings:
    'M2.5 5h6M11.5 5h2M10 6.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM2.5 11h2M7.5 11h6M6 12.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z',
  sortDown: 'M4.5 3v10M2 10.5 4.5 13 7 10.5M9 4h5M9 8h3.5M9 12h2',
  sortUp: 'M4.5 13V3M2 5.5 4.5 3 7 5.5M9 4h2M9 8h3.5M9 12h5',
  star: 'M8 2.2l1.8 3.7 4 .6-2.9 2.9.7 4L8 11.5l-3.6 1.9.7-4L2.2 6.5l4-.6z',
  stop: 'M4 4h8v8H4z',
  sun: 'M8 10.8a2.8 2.8 0 1 0 0-5.6 2.8 2.8 0 0 0 0 5.6zM8 1.5v1.3M8 13.2v1.3M1.5 8h1.3M13.2 8h1.3M3.4 3.4l.9.9M11.7 11.7l.9.9M12.6 3.4l-.9.9M4.3 11.7l-.9.9',
  sync: 'M3 6.5h9L9.5 4M13 9.5H4L6.5 12',
  system: 'M2 3h12v8H2zM6 13.5h4M8 11v2.5',
  table: 'M2.5 3h11v10h-11zM2.5 6.3h11M2.5 9.7h11',
  terminal: 'M2 3h12v10H2zM4.5 6 6.5 8l-2 2M8 10h3',
  tiles: 'M2.5 3h4.5v4.5H2.5zM9 3h4.5v4.5H9zM2.5 9.5H7V13H2.5zM9 9.5h4.5V13H9z',
  trash: 'M3 4.5h10M6.3 4.5V2.8h3.4v1.7M4.3 4.5l.6 9h6.2l.6-9M6.8 7v4M9.2 7v4',
  tree: 'M2.5 6h3.5v4H2.5zM10 2.5h3.5v3.5H10zM10 10h3.5v3.5H10zM6 8h2M8 4.2v7.6M8 4.2h2M8 11.8h2',
  user: 'M8 8a2.8 2.8 0 1 0 0-5.6A2.8 2.8 0 0 0 8 8zM2.8 13.8c.4-2.6 2.5-4 5.2-4s4.8 1.4 5.2 4',
  wrap: 'M2.5 4h11M2.5 8h8.5a2.2 2.2 0 0 1 0 4.5H8M9.5 10.8 7.8 12.5l1.7 1.7M2.5 12.5h2.5',
} as const;

export type IconName = keyof typeof PATHS;

/** An icon. It is decoration: whatever it says has to be said in words too. */
export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg
      class={`icon icon-${name}`}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

/** The logs of a pod, or of all pods of a workload. */
import { Component } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Application } from '../../api/types.ts';
import type { LogEntry } from '../../rpc/messages.ts';
import { api, preferences, setPreferences } from '../browser.tsx';
import { useDelayed, useFollowed, useStore } from '../hooks.tsx';
import {
  addEntries,
  findLines,
  type LogLine,
  type LogLines,
  type LogRequest,
  logQuery,
  markHits,
  NO_LINES,
  severityOfLine,
} from '../lib/log-lines.ts';
import { path, type Query } from '../lib/request.ts';
import type { Resource } from '../lib/resource-tree.ts';
import { formatTime, parseTime } from '../lib/time.ts';
import { px } from '../lib/virtual.ts';
import { Button, IconButton, Spinner } from '../parts/controls.tsx';
import { LoadError } from '../parts/feedback.tsx';
import { CheckField, SearchField } from '../parts/form.tsx';
import { Icon } from '../parts/icon.tsx';
import { cssOf } from '../parts/styled-text.tsx';

/** Lines that are rendered together. Blocks outside of the window are only a height. */
const BLOCK = 100;
const BATCH_TIME = 100;

const TAILS = [100, 1000, 10_000, 0] as const;
const SPANS = [
  { value: 0, label: 'any time' },
  { value: 300, label: '5 minutes' },
  { value: 3600, label: '1 hour' },
  { value: 6 * 3600, label: '6 hours' },
  { value: 24 * 3600, label: '1 day' },
] as const;

type Message = { type: 'start' } | { type: 'entry'; entry: LogEntry } | { type: 'end' };

const untilAborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
  });

export function LogsView({
  application,
  resource,
  containers,
  initial,
}: {
  application: Application;
  resource: Resource;
  containers: readonly string[];
  /** The container that is shown first. */
  initial: string;
}) {
  const [request, setRequest] = useState<LogRequest>({
    container: initial,
    tailLines: 1000,
    sinceSeconds: 0,
    filter: '',
    isCaseSensitive: false,
    isPrevious: false,
  });
  const [isFollowing, setFollowing] = useState(true);
  const [search, setSearch] = useState('');
  const [round, setRound] = useState(0);
  const [log, setLog] = useState<LogLines>(NO_LINES);
  const [isEnded, setEnded] = useState(false);
  const [isLoading, setLoading] = useState(true);
  const { areLogsWrapped, hasLogTimes } = useStore(preferences);
  const filter = useDelayed(request.filter, 400);
  const change = (changes: Partial<LogRequest>): void =>
    setRequest((current) => ({ ...current, ...changes }));

  const { name = '', namespace: appNamespace } = application.metadata;
  const { kind, group } = resource;
  const url = path`/v1/applications/${name}/logs`;
  const isPod = kind === 'Pod';
  const isLive = isFollowing && !request.isPrevious;
  const query: Query = {
    appNamespace,
    namespace: resource.namespace,
    ...(isPod ? { podName: resource.name } : { group, kind, resourceName: resource.name }),
    ...logQuery({ ...request, filter }, isLive),
  };

  const pending = useRef<LogEntry[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flush = (): void => {
    timer.current = undefined;
    const entries = pending.current;
    pending.current = [];
    setLoading(false);
    setLog((current) => addEntries(current, entries));
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  async function* open(signal: AbortSignal): AsyncGenerator<Message> {
    yield { type: 'start' };
    let isDone = !isLive;
    for await (const entry of api.stream<LogEntry>(url, { query, signal })) {
      yield { type: 'entry', entry };
      // Only a log that has ended ends with this entry. Without it the connection was lost, and is opened again.
      if (entry.last) isDone = true;
    }
    if (!isDone) return;
    yield { type: 'end' };
    await untilAborted(signal);
  }
  const error = useFollowed(
    open,
    (message: Message) => {
      if (message.type === 'entry') {
        pending.current.push(message.entry);
        timer.current ??= setTimeout(flush, BATCH_TIME);
        return;
      }
      setEnded(message.type === 'end');
      if (message.type === 'end') return void setLoading(false);
      pending.current = [];
      setLoading(true);
      setLog(NO_LINES);
    },
    [JSON.stringify(query), round],
  );
  useEffect(() => {
    // A container that had not started yet, or that has started again, now has something to say.
    if (isEnded && isLive) setRound(round + 1);
  }, [resource.resourceVersion]);

  return (
    <div class="logs">
      <div class="logs-tools">
        {containers.length > 1 && (
          <label class="labelled">
            <span>Container</span>
            <select
              value={request.container}
              onChange={(event) => change({ container: event.currentTarget.value })}
            >
              {containers.map((container) => (
                <option key={container}>{container}</option>
              ))}
            </select>
          </label>
        )}
        <label class="labelled">
          <span>Last</span>
          <select
            value={String(request.tailLines)}
            onChange={(event) => change({ tailLines: Number(event.currentTarget.value) })}
          >
            {TAILS.map((count) => (
              <option key={count} value={String(count)}>
                {count === 0 ? 'all lines' : `${count.toLocaleString('en')} lines`}
              </option>
            ))}
          </select>
        </label>
        <label class="labelled">
          <span>Since</span>
          <select
            value={String(request.sinceSeconds)}
            onChange={(event) => change({ sinceSeconds: Number(event.currentTarget.value) })}
          >
            {SPANS.map(({ value, label }) => (
              <option key={value} value={String(value)}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label class="labelled logs-filter">
          <span>Only lines with</span>
          <input
            type="search"
            spellcheck={false}
            title="Asks the server for these lines. A leading ! asks for all others."
            placeholder="text, or !text"
            value={request.filter}
            onInput={(event) => change({ filter: event.currentTarget.value })}
          />
        </label>
      </div>
      <div class="logs-tools">
        <CheckField label="Follow" checked={isLive} isDisabled={request.isPrevious} onChange={setFollowing} />
        <CheckField
          label="Before the last restart"
          checked={request.isPrevious}
          onChange={(isPrevious) => change({ isPrevious })}
        />
        <CheckField
          label="Match case"
          checked={request.isCaseSensitive}
          onChange={(isCaseSensitive) => change({ isCaseSensitive })}
        />
        <CheckField
          label="Wrap"
          checked={areLogsWrapped}
          onChange={(checked) => setPreferences({ areLogsWrapped: checked })}
        />
        <CheckField
          label="Times"
          checked={hasLogTimes}
          onChange={(checked) => setPreferences({ hasLogTimes: checked })}
        />
        <a
          class="button button-normal"
          href={api.url(url, { ...query, follow: 'false', download: 'true' })}
          download={`${resource.name}.log`}
        >
          <Icon name="download" /> Download
        </a>
      </div>
      {error !== undefined && (
        <LoadError error={error} title="Cannot load the logs" onRetry={() => setRound(round + 1)} />
      )}
      <LogLinesView
        log={log}
        search={search}
        onSearch={setSearch}
        hasPods={!isPod}
        isWrapped={areLogsWrapped}
        hasTimes={hasLogTimes}
        label={`Logs of ${resource.name}`}
      />
      <p class="logs-status" role="status">
        {isLoading && error === undefined && (
          <>
            <Spinner /> Loading
          </>
        )}
        {!isLoading && `${log.lines.length.toLocaleString('en')} lines`}
        {log.dropped > 0 && `, ${log.dropped.toLocaleString('en')} older ones dropped`}
        {isEnded && ' · the log has ended'}
        {isEnded && (
          <Button look="quiet" icon="refresh" onClick={() => setRound(round + 1)}>
            Load again
          </Button>
        )}
      </p>
    </div>
  );
}

interface LinesProps {
  isWrapped: boolean;
  hasTimes: boolean;
  /** Shows which pod has written a line. */
  hasPods: boolean;
}

function LogLinesView({
  log,
  search,
  onSearch,
  label,
  ...look
}: LinesProps & { log: LogLines; search: string; onSearch: (text: string) => void; label: string }) {
  const box = useRef<HTMLElement>(null);
  const [isAtEnd, setAtEnd] = useState(true);
  const [current, setCurrent] = useState(0);
  const wanted = useDelayed(search, 150);
  const hits = useMemo(() => findLines(log, wanted), [log, wanted]);
  const hit = hits.length === 0 ? undefined : hits[Math.min(current, hits.length - 1)];
  const { lines } = log;
  const first = lines[0]?.number ?? 1;
  // Blocks keep their lines when older ones are dropped, so that only the last one renders again.
  const blocks: { id: number; lines: readonly LogLine[] }[] = [];
  for (let start = 0; start < lines.length; ) {
    const id = Math.floor((first + start - 1) / BLOCK);
    const end = Math.min(lines.length, (id + 1) * BLOCK - first + 1);
    blocks.push({ id, lines: lines.slice(start, end) });
    start = end;
  }
  useEffect(() => {
    if (isAtEnd && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [log, look.isWrapped]);
  useEffect(() => setCurrent(Math.max(0, hits.length - 1)), [wanted]);
  useEffect(() => {
    if (hit === undefined || !box.current) return;
    const number = lines[hit]?.number ?? 0;
    const block = box.current.querySelector(`[data-block="${Math.floor((number - 1) / BLOCK)}"]`);
    block?.scrollIntoView({ block: 'nearest' });
    requestAnimationFrame(() =>
      requestAnimationFrame(() =>
        box.current?.querySelector(`[data-line="${number}"]`)?.scrollIntoView({ block: 'center' }),
      ),
    );
  }, [hit, wanted]);
  const step = (by: number): void => {
    if (hits.length > 0) setCurrent((Math.min(current, hits.length - 1) + by + hits.length) % hits.length);
  };
  return (
    <div class="logs-frame">
      <div class="logs-search">
        <SearchField
          label="Find in the loaded lines"
          value={search}
          onChange={onSearch}
          onKeyDown={(event) => {
            if (event.key === 'Enter') step(event.shiftKey ? 1 : -1);
          }}
        />
        {wanted !== '' && (
          <>
            <span class="muted" role="status">
              {hits.length === 0
                ? 'nothing found'
                : `${Math.min(current, hits.length - 1) + 1} of ${hits.length}`}
            </span>
            <IconButton label="Previous hit" icon="arrowUp" onClick={() => step(-1)} />
            <IconButton label="Next hit" icon="arrowDown" onClick={() => step(1)} />
          </>
        )}
      </div>
      <section
        ref={box}
        class={`log-lines${look.isWrapped ? ' is-wrapped' : ''}`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: logs have to scroll with the keyboard.
        tabIndex={0}
        aria-label={label}
        onScroll={(event) => {
          const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
          setAtEnd(scrollHeight - scrollTop - clientHeight < 30);
        }}
      >
        {blocks.map(({ id, lines: part }) => (
          <Block
            key={id}
            id={id}
            lines={part}
            search={wanted}
            current={hit === undefined ? undefined : lines[hit]?.number}
            {...look}
          />
        ))}
      </section>
      {!isAtEnd && (
        <span class="to-end">
          <Button
            icon="arrowDown"
            onClick={() => {
              if (box.current) box.current.scrollTop = box.current.scrollHeight;
              setAtEnd(true);
            }}
          >
            To the end
          </Button>
        </span>
      )}
    </div>
  );
}

interface BlockProps extends LinesProps {
  id: number;
  lines: readonly LogLine[];
  search: string;
  /** The line with the hit that the person is at. */
  current: number | undefined;
}

const LINE_HEIGHT = 19;

/** Some lines that only exist while they are near the window. Until then an empty block has their height. */
class Block extends Component<BlockProps, { isNear: boolean }> {
  override state = { isNear: true };
  #element: HTMLElement | null = null;
  #height: number | undefined;
  #observer: IntersectionObserver | undefined;

  override shouldComponentUpdate(next: BlockProps, state: { isNear: boolean }): boolean {
    const { props } = this;
    const has = (number: number | undefined): boolean =>
      number !== undefined && Math.floor((number - 1) / BLOCK) === props.id;
    return (
      state.isNear !== this.state.isNear ||
      next.lines.length !== props.lines.length ||
      next.lines[0] !== props.lines[0] ||
      next.search !== props.search ||
      next.isWrapped !== props.isWrapped ||
      next.hasTimes !== props.hasTimes ||
      (next.current !== props.current && (has(next.current) || has(props.current)))
    );
  }

  override componentDidMount(): void {
    if (!this.#element) return;
    this.#observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return;
        if (!entry.isIntersecting && this.state.isNear) this.#height = entry.boundingClientRect.height;
        this.setState({ isNear: entry.isIntersecting });
      },
      { root: this.#element.parentElement, rootMargin: '800px 0px' },
    );
    this.#observer.observe(this.#element);
  }

  override componentWillUnmount(): void {
    this.#observer?.disconnect();
  }

  override render(
    { id, lines, search, current, hasTimes, hasPods }: BlockProps,
    { isNear }: { isNear: boolean },
  ) {
    const height = this.#height ?? lines.length * LINE_HEIGHT;
    return (
      <div
        data-block={id}
        ref={(element) => {
          this.#element = element;
        }}
        style={isNear ? {} : { height: px(height) }}
      >
        {isNear &&
          lines.map((line) => (
            <Line
              key={line.number}
              line={line}
              search={search}
              isCurrent={line.number === current}
              hasTime={hasTimes}
              hasPod={hasPods}
            />
          ))}
      </div>
    );
  }
}

function Line({
  line,
  search,
  isCurrent,
  hasTime,
  hasPod,
}: {
  line: LogLine;
  search: string;
  isCurrent: boolean;
  hasTime: boolean;
  hasPod: boolean;
}) {
  const { number, pod, time, content } = line;
  const severity = severityOfLine(content);
  const at = parseTime(time);
  return (
    <div
      data-line={number}
      class={`log-line${severity ? ` log-${severity}` : ''}${isCurrent ? ' is-current' : ''}`}
    >
      {hasTime && at !== undefined && <span class="log-time">{formatTime(at)}</span>}
      {hasPod && (
        <span class="log-pod" title={pod}>
          {pod.split('-').at(-1)}
        </span>
      )}
      <span class="log-text">
        {markHits(content, search).map(({ text, style, isHit }, index) =>
          isHit ? (
            <mark key={index}>{text}</mark>
          ) : (
            <span key={index} style={cssOf(style)}>
              {text}
            </span>
          ),
        )}
      </span>
    </div>
  );
}

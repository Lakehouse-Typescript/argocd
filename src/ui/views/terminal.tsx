/** A shell in a container of a pod. */
import { Component } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { Application } from '../../api/types.ts';
import { getNumber, getString } from '../../json/index.ts';
import { serverPath } from '../hooks.tsx';
import type { StyledText } from '../lib/ansi.ts';
import { queryString } from '../lib/request.ts';
import type { Resource } from '../lib/resource-tree.ts';
import { keySequence, TerminalScreen } from '../lib/terminal-screen.ts';
import { Button } from '../parts/controls.tsx';
import { Notice } from '../parts/feedback.tsx';
import { Styled } from '../parts/styled-text.tsx';

type State = 'connecting' | 'open' | 'closed' | 'failed';

/** The server sends this code when the session was renewed and the shell has to be opened again. */
const RECONNECT = 1;

/** The server drops what does not fit into its buffer of 32 KB. A character takes up to 3 bytes. */
const LONGEST_INPUT = 10_000;

/** The end of a prompt of a shell in Unix. */
const PROMPT = /[$#] $/;

interface Shell {
  readonly screen: TerminalScreen;
  readonly send: (data: string) => void;
  readonly resize: (rows: number, columns: number) => void;
  readonly close: () => void;
}

function openShell(
  url: string,
  size: { rows: number; columns: number },
  { onState, onOutput }: { onState: (state: State) => void; onOutput: () => void },
): Shell {
  const socket = new WebSocket(url);
  const message = (operation: 'stdin' | 'resize', data = ''): void => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ operation, data, rows: screen.rows, cols: screen.columns }));
  };
  const screen = new TerminalScreen(size.rows, size.columns, (answer) => message('stdin', answer));
  const send = (data: string): void => {
    for (let start = 0; start < data.length; start += LONGEST_INPUT)
      message('stdin', data.slice(start, start + LONGEST_INPUT));
  };
  let wasOpen = false;
  let isReplaced = false;
  let hasPrompt = false;
  socket.onopen = () => {
    wasOpen = true;
    onState('open');
    message('resize');
  };
  socket.onmessage = ({ data }) => {
    const frame: unknown = JSON.parse(String(data));
    if (getNumber(frame, 'Code') === RECONNECT) {
      isReplaced = true;
      onState('connecting');
      return;
    }
    const output = getString(frame, 'data');
    screen.write(output);
    onOutput();
    if (hasPrompt || !PROMPT.test(output)) return;
    hasPrompt = true;
    // The original tries one shell after the other, and one that is missing still swallows the first input. Shells
    // ignore this character, so it does no harm when it arrives.
    message('stdin', '\0');
  };
  socket.onclose = () => {
    if (!isReplaced) onState(wasOpen ? 'closed' : 'failed');
  };
  return {
    screen,
    send,
    resize: (rows, columns) => {
      if (rows === screen.rows && columns === screen.columns) return;
      screen.resize(rows, columns);
      message('resize');
      onOutput();
    },
    close: () => {
      socket.onclose = null;
      socket.onmessage = null;
      socket.close();
    },
  };
}

export function TerminalView({
  application,
  resource,
  containers,
}: {
  application: Application;
  resource: Resource;
  containers: readonly string[];
}) {
  const [container, setContainer] = useState(containers[0] ?? '');
  const [state, setState] = useState<State>('connecting');
  const [round, setRound] = useState(0);
  const [, render] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const sample = useRef<HTMLSpanElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const shell = useRef<Shell | undefined>(undefined);
  const { metadata, spec } = application;
  const address = queryString({
    pod: resource.name,
    container,
    appName: metadata.name,
    appNamespace: metadata.namespace,
    projectName: spec.project,
    namespace: resource.namespace,
  });

  const measure = useCallback(() => {
    const letter = sample.current?.getBoundingClientRect();
    const { clientWidth = 640, clientHeight = 384 } = box.current ?? {};
    if (!letter?.width) return { rows: 24, columns: 80 };
    return {
      rows: Math.max(2, Math.floor((clientHeight - 16) / letter.height)),
      columns: Math.max(10, Math.floor((clientWidth - 24) / (letter.width / 10))),
    };
  }, []);

  useEffect(() => {
    let frame = 0;
    setState('connecting');
    const url = new URL(`${serverPath('terminal')}${address}`, window.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const current = openShell(url.href, measure(), {
      onState: (next) => {
        // A renewed session needs a new connection, which this effect opens.
        if (next === 'connecting') setRound((value) => value + 1);
        else setState(next);
      },
      onOutput: () => {
        if (frame !== 0) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          render((value) => value + 1);
        });
      },
    });
    shell.current = current;
    input.current?.focus();
    return () => {
      cancelAnimationFrame(frame);
      current.close();
    };
  }, [address, round]);

  useEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(() => {
      const { rows, columns } = measure();
      shell.current?.resize(rows, columns);
    });
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    // The newest output is at the bottom.
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  });

  const paste = (text: string): void => {
    const lines = text.replace(/\r?\n/g, '\r');
    shell.current?.send(shell.current.screen.hasPasteMarks ? `\x1b[200~${lines}\x1b[201~` : lines);
  };
  const press = (event: KeyboardEvent): void => {
    // Shift and Tab leave the terminal, so that people without a mouse are not caught in it.
    if (event.isComposing || (event.key === 'Tab' && event.shiftKey)) return;
    const data = keySequence(event, shell.current?.screen.hasApplicationKeys ?? false);
    if (data === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    shell.current?.send(data);
  };
  const screen = shell.current?.screen;
  const cursor = screen?.isCursorVisible ? screen.cursor : undefined;
  return (
    <div class="terminal">
      <div class="inline">
        {containers.length > 1 && (
          <label class="labelled">
            <span>Container</span>
            <select value={container} onChange={(event) => setContainer(event.currentTarget.value)}>
              {containers.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
        )}
        <span class="muted" role="status">
          {state === 'connecting' && 'Connecting…'}
          {state === 'open' && 'Connected. Shift and Tab leave the terminal.'}
          {state === 'closed' && 'The shell has ended.'}
        </span>
        {(state === 'closed' || state === 'failed') && (
          <Button icon="refresh" onClick={() => setRound(round + 1)}>
            Open again
          </Button>
        )}
      </div>
      {state === 'failed' && (
        <Notice severity="error" title="No shell could be opened">
          The container may have no shell, or you may not have the right to open one.
        </Notice>
      )}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a click only leads to the field that takes the keys. */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the field can be reached with the keyboard itself. */}
      <div
        class="terminal-screen"
        ref={box}
        onClick={() => {
          if (window.getSelection()?.isCollapsed !== false) input.current?.focus({ preventScroll: true });
        }}
      >
        <span class="terminal-sample" ref={sample} aria-hidden="true">
          0000000000
        </span>
        <textarea
          ref={input}
          class="terminal-input"
          aria-label={`Terminal in ${container}`}
          autocapitalize="off"
          autocomplete="off"
          spellcheck={false}
          value=""
          onKeyDown={press}
          onInput={(event) => {
            const { value } = event.currentTarget;
            event.currentTarget.value = '';
            if (value !== '') shell.current?.send(value);
          }}
          onPaste={(event) => {
            event.preventDefault();
            paste(event.clipboardData?.getData('text/plain') ?? '');
          }}
        />
        <div role="log" aria-live="off">
          {screen?.lines.map((parts, row) => (
            <Row key={row} parts={parts} cursor={cursor?.row === row ? cursor.column : undefined} />
          ))}
        </div>
      </div>
    </div>
  );
}

interface RowProps {
  parts: readonly StyledText[];
  cursor: number | undefined;
}

const isSame = (a: readonly StyledText[], b: readonly StyledText[]): boolean =>
  a.length === b.length &&
  a.every((part, index) => part.text === b[index]?.text && part.style === b[index]?.style);

/** One line. Most output changes one of them, so the others are left alone. */
class Row extends Component<RowProps> {
  override shouldComponentUpdate(next: RowProps): boolean {
    return next.cursor !== this.props.cursor || !isSame(next.parts, this.props.parts);
  }

  override render({ parts, cursor }: RowProps) {
    return (
      <div class="terminal-row">
        <Styled parts={parts} />
        {cursor !== undefined && <span class="terminal-cursor" style={{ left: `${cursor}ch` }} />}
      </div>
    );
  }
}

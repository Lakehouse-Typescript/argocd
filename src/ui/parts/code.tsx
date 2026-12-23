/** Shows and edits YAML, and shows what differs between two texts. */
import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { preferences, setPreferences } from '../browser.tsx';
import { useStore } from '../hooks.tsx';
import {
  countChanges,
  type DiffLine,
  type DiffRow,
  type DiffSection,
  diffLines,
  type MarkedText,
  markChange,
  toRows,
  toSections,
} from '../lib/diff.ts';
import { tokenize } from '../lib/highlight.ts';
import { px, visibleRange } from '../lib/virtual.ts';
import { Choice, CopyButton } from './controls.tsx';
import { CheckField } from './form.tsx';

const LINE_HEIGHT = 20;
/** Shorter texts are rendered as a whole, so that the browser can search in them. */
const VIRTUAL_FROM = 3000;

const Highlighted = ({ text }: { text: string }) => (
  <>
    {tokenize(text).map(({ type, text: part }, index) =>
      type === 'text' ? (
        part
      ) : (
        <span key={index} class={`token-${type}`}>
          {part}
        </span>
      ),
    )}
  </>
);

/** Text with line numbers. */
export function CodeView({
  text,
  label,
  actions,
}: {
  text: string;
  label: string;
  actions?: ComponentChildren;
}) {
  const lines = useMemo(() => text.replace(/\n$/, '').split('\n'), [text]);
  const box = useRef<HTMLElement>(null);
  const [offset, setOffset] = useState(0);
  const isVirtual = lines.length > VIRTUAL_FROM;
  const range = isVirtual
    ? visibleRange(lines.length, LINE_HEIGHT, offset, box.current?.clientHeight ?? 800)
    : { start: 0, end: lines.length, before: 0, after: 0 };
  return (
    <div class="code">
      <div class="code-tools">
        {actions}
        <CopyButton text={text} label={`Copy ${label}`} />
      </div>
      <section
        class="code-scroll"
        ref={box}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: long texts have to scroll with the keyboard.
        tabIndex={0}
        aria-label={label}
        onScroll={isVirtual ? (event) => setOffset(event.currentTarget.scrollTop) : undefined}
      >
        <div style={{ height: px(range.before) }} />
        {lines.slice(range.start, range.end).map((line, index) => (
          <div key={range.start + index} class="code-line">
            <span class="line-number" data-number={range.start + index + 1} />
            <code>
              <Highlighted text={line} />
            </code>
          </div>
        ))}
        <div style={{ height: px(range.after) }} />
      </section>
    </div>
  );
}

/**
 * Edits YAML. The coloured text lies behind a field with transparent letters, so that the browser does all of the
 * editing.
 */
export function CodeEditor({
  value,
  onChange,
  label,
  error,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  error?: string | undefined;
}) {
  const backdrop = useRef<HTMLPreElement>(null);
  const lines = value.split('\n');
  return (
    <div class={`editor${error ? ' has-error' : ''}`}>
      <div class="editor-field">
        <pre ref={backdrop} aria-hidden="true">
          {lines.map((line, index) => (
            <div key={index} class="code-line">
              <span class="line-number" data-number={index + 1} />
              <code>{line === '' ? ' ' : <Highlighted text={line} />}</code>
            </div>
          ))}
        </pre>
        <textarea
          class="code-font"
          aria-label={label}
          aria-invalid={error ? true : undefined}
          spellcheck={false}
          autocomplete="off"
          autocapitalize="off"
          wrap="off"
          value={value}
          onInput={(event) => onChange(event.currentTarget.value)}
          onScroll={(event) => {
            const { scrollLeft, scrollTop } = event.currentTarget;
            backdrop.current?.scrollTo({ left: scrollLeft, top: scrollTop });
          }}
        />
      </div>
      <p class="editor-error" role="status">
        {error}
      </p>
    </div>
  );
}

/** The choices for all comparisons on a page. */
export function DiffOptions() {
  const { diffLayout, isDiffCompact, hasManagedFields } = useStore(preferences);
  return (
    <div class="diff-options">
      <Choice
        label="Layout of the comparison"
        value={diffLayout}
        options={[
          { value: 'inline', label: 'Inline' },
          { value: 'split', label: 'Side by side' },
        ]}
        onChange={(value) => setPreferences({ diffLayout: value })}
      />
      <CheckField
        label="Only changes"
        checked={isDiffCompact}
        onChange={(checked) => setPreferences({ isDiffCompact: checked })}
      />
      <CheckField
        label="Managed fields"
        checked={hasManagedFields}
        onChange={(checked) => setPreferences({ hasManagedFields: checked })}
      />
    </div>
  );
}

/** What differs between two texts. The left or red one is what is there, the right or green one what a sync makes of it. */
export function DiffView({ before, after, label }: { before: string; after: string; label: string }) {
  const { diffLayout, isDiffCompact } = useStore(preferences);
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set());
  const lines = useMemo(() => diffLines(before, after), [before, after]);
  useEffect(() => setOpened(new Set()), [before, after, isDiffCompact]);
  const sections: readonly DiffSection[] = useMemo(
    () => (isDiffCompact ? toSections(lines) : [{ type: 'lines', lines }]),
    [lines, isDiffCompact],
  );
  const { added, removed } = countChanges(lines);
  if (added + removed === 0) return <p class="diff-none">No differences</p>;
  const isSplit = diffLayout === 'split';
  return (
    <section
      class={`diff diff-${diffLayout}`}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: long texts have to scroll with the keyboard.
      tabIndex={0}
      aria-label={`${label}: ${added} added, ${removed} removed lines`}
    >
      <div class="diff-lines">
        {sections.map((section, index) => {
          if (section.type === 'gap' && !opened.has(index))
            return (
              <button
                key={index}
                type="button"
                class="diff-gap"
                onClick={() => setOpened(new Set([...opened, index]))}
              >
                Show {section.lines.length} unchanged lines
              </button>
            );
          return isSplit ? (
            <SplitLines key={index} lines={section.lines} />
          ) : (
            <InlineLines key={index} lines={section.lines} />
          );
        })}
      </div>
    </section>
  );
}

const SIGNS = { same: ' ', added: '+', removed: '−' } as const;
const WORDS = { same: '', added: 'added', removed: 'removed' } as const;

const marksOf = (row: DiffRow): readonly [MarkedText, MarkedText] | undefined =>
  row.left?.type === 'removed' && row.right ? markChange(row.left.text, row.right.text) : undefined;

const Marked = ({ line, marks }: { line: DiffLine; marks: MarkedText | undefined }) =>
  marks ? (
    <>
      {marks[0]}
      {marks[1] !== '' && <mark>{marks[1]}</mark>}
      {marks[2]}
    </>
  ) : (
    <Highlighted text={line.text} />
  );

function Side({ line, marks }: { line: DiffLine | undefined; marks: MarkedText | undefined }) {
  if (!line)
    return (
      <>
        <span class="line-number" />
        <code class="diff-nothing" />
      </>
    );
  return (
    <>
      <span class="line-number" data-number={line.before ?? line.after} />
      <code class={`diff-${line.type}`} data-sign={SIGNS[line.type]}>
        {WORDS[line.type] && <span class="hidden">{WORDS[line.type]}: </span>}
        <Marked line={line} marks={marks} />
      </code>
    </>
  );
}

function SplitLines({ lines }: { lines: readonly DiffLine[] }) {
  return (
    <>
      {toRows(lines).map((row, index) => {
        const marks = marksOf(row);
        const isSame = row.left?.type === 'same';
        return (
          <div key={index} class="diff-row">
            <Side line={row.left} marks={marks?.[0]} />
            <Side
              line={isSame && row.right ? { ...row.right, before: undefined } : row.right}
              marks={marks?.[1]}
            />
          </div>
        );
      })}
    </>
  );
}

function InlineLines({ lines }: { lines: readonly DiffLine[] }) {
  // Marks come from pairs of lines, which are only known side by side.
  const marks = useMemo(() => {
    const result = new Map<DiffLine, MarkedText>();
    for (const row of toRows(lines)) {
      const found = marksOf(row);
      if (found && row.left && row.right) result.set(row.left, found[0]).set(row.right, found[1]);
    }
    return result;
  }, [lines]);
  return (
    <>
      {lines.map((line, index) => (
        <div key={index} class="diff-row">
          <span class="line-number" data-number={line.before ?? ''} />
          <span class="line-number" data-number={line.after ?? ''} />
          <code class={`diff-${line.type}`} data-sign={SIGNS[line.type]}>
            {WORDS[line.type] && <span class="hidden">{WORDS[line.type]}: </span>}
            <Marked line={line} marks={marks.get(line)} />
          </code>
        </div>
      ))}
    </>
  );
}

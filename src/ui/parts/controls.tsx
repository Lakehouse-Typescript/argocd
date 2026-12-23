/** Buttons, links, menus and other small controls. */
import type { ButtonHTMLAttributes, ComponentChildren, RefObject } from 'preact';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { base, navigate } from '../browser.tsx';
import { useTabInSight } from '../hooks.tsx';
import { formatRelative, formatTime, parseTime, relativeLifetime } from '../lib/time.ts';
import { Icon, type IconName } from './icon.tsx';

type ButtonAttributes = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'icon'>;

/** Props of {@link Button}. */
export interface ButtonProps extends ButtonAttributes {
  /** `primary` is the one thing to do here, `danger` destroys something, `quiet` has no border. */
  look?: 'normal' | 'primary' | 'danger' | 'quiet';
  icon?: IconName | undefined;
  /** Shows that the action runs. The button does nothing meanwhile. */
  isBusy?: boolean;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  children?: ComponentChildren;
}

export function Button({
  look = 'normal',
  icon,
  isBusy = false,
  buttonRef,
  children,
  class: extra,
  onClick,
  ...rest
}: ButtonProps) {
  return (
    <button
      type="button"
      class={`button button-${look}${extra ? ` ${extra}` : ''}`}
      aria-busy={isBusy || undefined}
      {...(buttonRef ? { ref: buttonRef } : {})}
      {...rest}
      onClick={isBusy ? undefined : onClick}
    >
      {isBusy ? <Spinner /> : icon && <Icon name={icon} />}
      {children !== undefined && <span class="button-text">{children}</span>}
    </button>
  );
}

/** A button that only shows an icon. The label is read out and shown as a hint. */
export function IconButton({ label, icon, ...rest }: ButtonProps & { label: string; icon: IconName }) {
  return (
    <Button
      look="quiet"
      {...rest}
      icon={icon}
      aria-label={label}
      title={label}
      class={`icon-button ${rest.class ?? ''}`}
    />
  );
}

/** A turning ring. */
export const Spinner = ({ label }: { label?: string }) => (
  <span class="spinner" {...(label ? { role: 'status', 'aria-label': label } : { 'aria-hidden': true })} />
);

interface AnchorProps {
  class?: string;
  title?: string | undefined;
  'aria-label'?: string;
  'aria-current'?: 'page' | undefined;
  children?: ComponentChildren;
}

/** A link to another view. The path is relative to the base. */
export function Link({ to, children, ...rest }: AnchorProps & { to: string }) {
  const go = (event: MouseEvent): void => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(to);
  };
  return (
    <a {...rest} href={base + to} onClick={go}>
      {children}
    </a>
  );
}

/** A link to another site. The address must have passed `safeUrl`. */
export function ExternalLink({ url, children, ...rest }: AnchorProps & { url: string }) {
  return (
    <a {...rest} class={`external ${rest.class ?? ''}`} href={url} target="_blank" rel="noopener noreferrer">
      {children}
      <Icon name="external" size={12} />
      <span class="hidden"> (opens in a new tab)</span>
    </a>
  );
}

/** One line of a {@link Menu}. */
export interface MenuItem {
  readonly label: string;
  readonly icon?: IconName;
  readonly hint?: string | undefined;
  readonly isDangerous?: boolean;
  readonly isDisabled?: boolean;
  /** An address outside of the program. Without it the item calls `onSelect`. */
  readonly url?: string;
  readonly isChecked?: boolean;
  readonly onSelect?: () => void;
}

/** A button that opens a list of actions. Works with the arrow keys, Home, End, Escape and the first letters. */
export function Menu({
  label,
  icon,
  text,
  items,
  look = 'normal',
  onOpen,
  isBusy = false,
}: {
  /** What the button is called. */
  label: string;
  icon?: IconName;
  /** What the button shows. Without it, it only has the icon. */
  text?: ComponentChildren;
  items: readonly MenuItem[];
  look?: ButtonProps['look'];
  onOpen?: () => void;
  isBusy?: boolean;
}) {
  const [isOpen, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = (returnsFocus: boolean): void => {
    setOpen(false);
    if (returnsFocus) button.current?.focus();
  };
  useLayoutEffect(() => {
    if (!isOpen || !list.current || !button.current) return;
    place(list.current, button.current);
    entriesOf(list.current)[0]?.focus({ preventScroll: true });
  }, [isOpen]);
  useEffect(() => {
    if (!isOpen) return;
    const closeOutside = (event: Event): void => {
      const { target } = event;
      if (!(target instanceof Node) || list.current?.contains(target) || button.current?.contains(target))
        return;
      setOpen(false);
    };
    const closeOnScroll = (event: Event): void => {
      if (event.target !== list.current) setOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    window.addEventListener('resize', closeOnScroll);
    window.addEventListener('scroll', closeOnScroll, true);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      window.removeEventListener('resize', closeOnScroll);
      window.removeEventListener('scroll', closeOnScroll, true);
    };
  }, [isOpen]);
  const move = (event: KeyboardEvent): void => {
    if (!list.current) return;
    const entries = entriesOf(list.current);
    const index = entries.indexOf(document.activeElement as HTMLElement);
    const targets: Readonly<Record<string, number>> = {
      ArrowDown: (index + 1) % entries.length,
      ArrowUp: (index - 1 + entries.length) % entries.length,
      Home: 0,
      End: entries.length - 1,
    };
    if (event.key === 'Escape' || event.key === 'Tab') close(event.key === 'Escape');
    else if (Object.hasOwn(targets, event.key)) entries[targets[event.key] ?? 0]?.focus();
    else if (event.key.length === 1 && event.key !== ' ') {
      const letter = event.key.toLowerCase();
      const rest = [...entries.slice(index + 1), ...entries.slice(0, index + 1)];
      rest.find((entry) => entry.textContent?.trim().toLowerCase().startsWith(letter))?.focus();
    } else return;
    if (event.key !== 'Tab') event.preventDefault();
    event.stopPropagation();
  };
  return (
    <span class="menu">
      <Button
        look={look}
        icon={icon}
        isBusy={isBusy}
        buttonRef={button}
        class={text === undefined ? 'icon-button' : 'menu-button'}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        {...(isOpen ? { 'aria-controls': id } : {})}
        // Other content may be cut off or hidden where there is little room.
        {...(typeof text === 'string' ? {} : { 'aria-label': label, title: label })}
        onClick={(event: MouseEvent) => {
          event.stopPropagation();
          if (!isOpen) onOpen?.();
          setOpen(!isOpen);
        }}
        onKeyDown={(event: KeyboardEvent) => {
          if (event.key !== 'ArrowDown' || isOpen) return;
          event.preventDefault();
          onOpen?.();
          setOpen(true);
        }}
      >
        {text !== undefined && (
          <>
            {text}
            <Icon name="chevronDown" size={12} />
          </>
        )}
      </Button>
      {isOpen && (
        <div
          class="menu-list"
          id={id}
          role="menu"
          aria-label={label}
          ref={list}
          onKeyDown={move}
          tabIndex={-1}
        >
          {items.length === 0 && <p class="menu-empty">Nothing to do here</p>}
          {items.map((item) => (
            <MenuEntry key={item.label} item={item} onClose={() => close(true)} />
          ))}
        </div>
      )}
    </span>
  );
}

function MenuEntry({ item, onClose }: { item: MenuItem; onClose: () => void }) {
  const { label, icon, hint, isDangerous, isDisabled, url, isChecked, onSelect } = item;
  const content = (
    <>
      <span class="menu-icon">{isChecked ? <Icon name="check" /> : icon && <Icon name={icon} />}</span>
      <span>
        {label}
        {hint && <small>{hint}</small>}
      </span>
    </>
  );
  const role = isChecked === undefined ? 'menuitem' : 'menuitemradio';
  const shared = {
    role,
    tabIndex: -1,
    class: `menu-item${isDangerous ? ' is-dangerous' : ''}`,
    ...(isChecked === undefined ? {} : { 'aria-checked': isChecked }),
  } as const;
  if (url)
    return (
      <a {...shared} href={url} target="_blank" rel="noopener noreferrer" onClick={onClose}>
        {content}
      </a>
    );
  return (
    <button
      {...shared}
      type="button"
      aria-disabled={isDisabled || undefined}
      onClick={(event) => {
        event.stopPropagation();
        if (isDisabled) return;
        onClose();
        onSelect?.();
      }}
    >
      {content}
    </button>
  );
}

const entriesOf = (list: HTMLElement): HTMLElement[] => [
  ...list.querySelectorAll<HTMLElement>('[role^="menuitem"]'),
];

/** Puts a list below a button, or above it when there is no room, and always inside of the window. */
function place(list: HTMLElement, anchor: HTMLElement): void {
  const edge = 8;
  const from = anchor.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = list;
  const isAbove =
    from.bottom + height + edge > window.innerHeight && from.top > window.innerHeight - from.bottom;
  const top = isAbove ? Math.max(edge, from.top - height - 4) : from.bottom + 4;
  const isRightHalf = from.left + from.width / 2 > window.innerWidth / 2;
  const left = isRightHalf ? from.right - width : from.left;
  list.style.top = `${top}px`;
  list.style.left = `${Math.max(edge, Math.min(left, window.innerWidth - width - edge))}px`;
  list.style.maxHeight = `${isAbove ? from.top - 12 : window.innerHeight - top - edge}px`;
}

/** How long ago something was. The exact time is shown as a hint. */
export function RelativeTime({ time }: { time: string | null | undefined }) {
  const at = parseTime(time);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (at === undefined) return;
    const timer = setTimeout(() => setNow(Date.now()), relativeLifetime(at, now));
    return () => clearTimeout(timer);
  }, [at, now]);
  if (at === undefined) return <span class="muted">never</span>;
  // The clock may have moved on since the last tick when new data arrives.
  const text = formatRelative(at, Math.max(now, Math.min(at, Date.now())));
  return (
    <time dateTime={new Date(at).toISOString()} title={formatTime(at)}>
      {text}
    </time>
  );
}

/** Copies a text. */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [isCopied, setCopied] = useState(false);
  useEffect(() => {
    if (!isCopied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [isCopied]);
  return (
    <IconButton
      label={isCopied ? 'Copied' : label}
      icon={isCopied ? 'check' : 'copy'}
      onClick={(event) => {
        event.stopPropagation();
        writeClipboard(text).then(setCopied, () => setCopied(false));
      }}
    />
  );
}

/** Pages without TLS have no clipboard, so there the old way is used. */
async function writeClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  const area = document.createElement('textarea');
  area.value = text;
  // Inside an open dialog nothing outside of it can take the focus.
  (document.querySelector('dialog[open]') ?? document.body).append(area);
  area.select();
  const isDone = document.execCommand('copy');
  area.remove();
  return isDone;
}

/** Buttons of which exactly one is active. */
export function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string; icon?: IconName }[];
  onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <fieldset class="choice">
      <legend class="hidden">{label}</legend>
      {options.map((option) => (
        <label key={option.value} title={option.label}>
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={option.value === value}
            onChange={() => onChange(option.value)}
          />
          <span>
            {option.icon && <Icon name={option.icon} />}
            <span class={option.icon ? 'choice-text' : ''}>{option.label}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** Links to the parts of a view. */
export function Tabs({
  label,
  tabs,
  current,
}: {
  label: string;
  tabs: readonly { id: string; label: string; to: string; badge?: ComponentChildren }[];
  current: string;
}) {
  const row = useTabInSight<HTMLElement>(current);
  return (
    <nav class="tabs" aria-label={label} ref={row}>
      {tabs.map(({ id, label: text, to, badge }) => (
        <Link key={id} to={to} aria-current={id === current ? 'page' : undefined}>
          {text}
          {badge !== undefined && badge !== null && <span class="count">{badge}</span>}
        </Link>
      ))}
    </nav>
  );
}

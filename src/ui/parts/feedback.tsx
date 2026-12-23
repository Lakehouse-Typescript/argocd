/** Notices, empty states, errors and dialogs. */
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { errorMessage, isArgoError } from '../../errors.ts';
import { closeToast, toasts } from '../browser.tsx';
import { useAction, useStore } from '../hooks.tsx';
import type { Severity } from '../lib/application.ts';
import { Button, type ButtonProps, IconButton, Spinner } from './controls.tsx';
import { Icon, type IconName } from './icon.tsx';
import { DoneMark, SeverityMark } from './status.tsx';

/** A message inside of the page. */
export function Notice({
  severity,
  title,
  children,
  actions,
}: {
  severity: Severity;
  title?: ComponentChildren;
  children?: ComponentChildren;
  actions?: ComponentChildren;
}) {
  return (
    <div class={`notice notice-${severity}`} role={severity === 'error' ? 'alert' : undefined}>
      <SeverityMark severity={severity} />
      <div class="notice-text">
        {title && <strong>{title}</strong>}
        {children && <div>{children}</div>}
      </div>
      {actions && <div class="notice-actions">{actions}</div>}
    </div>
  );
}

/** Says why something could not be loaded and offers another try. */
export function LoadError({
  error,
  title,
  onRetry,
}: {
  error: unknown;
  title: string;
  onRetry?: () => void;
}) {
  const isForbidden = isArgoError(error, 'PERMISSION_DENIED');
  return (
    <Notice
      severity="error"
      title={title}
      actions={onRetry && !isForbidden && <Button onClick={onRetry}>Try again</Button>}
    >
      <span class="long-text">{errorMessage(error)}</span>
      {isForbidden && (
        <p>You may not see this, or it does not exist. An administrator can give you access.</p>
      )}
    </Notice>
  );
}

/** Fills a place where nothing is. */
export function Empty({
  icon,
  title,
  children,
  actions,
  isPage = false,
}: {
  icon: IconName;
  title: string;
  /** Whether it is all that the page shows. Then its title is the main heading. */
  isPage?: boolean;
  children?: ComponentChildren;
  actions?: ComponentChildren;
}) {
  return (
    <div class="empty">
      <Icon name={icon} size={28} />
      {isPage ? <h1 tabIndex={-1}>{title}</h1> : <h2>{title}</h2>}
      {children && <div class="empty-text">{children}</div>}
      {actions && <div class="empty-actions">{actions}</div>}
    </div>
  );
}

/** Stands for content that is still on its way. It only appears when the wait is noticeable. */
export const Loading = ({ label = 'Loading' }: { label?: string }) => (
  <div class="loading">
    <Spinner label={label} />
    <span aria-hidden="true">{label}…</span>
  </div>
);

/** Shows what was loaded, or why it is missing. */
export function Await<T>({
  loaded,
  what,
  children,
}: {
  loaded: { data: T | undefined; error: unknown; reload: () => void };
  /** What is loaded, as in "Cannot load the clusters". */
  what: string;
  children: (data: T) => ComponentChildren;
}) {
  const { data, error, reload } = loaded;
  return (
    <>
      {error !== undefined && <LoadError error={error} title={`Cannot load ${what}`} onRetry={reload} />}
      {data !== undefined ? children(data) : error === undefined && <Loading label={`Loading ${what}`} />}
    </>
  );
}

/** Messages at the edge of the page. */
export function Toasts() {
  const shown = useStore(toasts);
  return (
    <section class="toasts" aria-label="Messages" aria-live="polite">
      {shown.map(({ id, type, title, detail }) => (
        <div key={id} class={`toast toast-${type}`} role={type === 'error' ? 'alert' : undefined}>
          {type === 'error' ? <SeverityMark severity="error" /> : <DoneMark />}
          <div class="notice-text">
            <strong>{title}</strong>
            {detail && <div class="long-text">{detail}</div>}
          </div>
          <IconButton label="Close this message" icon="close" onClick={() => closeToast(id)} />
        </div>
      ))}
    </section>
  );
}

/** A window above the page. The page behind it cannot be used until it is closed. */
export function Dialog({
  title,
  size = 'medium',
  onClose,
  children,
  footer,
  onSubmit,
}: {
  title: ComponentChildren;
  /** `side` takes the right edge of the window and its full height. */
  size?: 'small' | 'medium' | 'large' | 'side';
  onClose: () => void;
  children: ComponentChildren;
  footer?: ComponentChildren;
  /** Makes the dialog a form, so that Enter sends it. */
  onSubmit?: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const before = document.activeElement;
    dialog.showModal();
    // Without a field that asks for the focus it would land on the button that closes the dialog.
    const first = dialog.querySelector<HTMLElement>('[data-autofocus]');
    (first ?? dialog.querySelector<HTMLElement>('h2'))?.focus();
    return () => {
      dialog.close();
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    };
  }, []);
  const body = (
    <>
      <header class="dialog-header">
        <h2 id={id} tabIndex={-1}>
          {title}
        </h2>
        <IconButton label="Close" icon="close" onClick={onClose} />
      </header>
      <div class="dialog-body">{children}</div>
      {footer && <footer class="dialog-footer">{footer}</footer>}
    </>
  );
  return (
    <dialog
      ref={ref}
      class={`dialog dialog-${size}`}
      aria-labelledby={id}
      onCancel={(event) => {
        // The view decides whether the dialog goes away; the browser must not close it on its own.
        event.preventDefault();
        if (event.target === ref.current) onClose();
      }}
    >
      {onSubmit ? (
        <form
          class="dialog-content"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          {body}
        </form>
      ) : (
        <div class="dialog-content">{body}</div>
      )}
    </dialog>
  );
}

/** Asks before something is destroyed. */
export function ConfirmDialog({
  title,
  children,
  action,
  look = 'danger',
  /** What has to be typed first. Used for what cannot be brought back. */
  typed,
  onConfirm,
  onClose,
}: {
  title: string;
  children?: ComponentChildren;
  action: string;
  look?: ButtonProps['look'];
  typed?: string | undefined;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const [text, setText] = useState('');
  const { isRunning, error, run } = useAction();
  const id = useId();
  const isReady = typed === undefined || text === typed;
  const confirm = (): void => {
    if (!isReady) return;
    run(async () => {
      await onConfirm();
      onClose();
    });
  };
  return (
    <Dialog
      title={title}
      size="small"
      onClose={onClose}
      onSubmit={confirm}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" look={look} isBusy={isRunning} aria-disabled={!isReady || undefined}>
            {action}
          </Button>
        </>
      }
    >
      <div class="stack">
        {children}
        {typed !== undefined && (
          <div class="field">
            <label for={id}>
              Type <kbd>{typed}</kbd> to confirm
            </label>
            <input
              id={id}
              type="text"
              autocomplete="off"
              spellcheck={false}
              data-autofocus
              value={text}
              onInput={(event) => setText(event.currentTarget.value)}
            />
          </div>
        )}
        {error !== undefined && (
          <Notice severity="error" title="That did not work">
            <span class="long-text">{errorMessage(error)}</span>
          </Notice>
        )}
      </div>
    </Dialog>
  );
}

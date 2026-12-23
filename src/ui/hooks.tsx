/** Hooks that connect views to stores, requests and streams. */

import type { RefObject } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api, base, lostStreams, page } from './browser.tsx';
import { follow } from './lib/follow.ts';
import { isAborted } from './lib/request.ts';
import type { Store } from './lib/store.ts';

/** The value of a store, or a part of it. The view renders again when it changes. */
export function useStore<T>(store: Store<T>): T;
export function useStore<T, U>(store: Store<T>, select: (value: T) => U): U;
export function useStore<T, U>(store: Store<T>, select?: (value: T) => U): T | U {
  const read = (): T | U => (select ? select(store.value) : store.value);
  const [, render] = useState(0);
  const shown = useRef(read());
  shown.current = read();
  const latest = useRef(read);
  latest.current = read;
  useLayoutEffect(() => {
    const check = (): void => {
      if (!Object.is(latest.current(), shown.current)) render((count) => count + 1);
    };
    check();
    return store.subscribe(check);
  }, [store]);
  return shown.current;
}

/** The state of something that is loaded. */
export interface Loaded<T> {
  /** The last result. Stays while it is loaded again. */
  readonly data: T | undefined;
  readonly error: unknown;
  readonly isLoading: boolean;
  /** Loads again. */
  readonly reload: () => void;
  /** Shows a result that is already known, such as the answer to a change. */
  readonly set: (data: T) => void;
}

/**
 * Loads something when the view appears and whenever one of the inputs changes. The request is aborted when the
 * result is no longer needed.
 *
 * @param identity what the data belongs to. Old data is only kept while this stays the same.
 */
export function useLoaded<T>(
  load: (signal: AbortSignal) => Promise<T>,
  inputs: readonly unknown[],
  identity = '',
): Loaded<T> {
  const [state, setState] = useState<{ data?: T; error?: unknown; isLoading: boolean; identity: string }>({
    isLoading: true,
    identity,
  });
  const [round, setRound] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState((current) =>
      current.identity === identity ? { ...current, isLoading: true } : { isLoading: true, identity },
    );
    load(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ data, isLoading: false, identity });
      },
      (error: unknown) => {
        if (controller.signal.aborted || isAborted(error)) return;
        setState((current) => ({ ...current, error, isLoading: false }));
      },
    );
    return () => controller.abort();
  }, [...inputs, identity, round]);
  const reload = useCallback(() => setRound((value) => value + 1), []);
  const set = useCallback((data: T) => setState({ data, isLoading: false, identity }), [identity]);
  const isCurrent = state.identity === identity;
  return {
    data: isCurrent ? state.data : undefined,
    error: isCurrent ? state.error : undefined,
    isLoading: state.isLoading || !isCurrent,
    reload,
    set,
  };
}

/** Follows a stream while the view exists. Returns the error that ended it. */
export function useFollowed<T>(
  open: (signal: AbortSignal) => AsyncIterable<T>,
  onMessage: (message: T) => void,
  inputs: readonly unknown[],
): unknown {
  const [error, setError] = useState<unknown>();
  const handler = useRef(onMessage);
  handler.current = onMessage;
  useEffect(() => {
    const controller = new AbortController();
    const stream = Symbol('stream');
    const setFailure = (failure: unknown): void =>
      lostStreams.update((current) => {
        if (current.get(stream) === failure) return current;
        const next = new Map(current);
        if (failure === undefined) next.delete(stream);
        else next.set(stream, failure);
        return next;
      });
    setError(undefined);
    follow({
      open,
      onMessage: (message) => handler.current(message),
      onFailure: setFailure,
      signal: controller.signal,
      page,
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure);
    });
    return () => {
      controller.abort();
      setFailure(undefined);
    };
  }, inputs);
  return error;
}

/** Runs one change at a time and says whether it is running. */
export function useAction(): {
  isRunning: boolean;
  error: unknown;
  run: (action: () => Promise<void>) => void;
  reset: () => void;
} {
  const [state, setState] = useState<{ isRunning: boolean; error: unknown }>({
    isRunning: false,
    error: undefined,
  });
  const isMounted = useRef(true);
  const isRunning = useRef(false);
  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);
  const run = useCallback((action: () => Promise<void>) => {
    if (isRunning.current) return;
    isRunning.current = true;
    setState({ isRunning: true, error: undefined });
    action()
      .then(
        () => undefined,
        (error: unknown) => error,
      )
      .then((error) => {
        isRunning.current = false;
        if (isMounted.current) setState({ isRunning: false, error });
      });
  }, []);
  const reset = useCallback(() => setState({ isRunning: false, error: undefined }), []);
  return { ...state, run, reset };
}

/** Whether the person may do something, by the rules of RBAC. Undefined as long as it is not known. */
export function useCan(resource: string, action: string, object: string | undefined): boolean | undefined {
  const { data, error } = useLoaded(
    (signal) => can(resource, action, object, signal),
    [resource, action, object],
    `${resource}/${action}/${object}`,
  );
  return error === undefined ? data : false;
}

export async function can(
  resource: string,
  action: string,
  object: string | undefined,
  signal?: AbortSignal,
): Promise<boolean | undefined> {
  // Servers merge slashes in the path, so they cannot be asked about objects with addresses, such as clusters.
  if (object === undefined || object.includes('//')) return undefined;
  // Single slashes are part of the route.
  const escaped = object.split('/').map(encodeURIComponent).join('/');
  const answer = await api.get<{ value?: string }>(`/v1/account/can-i/${resource}/${action}/${escaped}`, {
    signal,
  });
  return answer.value === 'yes';
}

/** The size of an element, kept up to date. */
export function useSize(ref: RefObject<HTMLElement | null>): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = (): void => {
      const { clientWidth: width, clientHeight: height } = element;
      setSize((current) =>
        current.width === width && current.height === height ? current : { width, height },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return size;
}

const PHONE = window.matchMedia('(max-width: 760px)');

/** Whether the page has the layout for phones. The width is the one of the style sheets. */
export function usePhone(): boolean {
  const [isPhone, setPhone] = useState(PHONE.matches);
  useEffect(() => {
    const update = (): void => setPhone(PHONE.matches);
    PHONE.addEventListener('change', update);
    return () => PHONE.removeEventListener('change', update);
  }, []);
  return isPhone;
}

/** Keeps the chosen one of a row of tabs in sight when there is no room for all. Returns the ref for the row. */
export function useTabInSight<T extends HTMLElement>(current: string): RefObject<T | null> {
  const row = useRef<T>(null);
  useLayoutEffect(() => {
    const tab = row.current?.querySelector<HTMLElement>('[aria-current], [aria-selected=true]');
    if (tab && row.current)
      row.current.scrollLeft =
        tab.offsetLeft - row.current.offsetLeft - (row.current.clientWidth - tab.offsetWidth) / 2;
  }, [current]);
  return row;
}

/** Sets the title of the page. */
export function useTitle(title: string): void {
  useEffect(() => {
    document.title = `${title} · Argo CD`;
  }, [title]);
}

/** Calls a function when a key is pressed outside of fields. */
export function useHotkey(key: string, action: () => void): void {
  const latest = useRef(action);
  latest.current = action;
  useEffect(() => {
    const listen = (event: KeyboardEvent): void => {
      const { target } = event;
      const isTyping =
        target instanceof HTMLElement &&
        (target.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
      if (event.key !== key || isTyping || event.ctrlKey || event.metaKey || event.altKey) return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      latest.current();
    };
    document.addEventListener('keydown', listen);
    return () => document.removeEventListener('keydown', listen);
  }, [key]);
}

/** A value that follows another one after a pause, so that not every key stroke has consequences. */
export function useDelayed<T>(value: T, milliseconds: number): T {
  const [delayed, setDelayed] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDelayed(value), milliseconds);
    return () => clearTimeout(timer);
  }, [value, milliseconds]);
  return delayed;
}

/** The address of a file or page of the server below the base. */
export const serverPath = (path: string): string => base + path;

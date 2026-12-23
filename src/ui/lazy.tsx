/** Splits the program into parts that are loaded when they are needed. */
import type { ComponentType } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { LoadError, Loading } from './parts/feedback.tsx';

/** Loads the program of a view when it is opened for the first time. */
export function lazy<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  let View: ComponentType<P> | undefined;
  return function LazyView(props: P) {
    const [, render] = useState(0);
    const [error, setError] = useState<unknown>();
    useEffect(() => {
      if (View || error !== undefined) return;
      let isWanted = true;
      load().then(
        (loaded) => {
          View = loaded;
          if (isWanted) render((count) => count + 1);
        },
        (failure: unknown) => isWanted && setError(failure),
      );
      return () => {
        isWanted = false;
      };
    }, [error]);
    if (View) return <View {...props} />;
    if (error === undefined) return <Loading />;
    // After an update of the server the files of the old version are gone.
    return (
      <LoadError
        error={error}
        title="This part of the page cannot be loaded"
        onRetry={() => window.location.reload()}
      />
    );
  };
}

import React, { lazy, useState, type ComponentType } from 'react';

/**
 * Pure decision logic. `current()` returns the same built value until
 * `resetAfterFailure()` is called AND the loader has rejected since the build.
 * Never call resetAfterFailure during render: do it once per mount/open.
 */
export function createRetryingLoader<T>(
  make: (load: () => Promise<any>) => T,
  loader: () => Promise<any>
): { current: () => T; resetAfterFailure: () => void } {
  let failed = false;
  const build = () =>
    make(() =>
      loader().catch((err) => {
        failed = true;
        throw err;
      })
    );
  let cur = build();
  return {
    current: () => cur,
    resetAfterFailure: () => {
      if (failed) {
        failed = false;
        cur = build();
      }
    },
  };
}

/** React.lazy that retries the import the next time the screen is opened (mounted) after a failure. */
export function lazyWithRetry<C extends ComponentType<any>>(
  loader: () => Promise<{ default: C }>
): ComponentType<React.ComponentProps<C>> {
  const r = createRetryingLoader((load) => lazy(load), loader);
  return function LazyWithRetry(props: React.ComponentProps<C>) {
    // Chosen once per mount, so a re-render never starts a second import.
    const [Comp] = useState(() => {
      r.resetAfterFailure();
      return r.current() as ComponentType<any>;
    });
    return React.createElement(Comp, props);
  };
}

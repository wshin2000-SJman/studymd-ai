import React, { lazy, type ComponentType } from 'react';

/**
 * Builds a value with `make(load)`, and rebuilds it on the next `get()` after
 * `load` has rejected. React.lazy caches a rejected import forever, so a retry
 * needs a fresh lazy component.
 */
export function retryable<T>(
  make: (load: () => Promise<any>) => T,
  loader: () => Promise<any>
): () => T {
  let failed = false;
  const build = () =>
    make(() =>
      loader().catch((err) => {
        failed = true;
        throw err;
      })
    );
  let current = build();
  return () => {
    if (failed) {
      failed = false;
      current = build();
    }
    return current;
  };
}

/** React.lazy that tries the import again on the next render after a failure. */
export function lazyWithRetry<C extends ComponentType<any>>(
  loader: () => Promise<{ default: C }>
): ComponentType<React.ComponentProps<C>> {
  const get = retryable((load) => lazy(load), loader);
  return function LazyWithRetry(props: React.ComponentProps<C>) {
    const Comp = get() as ComponentType<any>;
    return React.createElement(Comp, props);
  };
}

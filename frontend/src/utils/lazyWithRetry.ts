import React, { lazy, type ComponentType } from 'react';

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

export type RetryableLazy<P> = ComponentType<P> & { retryAfterFailure: () => void };

/**
 * React.lazy whose failed import can be retried. Render only reads the current
 * lazy; call `retryAfterFailure()` from outside render (e.g. the error
 * boundary's onError) once the error has been shown, so the next open re-imports.
 */
export function lazyWithRetry<C extends ComponentType<any>>(
  loader: () => Promise<{ default: C }>
): RetryableLazy<React.ComponentPropsWithRef<C>> {
  const r = createRetryingLoader((load) => lazy(load), loader);
  // forwardRef so components like the editor still get their ref.
  const Wrapper = React.forwardRef(function LazyWithRetry(props: any, ref) {
    return React.createElement(r.current() as ComponentType<any>, { ...props, ref });
  });
  return Object.assign(Wrapper, { retryAfterFailure: r.resetAfterFailure }) as unknown as RetryableLazy<
    React.ComponentPropsWithRef<C>
  >;
}

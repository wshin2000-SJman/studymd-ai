import { useEffect, useRef } from 'react';

/**
 * Sheets and prompts drawn over a screen. The system back button closes the newest one before
 * any screen is left (`MobileApp.goBack` asks `closeTopLayer` first).
 */
export interface BackLayers {
  /** Adds a layer on top; returns a function that takes it away again. */
  add: (close: () => void) => () => void;
  /** Closes the top layer. False = there was none. */
  closeTop: () => boolean;
  size: () => number;
}

export function backLayers(): BackLayers {
  const stack: { close: () => void }[] = [];
  return {
    add(close) {
      const entry = { close };
      stack.push(entry);
      return () => {
        const i = stack.indexOf(entry);
        if (i >= 0) stack.splice(i, 1);
      };
    },
    closeTop() {
      const top = stack[stack.length - 1];
      if (!top) return false;
      top.close();
      return true;
    },
    size: () => stack.length,
  };
}

/** The phone app's one stack. */
export const phoneBackLayers = backLayers();

export function closeTopLayer(): boolean {
  return phoneBackLayers.closeTop();
}

/**
 * While mounted (and `active`), back calls `close` instead of leaving the screen. A sheet that is
 * busy passes a close that does nothing: back is still taken, the sheet stays.
 */
export function useBackLayer(close: () => void, active = true): void {
  const ref = useRef(close);
  ref.current = close;
  useEffect(() => {
    if (!active) return;
    return phoneBackLayers.add(() => ref.current());
  }, [active]);
}

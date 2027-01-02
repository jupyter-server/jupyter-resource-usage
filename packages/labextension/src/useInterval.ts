import { useEffect, useRef } from 'react';

/**
 * Call `callback` every `delay` ms, or never when `delay` is `null`.
 *
 * The latest `callback` is always the one called, and passing a new
 * `callback` on every render does not restart the timer.
 */
const useInterval = (callback: () => any, delay: number | null): void => {
  const savedCallback = useRef<() => any>();

  useEffect(() => {
    savedCallback.current = callback;
  });

  useEffect(() => {
    if (delay === null) {
      return;
    }
    const id = setInterval(() => {
      if (savedCallback.current) {
        savedCallback.current();
      }
    }, delay);
    return () => {
      clearInterval(id);
    };
  }, [delay]);
};

export default useInterval;

import { useRef, type ReactNode } from 'react';
import { useFocusTrap } from '../app/hooks/useFocusTrap.ts';

// Screens built on the focus trap, for tests/focus-trap-behavior.test.ts. Written in JSX like the app's own screens;
// test files are plain TypeScript.

/** A blocking screen built on the trap, with two buttons unless given other content. */
export function Screen(props: {
  label: string;
  active?: boolean;
  onEscape?: () => void;
  children?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, props.active ?? true, props.onEscape);
  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label={props.label} tabIndex={-1}>
      {props.children ?? (
        <div>
          <button type="button">{props.label} first</button>
          <button type="button">{props.label} last</button>
        </div>
      )}
    </div>
  );
}

/** A screen that focuses its own main control as it appears. */
export function PlacedScreen() {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref);
  return (
    <div ref={ref} tabIndex={-1}>
      <button type="button">Other</button>
      <input aria-label="Password" autoFocus />
    </div>
  );
}

/** A screen whose element is not on the page. */
export function DetachedScreen(props: { onEscape: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  if (ref.current == null) ref.current = document.createElement('div');
  useFocusTrap(ref, true, props.onEscape);
  return null;
}

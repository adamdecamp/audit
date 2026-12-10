import { createRequire, register } from 'node:module';
import { JSDOM } from 'jsdom';

/**
 * A browser page for component tests: a jsdom window installed as the global `window` and `document`, with its DOM
 * classes (HTMLElement, KeyboardEvent, ...) as globals too, the way they are in a browser. Import this module first,
 * then import React components with `await import(...)`: importing it also lets Node load .tsx files, which it cannot
 * compile on its own (see scripts/tsx-loader-hooks.mjs). Only test files that import it pay for that.
 */
register('../scripts/tsx-loader-hooks.mjs', import.meta.url);

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true
});
const page = dom.window as unknown as Window & typeof globalThis;
const globals = globalThis as Record<string, unknown>;
for (const key of Object.getOwnPropertyNames(page))
  if (!(key in globalThis)) globals[key] = (page as unknown as Record<string, unknown>)[key];
// Node has its own FormData and Event, which a jsdom <form> and window do not accept; the page's must win.
for (const key of ['FormData', 'Event', 'CustomEvent'] as const) globals[key] = page[key];
globals.window = page;
globals.document = page.document;
// React warns unless it knows tests wrap updates in act(), which Testing Library does.
globals.IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no layout, so offsetParent is always null and every control would count as hidden. Treat an element as
// on screen unless it or a parent is `hidden` or `display: none`, which is what the app's checks rely on.
const onScreen = (element: HTMLElement | null): boolean =>
  !element ||
  (!element.hidden && element.style.display !== 'none' && onScreen(element.parentElement));
Object.defineProperty(page.HTMLElement.prototype, 'offsetParent', {
  configurable: true,
  get(this: HTMLElement) {
    return onScreen(this) ? this.parentElement : null;
  }
});

/**
 * Dispatches an event as coming from the user, as a real keystroke or click would. jsdom marks every event a script
 * dispatches as untrusted, and the app ignores untrusted input when it tracks unsaved entries. jsdom's own dispatch
 * (which its utilities expose) is what it uses for real user input, and it keeps the event trusted.
 */
export function dispatchTrusted(target: EventTarget, event: Event) {
  const { implForWrapper } = createRequire(import.meta.url)('jsdom/lib/generated/idl/utils.js') as {
    implForWrapper: (wrapper: object) => {
      isTrusted: boolean;
      _dispatch: (event: unknown) => boolean;
    };
  };
  const eventImpl = implForWrapper(event);
  eventImpl.isTrusted = true;
  return implForWrapper(target)._dispatch(eventImpl);
}

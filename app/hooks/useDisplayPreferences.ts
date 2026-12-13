'use client';
import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import {
  applyColorScheme,
  colorSchemeStorageKey,
  defaultColorSchemeId,
  parseColorSchemeChoice,
  resolveColorScheme,
  type ColorSchemeChoice
} from '../lib/color-schemes.ts';

/**
 * Dark Mode and the color scheme: display preferences kept in this browser, restored once the page hydrates and
 * saved whenever the operator changes them.
 */
export function useDisplayPreferences(hydrated: boolean) {
  const [dark, setDark] = useState(false),
    [colorScheme, setColorScheme] = useState<ColorSchemeChoice>({ id: defaultColorSchemeId });
  /** Reads the saved preferences, and clears records that older versions kept in this browser. */
  const restoreDisplayPreferences = useCallback(() => {
    try {
      localStorage.removeItem('isut-data-v2');
      setDark(localStorage.getItem('isut-theme') === 'dark');
      setColorScheme(parseColorSchemeChoice(localStorage.getItem(colorSchemeStorageKey)));
    } catch {}
  }, []);
  useEffect(() => {
    if (hydrated)
      try {
        localStorage.setItem('isut-theme', dark ? 'dark' : 'light');
      } catch {}
  }, [dark, hydrated]);
  // The color scheme recolors the brand colors in globals.css; it is a display preference kept like Dark Mode.
  // The saved scheme is applied before the first paint, so the original colors never flash; after that the choice drives it.
  useLayoutEffect(() => {
    try {
      applyColorScheme(
        resolveColorScheme(parseColorSchemeChoice(localStorage.getItem(colorSchemeStorageKey))),
        document.documentElement
      );
    } catch {}
  }, []);
  useLayoutEffect(() => {
    try {
      if (localStorage.getItem('isut-theme') === 'dark')
        document.querySelector('main.app')?.classList.add('dark');
    } catch {}
  }, []);
  useEffect(() => {
    if (!hydrated) return;
    applyColorScheme(resolveColorScheme(colorScheme), document.documentElement);
    try {
      localStorage.setItem(colorSchemeStorageKey, JSON.stringify(colorScheme));
    } catch {}
  }, [colorScheme, hydrated]);
  return { dark, setDark, colorScheme, setColorScheme, restoreDisplayPreferences };
}

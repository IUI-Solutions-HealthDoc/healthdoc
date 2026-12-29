"use client";

import { useEffect } from "react";

const DEFAULT_TITLE = "HealthDoc HIMS";
/** Titles asked for by the headings on screen, the newest last. */
const wanted: { title: string }[] = [];
let observer: MutationObserver | null = null;

function apply() {
  const title = wanted.at(-1)?.title;
  if (title && document.title !== title) document.title = title;
}

/**
 * Names the browser tab after the page, for screen readers, tabs and history.
 *
 * Setting document.title once is not enough: on a click in the menu Next puts
 * its own default title in the head after the page has mounted, so every page
 * opened that way was called "HealthDoc HIMS" (live site, 29 Dec 2026).
 */
export function usePageTitle(title: string) {
  useEffect(() => {
    const entry = { title: `${title} · ${DEFAULT_TITLE}` };
    wanted.push(entry);
    apply();
    if (!observer) {
      observer = new MutationObserver(apply);
      observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    }
    return () => {
      wanted.splice(wanted.indexOf(entry), 1);
      if (wanted.length) return apply();
      observer?.disconnect();
      observer = null;
      document.title = DEFAULT_TITLE;
    };
  }, [title]);
}

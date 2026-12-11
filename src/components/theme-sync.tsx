"use client";

import { useEffect } from "react";
import { subscribeTheme } from "@/components/theme-toggle";

/**
 * Keeps this page on the theme the browser has saved, wherever the choice is
 * made. The storage handler that applies a choice saved from another tab
 * lives in `subscribeTheme`, and a control mounts it only where the control
 * is: the login page and Settings. This is mounted once from the root layout,
 * so every page has it, and a page with no control - an open inbox - follows
 * a tab that switched to Dark without a reload. Renders nothing.
 */
export function ThemeSync() {
  useEffect(() => subscribeTheme(() => {}), []);

  return null;
}

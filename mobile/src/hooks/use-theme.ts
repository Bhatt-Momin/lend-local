/**
 * Learn more about light and dark modes:
 * https://docs.expo.dev/guides/color-schemes/
 */

import { Colors } from '@/constants/theme';

export function useTheme() {
  // The app uses a dark surface palette throughout; always return dark text/background tokens
  // so OS Light Mode cannot produce dark text on dark surfaces.
  return Colors.dark;
}

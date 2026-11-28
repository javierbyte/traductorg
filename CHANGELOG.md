# Changelog

## 1.1.0 — 2026-11-28

### Added

- Text inside pictures is left alone. Each detected line is measured for how
  sharp its edges are and how calm its surroundings are; text in photos,
  thumbnails and scans, and text that is not upright, is skipped before it
  is recognized. Crisp text in a graphic, such as a logo, is still
  translated.
- A "Style" picker next to the languages, with six ways to draw
  translations: page colors (the new default), outlined, tinted,
  highlighter, black and the previous red block. The choice is remembered,
  and `?render=` in the address sets it for one visit.
- The diagnostics panel counts the lines skipped as picture text.

### Changed

- Translations take the colors of the text they cover, underlined in red,
  instead of sitting on a red block.
- A translation that wraps is set smaller until it fits its box, and the box
  grows downward if it still does not fit, so text is no longer cut off.
- Colors read from the page are averaged rather than rounded to a coarse
  grid, so white comes back as white.
- The overlay's rules moved from `style.css` to `overlay.css`.

## 1.0.0

The first version: live OCR and translation of a shared window, entirely in
the browser. See the git history for details.

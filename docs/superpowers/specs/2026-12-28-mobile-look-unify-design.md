# Phone app: same colours, font and icon as the desktop (2026-12-28)

## Why
The user installed the v1.1.1 APK. Nothing was broken, but the phone app looked like a different
app: white/grey system colours, the phone's default font and a plain book icon, while the desktop
uses the Warm Paper theme, D2Coding and the librarian illustration.

## What (decided by the user)
- The phone app uses the desktop's colours (Warm Paper) and font (D2Coding).
- The phone app keeps only the Warm Paper theme: the theme choice disappears from phone settings.
- **The desktop is not touched**: its four themes and theme setting stay as they are.
- The Android launcher icon is the desktop icon (`frontend/public/icon-512.png`, the librarian).

## Calls (mine, accepted by the user)
- Phone screens follow Warm Paper even when the phone is in system dark mode.
- A theme saved earlier on the phone is ignored; the phone always applies `warm-paper` (without
  overwriting the stored value, so nothing changes for the desktop code path).
- Adaptive icon: the illustration fills the 108dp canvas as the background layer, scaled so the
  face and shoulders stay inside the 66dp safe zone; the foreground is empty. No monochrome
  (themed) icon, because an illustration has no single-colour form. Legacy `mipmap-*` PNGs for
  launchers without adaptive icons.
- Screen layout (library → reader → editor, bottom sheets) does not change.

## Approaches
| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Phone CSS uses the same CSS variables as the desktop (`--c-slate-*`, `--c-accent-*` in `index.css`) with `data-theme="warm-paper"` forced on the phone | One source of colours; a later Warm Paper tweak reaches both |
| B | Copy Warm Paper hex values into `mobile.css` | Quick, but the two drift apart again |

## Left to the builder
Exact mapping of each phone colour (background, text, borders, sheet, buttons, danger) to the
Warm Paper variables; PNG sizes for `mipmap-*`.

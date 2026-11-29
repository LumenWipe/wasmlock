# Brand assets

The identity files for wasmlock. Use them as they are. Every vector file is hand-built, has a title and a description for screen readers, and contains no text elements and no font references.

## Files

| File | What it is |
| --- | --- |
| `wasmlock-icon.svg` | App icon: the mark on a rounded square (corner radius 22 percent) in `#0C0E12`, with the pinned square in blue. 1000 by 1000 |
| `wasmlock-icon-512.png`, `wasmlock-icon-180.png` | The icon rendered for avatars (512) and for touch icons (180) |
| `wasmlock-favicon.svg` | The icon simplified for 16 to 32 pixel use (see The mark) |
| `wasmlock-mark.svg`, `wasmlock-mark-white.svg` | The mark alone on a transparent background, in ink `#15181E` and in white `#F6F7F8` |
| `wasmlock-lockup-black.svg`, `wasmlock-lockup-white.svg` | The mark followed by the lowercase wordmark, horizontal, for light and for dark surfaces. The mark height equals the ascender height of the wordmark and the gap between them is 25 units (0.35 of the mark height) |
| `wasmlock-social.svg`, `wasmlock-social.png` | The 1280 by 640 card shown when the repository link is shared. The PNG is what ships |
| `OFL.txt` | The license of the font the wordmark was drawn from |

## The mark

A padlock whose body holds a grid of six small squares in two rows of three, one for each byte of code the lock protects. Five are open and one is filled: the pinned hash, placed in the center of the lower row where a keyhole would be. The mark is drawn on a 1.5 unit grid in a 60 by 72 unit box: a body 60 wide and 48 tall (ratio 1.25) with a corner radius of 6, a round shackle 36 wide (60 percent of the body) and 10.5 thick, and cells of 9 units with a constant gap of 6. The shackle thickness matches the stem of the wordmark letters.

In the icon, the social card and the favicon the pinned square is blue. In the single color files it is solid like the body, so it reads as the one hole that is missing from the grid.

The favicon drops the grid: it keeps the padlock silhouette and replaces the six cells with one blue square of 12 units at the keyhole position, so the lock stays clear at 16 px.

## Palette

| Name | Hex | Use |
| --- | --- | --- |
| Ground | `#0C0E12` | Icon and dark surfaces |
| Off white | `#F6F7F8` | Mark and text on dark, paper on light |
| Ink | `#15181E` | Mark and text on light |
| Accent blue | `#2F5BFF` | The identity color on light surfaces |
| Accent blue on dark | `#7BA2FF` | The pinned square on dark surfaces |
| Secondary on dark | `#B6BBC4` | Secondary text on dark |

Use the black lockup on light surfaces and the white lockup on dark surfaces. The text of the social card is set in Geist Medium and Geist Regular, also converted to outlines.

## Do not

- Stretch, squeeze, rotate or skew the mark or the lockup.
- Recolor them. Use ink, white, or the blue pinned square exactly as in the files.
- Add effects: shadows, glows, gradients, outlines, bevels.
- Redraw the wordmark in another font or set it with a live font.
- Separate the mark from the wordmark inside the lockup or change the space between them.
- Place them on a busy image or on a background with less than 4.5:1 contrast against the logo color.
- Put the mark inside another shape other than the icon square.

## Font license

The wordmark and the text of the social card are outlines of Geist (Geist Medium for the wordmark and the card headline, Geist Regular for the card's last line), copyright 2023 Vercel in collaboration with basement.studio, licensed under the SIL Open Font License 1.1. The outlines carry no font file, no font name and no reference to a font.

We include the license as `OFL.txt` to be safe. The license requires its text to travel with the Font Software and with any modified version of it, and outlined letterforms taken from the font are a derived work of its glyph shapes. Printing or rendering text with the font does not require it, so strictly the file may not be needed for artwork only, but keeping it costs nothing and removes any doubt. The font declares no Reserved Font Name, and the outlines are not distributed as a font.

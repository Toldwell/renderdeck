# Renderdeck design

The dashboard answers two questions from across the room: what is rendering, and when is it done. Everything else is smaller.

## Logo

A stack of queued jobs, with a progress ring on the front one. Use `mark` at 24 px and up, and `mark-small` (front card only) below that, including favicons. One color only: black, white or `currentColor`. Do not tint it with a machine color.

The wordmark is set in Inter Display SemiBold and converted to outlines, so no font file is needed. Inter is under the SIL Open Font License 1.1.

## Colors

| Role | Value |
|---|---|
| Page | `#000000` |
| Tile | `#121212` |
| Text | `#F5F5F5` |
| Secondary text, offline | `#8F8F8F` |
| Remaining progress | `#4D4D4D` |
| Trouble: failed, stalled | `#FF9F0A` |

Orange always means trouble. Red is not used. Finished jobs are plain text, not green.

## Type

`-apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif`, with `font-variant-numeric: tabular-nums`. Do not ship or embed Apple's fonts.

- **Finish time:** the largest thing on the page. 700, up to 200 px on desktop, about 23% of the width on a phone.
- **State word** (Failed, Stalled, Offline): 46 px, 700. 36 px on a phone.
- **Job name:** 20 px, 700. 28 px in the lead tile.
- **Caption** (machine, then program): 12 px, 700, uppercase, 1.4 px letter spacing.
- **Details:** 15 px, 600.

## Tiles

- 12 px corners, 6 px gaps, no borders, shadows or gradients.
- The next render to finish gets the lead tile. Other active jobs follow, then queued, failed, stalled, offline and history.
- When something has failed, the header shows the count in orange, so it is visible before scrolling on a phone.
- Show only what was reported. With no time estimate, show the percent in the large slot. With no percent, show the elapsed time and an empty track. Never guess.

## Progress bar

A solid block for what is done, a 6 px gap, then a thin line for what is left. The block uses the machine color and the line is `#4D4D4D`. The line is a fifth of the block's height, and at least 3 px.

- Queued: a small square, then the line.
- Several stages: one bar per stage, side by side, with the current stage's name in full-brightness text.
- Finished: a solid block with no line.

## States

| State | Tile | Bar |
|---|---|---|
| Rendering | Normal | Machine color |
| Queued | Normal, names the job it waits for | Small square |
| Stalled | 3 px orange outline, orange word, time since the last frame | Stops where it was, machine color |
| Failed | Filled orange, black text, the error as reported | Black, stops where it failed |
| Offline | Normal, gray word, time of the last report | None |

Always write the state as a word, so color is never the only signal. On a failed tile, the machine name sits in a black label to keep its color.

## Machine colors

A machine color appears on the machine's name and its bar, nowhere else.

| Order | Name | Value |
|---|---|---|
| 1 | blue | `#2B80FA` |
| 2 | green | `#3DCC57` |
| 3 | magenta | `#E36BEA` |
| 4 | teal | `#38C7CC` |
| 5 | purple | `#A86BF2` |
| 6 | sky | `#8FC7FF` |
| 7 | mint | `#9BE8C0` |
| 8 | lilac | `#CDB4FF` |

1. The first time a machine reports, give it the least-used color, taking the earliest in the list on a tie. Save it on the server, so it survives restarts and other machines coming and going.
2. From the ninth machine on, colors repeat under the same rule. The name is always shown, so a repeat is never ambiguous.
3. An override in the server config wins, by color name or hex, for example `{"render-01": "teal", "edit-02": "#8FC7FF"}`. Overridden machines count as using that color if it is in the list.
4. Reject a hex override that could read as a warning or as offline: HSL hue outside 120 to 320, saturation under 30%, or contrast under 4.5:1 on `#121212`. Log it and use the automatic color.

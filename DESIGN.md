# MicroPython AI Studio — Design System (`DESIGN.md`)

## Direction
- **Mode**: Operational workbench focused on scanability, restraint, spatial breathing room, and precision.
- **Shell**: Single-plane frosted top toolbar with centered segmented pill navigation and restrained squircle flowchart nodes (tinted icon badge + recessed monospace pin pills).

## Palette Tokens
- Ground: `#F5F5F7`
- Elevated Surface: `#FFFFFF` + hairline `rgba(0, 0, 0, 0.085)` + layered directional shadow
- Frosted Chrome: `rgba(255, 255, 255, 0.78)` + `backdrop-filter: saturate(180%) blur(20px)`
- Primary Ink: `#1D1D1F` | Secondary Ink: `#636366` (WCAG AA ≥ 4.5:1 contrast)
- Accent: `#0071E3` (hover `#0062C4`)
- Semantic States: Confirmed `#248A3D`, Draft `#B25000`, Danger `#D70015`

## Typography & Mechanics
- Sans: `-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", sans-serif`
- Mono: `"SF Mono", ui-monospace, Menlo, Monaco, monospace` (used strictly for code, pins, hashes, timestamps, and metrics)
- Tabular numerals (`font-variant-numeric: tabular-nums`) across all metrics, costs, tokens, and data tables
- `text-wrap: balance` on headings and table headers; custom selection, caret, scrollbars, `@starting-style` modal transitions, and `@media (forced-colors: active)` fallbacks.

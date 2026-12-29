# TradeTally UI conventions

The shared primitives live in `src/assets/main.css` (`@layer components`). Use
them instead of re-typing Tailwind strings; `src/designLint.test.js` enforces
the rules that can be checked mechanically.

| Need | Use |
|---|---|
| Page header | `page-header` around the title block and the actions; a sub-page puts `<PageBack to label>` above it |
| Page title / section / card title / sub-heading | `heading-page`, `heading-section`, `heading-card`, `heading-sub` |
| Line under the page title | `page-subtitle` on the `<p>` right after it |
| Surface | `card` + `card-body`; on the dashboard `card-dense` + `card-dense-body` for every card |
| Title strip / action strip | `card-header`, `card-footer`; in a dialog `modal-header`, `modal-body`, `card-footer` |
| Row inside a card | `px-card py-3` or `px-card py-4` |
| Table across a card | title in `card-header`, then `card-body-table` > `h-scroll-fade -mx-card` > `card-table`. The fade shows there is more to the side |
| Box inside a card | `panel` (outlined: controls or items), `well` (tinted: figures you only read), `slot` (dashed: add or drop here). Pad with `p-4`, or `p-3` when dense |
| Clickable card | `card-interactive`; clickable row: `link-cover` on its link inside a `relative` row |
| Dialog | `BaseModal`, or `modal-overlay` + `modal-panel` (+ `modal-title`, `modal-footer`) with `role="dialog"`. `lib/dialogBehavior.js` gives every overlay Escape, focus trap, scroll lock and focus restore; the panel needs a close control (`aria-label="Close…"` or a Close/Cancel/Dismiss button) |
| Floating menu / popover | `popover`, `dropdown-menu`; rows inside use `menu-item` (+ `menu-item-active`) |
| Buttons | `btn-primary`, `btn-secondary`, `btn-tint`, `btn-danger`, `btn-yellow` (caution), `btn-ghost`, `btn-icon`, `btn-icon-outline`; add `btn-sm` for compact |
| Toggle group | `segmented` wrapper with `segment` buttons; `segment-active` on the selected one |
| On/off switch | `switch` track + `switch-knob` span; add `switch-on` when checked |
| Checkbox / radio | `checkbox` / `radio` on the native input, wrapped in a label |
| Text-link button | `btn-link` (accent), `btn-link-danger` (delete, remove) or `btn-ghost btn-sm` (neutral); never a bare `<button>`. Row actions are `btn-link`, with the destructive one last |
| Inputs | `input`; add `input-sm` for compact editors |
| Status chip | `badge-neutral`, `badge-primary`, `badge-success`, `badge-danger`, `badge-warning` |
| Table header | `<thead class="table-head">`, `<th class="table-th">` |
| Tabs | `tab` + `tab-active` / `tab-inactive` |
| Loading ring | `spinner spinner-{xs,sm,md,lg}` (+ `spinner-light` on dark fills) |
| Notice | `callout-info`, `callout-success`, `callout-warning`, `callout-danger` (never a hand-tinted `bg-*-50` div) |
| Metric colour | `pnlClass`, `winRateClass`, `profitFactorClass` from `utils/metricTone.js`; percentages one decimal, R one decimal |
| Numbers | tables get tabular figures automatically; big numbers use `stat-value`, or `stat-value stat-value-sm` in rows of small tiles; percentages and R are one decimal (`formatPercent`, `formatR`) |
| Table cells | `px-4 py-3` standard, `px-3 py-2` compact; nothing else |
| Disabled | `.btn` handles it (opacity 50, not-allowed cursor); never add `disabled:opacity-*` |
| Stacking | popover z-40, dialog z-50, menu-in-dialog z-[60], toast z-[70], viewer z-[100] |

Colour rules

- `primary-*` is the only accent. Never use `blue-*`, `indigo-*`, `sky-*`, `violet-*`.
- Green and red mean P&L direction (and long/short). Status uses neutral, primary or warning.
- One green (`green-*`) and one warning ramp (`yellow-*`); never `emerald`, `amber`, `cyan`, `teal`, `sky` or `rose`. `purple` is reserved for the gamification rarity scale.
- White text sits on `primary-700` (4.9:1), never `primary-600`.
- Small coloured text on light surfaces uses the 700 shade (`text-green-700`, `text-primary-700`); `-600` is 3.3:1 on white.
- Quality grades: A/B theme tint, C neutral, D/F warning. Instrument and strategy chips use the theme tint.
- Every green/red text utility needs a `dark:` variant.

Type

One typeface, IBM Plex Sans, for words and figures. `text-mono-num` (built into
`stat-value` and every table) gives digits one width so columns line up.
`font-mono` is for things a person would copy exactly: codes, keys, IDs, file
samples. Never for money or percentages.

| Role | Size | Class |
|---|---|---|
| Headline figure | 28 (24 below 1536px, 20 on phones) | `stat-value` |
| Page title | 24 (20 on phones) | `heading-page` |
| Tile figure | 20 (18 below 1536px) | `stat-value stat-value-sm` |
| Section title | 18 | `heading-section` |
| Card title | 16 | `heading-card` |
| Body, sub-heading, subtitle | 14 | `text-sm`, `heading-sub`, `page-subtitle` |
| Label | 12 | `text-label` |

The dashboard's top ribbon (`HeroMetricsRibbon`) is the one exception: its figures
scale with the ribbon's width, up to 48 for net P&L.

The figure is the loudest thing on the page, not its title. Weights stop at 700:
400, 500, 600 and 700 are the ones that load.

Icons

- Heroicons `24/outline`, imported by name. No pasted SVG, no solid set, no second library.
- Three sizes: `h-4 w-4` beside text, `h-5 w-5` in buttons, navigation and alerts, `h-6 w-6` in empty states.
- One picture per idea: edit is `PencilIcon`, delete `TrashIcon`, close `XMarkIcon`, refresh `ArrowPathIcon`, warning `ExclamationTriangleIcon`. A trend arrow points the way the number went.
- Notifications get theirs from `utils/notificationIcon.js`.
- Exceptions: brand logos, small drawings that carry data (sparklines, level ring), and achievement badge art in `celebration.js`, which has no Heroicons match.

Narrow screens

- A phone table shows what the row is and its result. Hide the rest with `hidden sm:table-cell` (or `lg:`) and put it in a row that opens underneath. Nobody should scroll sideways to learn if they made money.
- What you need to choose comes before what it changes. A sidebar form that would stack below a long list opens from a page header button instead.

Spacing

Space shows what belongs together: the further apart two things are related, the
bigger the gap. Use the smallest step that still separates them.

| Between | Gap |
|---|---|
| Label and its value, title and subtitle | 4px (`mt-1`) |
| Controls in one group | 8px (`gap-2`) |
| Tiles in one group, fields in a form | 16px (`gap-4`) |
| Card title and its content, when there is no title strip | 16px (`mb-4`) |
| Cards | 24px (`gap-6`, `space-y-6`) |
| Page header and content | 32px (`page-header` does this; 24px on phones) |

Insets come from variables in `main.css`, never from the call site:

| | Phone | 640px | 1024px |
|---|---|---|---|
| Page gutter | 16 | 16 (24 from 768px) | 32 |
| `card` | 12 | 16 | 24 |
| `card-dense` | 12 | 16 | 16 |
| Dialog | 16 | 24 | 24 |

`card`, `card-dense` and `modal-panel` each set `--inset`. Headers, bodies, rows,
footers and outer table cells read it, so everything in a surface shares one left
edge. A hand-written `px-6` inside a card breaks that edge below 1024px. The
dashboard is `card-dense` throughout; never mix the two densities on one page.

A title gets a strip with a divider (`card-header`) when rows, tiles, a table or a
form run underneath it, and always on the dashboard. Elsewhere a title that only
introduces a chart or some text sits in the body, with no line.

A dialog is centred: `flex min-h-screen items-center justify-center p-4` around
the `modal-panel`, text aligned left.

Borders

- Surfaces and dividers: `border-gray-200 dark:border-gray-700`. No lighter shade, no opacity.
- Controls you can operate: `border-gray-300 dark:border-gray-600` (`input` is one step stronger).
- Dashed never divides. Dividers are solid.
- 1px everywhere. A 2px line is only for the active tab.
- Solid outline is a container, dashed is an empty place, accent outline is the selected item.

Signals: one meaning each

- If it highlights on hover, clicking anywhere in the highlight works. If it does nothing, it does not highlight. Table rows may tint on hover to help reading across.
- Whatever a mouse can click, the Tab key can reach: a real `<button>` or link inside the row, stretched with `link-cover`.
- Something that looks like a card is not a button. Small actions use `btn-secondary btn-sm`.
- One `btn-primary` per page header: the thing people came to do. Refresh is always `btn-secondary`, never a link.

Layout rules

- One radius for surfaces: `rounded-lg`. `rounded-2xl` is reserved for presentation views.
- Pages that refetch data use the `initialLoading` pattern so content is not blanked on refresh.
- Dialogs share one entrance animation (`modal-overlay` fade, `modal-panel` pop), disabled under `prefers-reduced-motion`.
- Canvas charts get theme colours, font, line tension, marker size and tick rules from `src/lib/chartSetup.js`; they restyle when the theme flips. Set colours per dataset only for P&L direction or the accent.
- Trade prices: forex keeps up to 6 decimals; everything else shows cents (4 places under $1). See `tradePriceFractionDigits`.

---
name: "Evolve Studio"
description: "Archival Specimen Classification Ledger for local knowledge governance, SHA-verified Wiki diffs, and three-tier session lineage."
colors:
  provenance-cyan: "#38BDF8"
  cerulean-accent: "#0284C7"
  cerulean-wash: "#E0F2FE"
  cerulean-ink: "#075985"
  rail-emerald: "#34D399"
  applied-emerald: "#059669"
  emerald-wash: "#ECFDF5"
  emerald-ink: "#065F46"
  staged-amber: "#D97706"
  amber-wash: "#FEF3C7"
  amber-ink: "#92400E"
  rail-warn-amber: "#FCD34D"
  conflict-crimson: "#DC2626"
  crimson-wash: "#FEE2E2"
  crimson-ink: "#991B1B"
  diff-old-wash: "#FEF2F2"
  rail-slate: "#111827"
  rail-active-slate: "#1E293B"
  rail-hairline: "#1F2937"
  obsidian-ground: "#0B111A"
  linen-canvas: "#F8FAFC"
  queue-mist: "#F1F5F9"
  folio-white: "#FFFFFF"
  selected-sky: "#F0F9FF"
  ledger-wash: "#E2E8F0"
  hairline-slate: "#CBD5E1"
  void-slate: "#64748B"
  ink-primary: "#0F172A"
  ink-secondary: "#334155"
  ink-muted: "#475569"
  obsidian-muted: "#94A3B8"
typography:
  headline:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "24px"
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: "-0.025em"
  title:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "16px"
    fontWeight: 700
    lineHeight: 1.35
  body:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.55
  label:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.3
  mono:
    fontFamily: 'ui-monospace, "Cascadia Mono", Consolas, Menlo, monospace'
    fontSize: "12px"
    fontWeight: 500
    lineHeight: 1.65
    fontFeature: '"tnum"'
rounded:
  none: "0px"
  scrollbar: "4px"
  pill: "50%"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "20px"
  2xl: "24px"
components:
  button-primary:
    backgroundColor: "{colors.rail-slate}"
    textColor: "{colors.linen-canvas}"
    typography: "{typography.label}"
    rounded: "{rounded.none}"
    padding: "7px 14px"
  button-secondary:
    backgroundColor: "{colors.folio-white}"
    textColor: "{colors.ink-primary}"
    typography: "{typography.label}"
    rounded: "{rounded.none}"
    padding: "7px 14px"
  button-secondary-hover:
    backgroundColor: "{colors.ledger-wash}"
  button-danger:
    backgroundColor: "{colors.crimson-wash}"
    textColor: "{colors.crimson-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.none}"
    padding: "7px 14px"
  input-search:
    backgroundColor: "{colors.linen-canvas}"
    textColor: "{colors.ink-primary}"
    typography: "{typography.mono}"
    rounded: "{rounded.none}"
    padding: "6px 10px"
  nav-rail:
    backgroundColor: "{colors.rail-slate}"
    textColor: "{colors.hairline-slate}"
    width: "236px"
  nav-item-active:
    backgroundColor: "{colors.rail-active-slate}"
    textColor: "{colors.folio-white}"
    rounded: "{rounded.none}"
    padding: "9px 14px"
  queue-item:
    backgroundColor: "{colors.queue-mist}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.none}"
    padding: "13px 16px"
  queue-item-selected:
    backgroundColor: "{colors.folio-white}"
  accession-node:
    backgroundColor: "{colors.folio-white}"
    textColor: "{colors.ink-secondary}"
    typography: "{typography.mono}"
    rounded: "{rounded.none}"
    padding: "2px 8px"
  accession-node-active:
    backgroundColor: "{colors.cerulean-wash}"
    textColor: "{colors.cerulean-ink}"
  archival-stamp:
    backgroundColor: "{colors.ledger-wash}"
    textColor: "{colors.ink-secondary}"
    typography: "{typography.mono}"
    rounded: "{rounded.none}"
    padding: "2px 8px"
---

# Design System: Evolve Studio

## Overview

**Creative North Star: "The Archival Specimen Classification Ledger"**

Evolve Studio frames unverified episodic memories, staged Wiki change diffs, telemetry diagnostics, and three-tier session histories as cataloged specimens moving through a disciplined archival classification ledger. Anchored by a deep slate navigation rail (`#111827`) housing the brand emblem, the working ledger sits on crisp linen (`#F8FAFC`) and paper white (`#FFFFFF`) grounds—adapting to obsidian (`#0B111A`) and slate (`#0F172A`) in dark mode—separated solely by `1px` hairlines.

Density is compact, technical, and scannable within three seconds: pending governance approvals and active conflicts surface first in the middle queue, while the right inspection folio opens directly onto a continuous clickable provenance strip (`Host Turn -> Run -> Staged Change -> Wiki Target`), baseline SHA-256 verification, Before/After proof diff, and bottom approval controls. Confirmed visual rejections include equal-height SaaS card grids, glowing dark hacker cockpits, decorative glass blur, drop-shadowed floating panels, and monospace used as stylistic costume outside code, hashes, and counts.

**Key Characteristics:**
- Sharp `0px` architectural corners across panes, buttons, tags, and tables paired with continuous `1px` structural hairlines (`#CBD5E1` light / `#1E293B` dark).
- Continuous clickable Provenance Accession Strip linking upstream host conversation turns, workflow runs, staged changes, and Wiki targets.
- Purpose-bound semantic color coding: amber (`#D97706`) for staged/episodic attention, crimson (`#DC2626`) for conflicts and baseline errors, emerald (`#059669` / `#34D399`) for verified SSOT and CodeGraph health, and cyan (`#0284C7` / `#38BDF8`) for active selection and provenance jumps.
- Double-bordered `3px` archival `VOID / SUPERSEDED` stamps and desaturated row typography that retain retired lineage without visual clutter.
- Tabular monospace alignment (`tabular-nums`) for SHA-256 digests, query telemetry, offsets, and double-padded workspace counters.

## Colors

A disciplined neutral archival substrate paired with strict semantic governance accents across light and dark host modes.

### Primary
- **Provenance Cyan** (`#38BDF8`): Brand upper-loop arc (`assets/logo.svg`), active left-rail `2px` edge spine, rail counter badge ink, and dark-mode accent, focus ring, and primary CTA background.
- **Cerulean Accent** (`#0284C7`): Light-mode interactive focus ring (`2px`), `1px` inset selection border on active queue items, active filter/accession border, and text-input caret color.
- **Cerulean Wash** (`#E0F2FE`): Soft cyan tint for active filter buttons, active provenance accession nodes, informational tags, and text selection highlights.
- **Cerulean Ink** (`#075985`): High-contrast cyan text inside soft tint tags, active filters, and monospace backlink chips.

### Secondary
- **Rail Emerald** (`#34D399`): Brand lower-loop arc (`assets/logo.svg`), CodeGraph live health dot and node count on the dark rail, and dark-mode verified border accent.
- **Applied Emerald** (`#059669`): Light-mode applied/verified badge border and confirmation indicator.
- **Emerald Wash** (`#ECFDF5`): Soft emerald background for applied tags, confirmation banners, and the light-mode right-hand proposed proof diff pane.
- **Emerald Ink** (`#065F46`): Deep emerald ink for verified SHA match readouts, zero-conflict diagnostics, and added proof diff lines.

### Tertiary
- **Staged Amber** (`#D97706`): Border and status accent for staged `wiki_changes` diffs, pending Closeout candidates, and unverified episodic records.
- **Amber Wash** (`#FEF3C7`): Soft amber fill for pending governance tags and extracted transcript signal badges.
- **Amber Ink** (`#92400E`): High-contrast amber text inside warning badges.
- **Rail Warn Amber** (`#FCD34D`): Pending governance count text inside the dark navigation rail and dark-mode amber text.
- **Conflict Crimson** (`#DC2626`): Border and alert accent for unresolved conflicts, CAS revision or baseline-SHA mismatch notices, and danger buttons.
- **Crimson Wash** (`#FEE2E2`): Soft crimson background for conflict badges, error alert strips, and destructive action buttons.
- **Crimson Ink** (`#991B1B`): High-contrast crimson ink for error notices, P1 lint severity badges, and removed HEAD proof diff lines.
- **Diff Old Wash** (`#FEF2F2`): Dedicated faint crimson ground isolating the left-hand HEAD pane inside Before/After proof diffs.

### Neutral
- **Rail Slate** (`#111827`): Deep slate left navigation rail ground, `assets/logo.svg` rounded square housing, light-mode primary CTA fill, and dark-mode middle triage column ground.
- **Rail Active Slate** (`#1E293B`): Active workspace row surface on the dark rail, dark-mode `1px` structural hairlines, and dark hover/`VOID` stamp ground.
- **Rail Hairline** (`#1F2937`): Internal `1px` horizontal dividers separating the rail header, scope bar, and footer.
- **Obsidian Ground** (`#0B111A`): Dark-mode root canvas, rail counter badge well background, and dark-mode primary button inverse ink.
- **Linen Canvas** (`#F8FAFC`): Crisp linen light-mode canvas, provenance strip ground, code-slice well, and inverse light ink on the dark rail and light-mode primary buttons.
- **Queue Mist** (`#F1F5F9`): Cool middle triage queue background and segmented simulator trough separating index rows from the inspection folio.
- **Folio White** (`#FFFFFF`): Pure paper ground for the right specimen inspection folio, column headers, secondary buttons, and selected queue items.
- **Selected Sky** (`#F0F9FF`): Pale sky highlight for blocked workflow step cells and jumped transcript rows.
- **Ledger Wash** (`#E2E8F0`): Hover background for queue rows and secondary buttons, subtle internal `1px` folio/table dividers, and light-mode `VOID` stamp fill.
- **Hairline Slate** (`#CBD5E1`): Primary `1px` structural border separating workbench columns, tables, and buttons in light mode, plus secondary rail ink.
- **Void Slate** (`#64748B`): Archival `3px double` border for retired `VOID / SUPERSEDED` stamps and empty-state rail dots.
- **Ink Primary** (`#0F172A`): Primary specimen title and body ink in light mode, and the inspection folio surface in dark mode.
- **Ink Secondary** (`#334155`): Secondary body prose, table cell copy, unselected controls, and light-mode `VOID` stamp ink.
- **Ink Muted** (`#475569`): Metadata labels, relative timestamps, monospace subtitles, and dark-mode `VOID` stamp border.
- **Obsidian Muted** (`#94A3B8`): Dark-mode muted metadata ink and empty-state rail counter text.

### Named Rules
**The Semantic Restraint Rule.** Chromatic accents appear strictly as governance status carriers—cyan for selection and provenance, emerald for verified SSOT and CodeGraph health, amber for staged or unverified attention, and crimson for conflicts and baseline errors—never as decorative fills behind entire columns.

**The Archival Retirement Rule.** Superseded or retired records swap to desaturated muted inks (`#475569`) and a `3px double` bordered `VOID / SUPERSEDED` stamp rather than saturated deletion badges, keeping historical lineage scannable without competing with active alerts.

**The Theme-Preserving Rail Rule.** The left navigation rail stays anchored in deep slate (`#111827`) across both light and dark themes, while the triage queue and inspection folio invert between crisp linen/white (`#F8FAFC`/`#FFFFFF`) and obsidian/slate (`#0B111A`/`#0F172A`) with dark-mode low-luminance semantic washes.

## Typography

**Display Font:** None (specimen titles cap at 24px Headline in platform sans to satisfy the strict single-file `default-src 'none'` Content Security Policy without external font requests).
**Headline & Body Font:** `system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`
**Label/Mono Font:** `ui-monospace, "Cascadia Mono", Consolas, Menlo, monospace`

**Character:** Utilitarian CJK-capable sans paired with a crisp tabular monospace face that cleanly separates human rule prose from machine-verifiable SHAs, paths, timestamps, and counters.

### Hierarchy
- **Headline** (`700`, `24px`, `1.25`, `-0.025em`): Primary inspection folio headings; empty-state primary titles step slightly to `22px`.
- **Title** (`700`, `16px`, `1.35`): Triage queue header and major inspection section headings (`15px` for the rail brand title; `14px` weight `600` for subheadings and queue item titles).
- **Body** (`400`, `14px`, `1.55` base / `1.65` prose): Rule explanations and candidate bodies constrained to a `68ch` max-width measure; secondary controls and ledger tables step to `13px`.
- **Label** (`600`, `12px`, `1.3`): Status tags, metadata matrix keys, utility labels, and active filters (`500` weight on unselected segmented/navigation controls).
- **Mono** (`500` / `600`, `12px`, `1.65`, `tabular-nums`): Provenance accession nodes, SHA-256 digests, file paths, diff lines, code slices, archival stamps, and double-padded rail counts.

### Named Rules
**The Data-Only Monospace Rule.** Monospace typography is reserved strictly for machine identifiers, file paths, SHA digests, diff lines, code slices, archival stamps, and numeric counts; prose descriptions and action labels stay in the UI sans face.

**The Tabular Alignment Rule.** Queue counters, telemetry hit rates, baseline offsets, and version tables enforce `tabular-nums` so columns align vertically without horizontal jitter during live updates.

## Layout

Evolve Studio implements a sticky `44px` top utility bar over a master-detail tri-column shell (`236px` left rail, `356px` hairline-ruled middle triage queue, and fluid `minmax(0, 1fr)` right inspection folio) tuned for `1440x900` desktop consoles. Full-width analytical views (Telemetry/Lineage and Plugins/Security) hide the middle column and expand into a two-column layout (`236px` rail plus `minmax(0, 1fr)` inspection folio).

Inside the inspection folio, content follows a vertical spacing rhythm of `20px` gaps inside `20px 24px` body padding, bracketed top and bottom by a `10px 24px` Provenance Accession Strip and a `14px 24px` governance action bar. Metadata matrices divide into 3 equal cells (`repeat(3, minmax(0, 1fr))`), Before/After diffs and conflict adjudications split 50/50 (`repeat(2, minmax(0, 1fr))`), and workflow step chains span 4 equal cells (`repeat(4, minmax(0, 1fr))`).

At `<= 960px` (or simulated `360px` Antigravity Aux Pane mode), the `236px` rail yields to a compact dark top navigation bar housing a `3`-column workspace tab grid (`repeat(3, minmax(0, 1fr))`, `4px` gap) over two rows plus a scope selector. The shell collapses to `1fr` single-column drill-down (`list` vs `detail` toggled by a mobile back bar), multi-column metadata matrices, diff panes, and step rails stack to `1fr`, and outer horizontal padding tightens from `24px` to `16px` with zero horizontal scrolling.

### Named Rules
**The Hairline Partition Rule.** Adjacent workbench regions never float inside padded card margins; columns, headers, filters, metadata matrices, and proof panes touch edge-to-edge across continuous `1px` borders.

## Elevation & Depth

Evolve Studio is flat by default with zero drop shadows on panels, rows, buttons, or drawers; depth is conveyed through tonal surface stepping across the four ledger planes (`#111827` navigation rail, `#F1F5F9` triage queue ground, `#F8FAFC` linen canvas, `#FFFFFF` active inspection folio) and continuous `1px` structural hairlines (`#CBD5E1` in light mode, `#1E293B` in dark mode). Selected triage items rise by shifting from `#F1F5F9` to `#FFFFFF` with a flush `1px` inset cerulean outline (`inset 0 0 0 1px #0284C7`, shifting to `#38BDF8` in dark mode).

### Shadow Vocabulary
- **Selected Inset Ring** (`box-shadow: inset 0 0 0 1px #0284C7`): Highlights the currently inspected triage queue row without outward blur or lift.
- **Narrow Simulator Frame** (`box-shadow: 0 12px 32px rgba(15, 23, 42, 0.14)`): Used solely to frame the `360px` Aux Pane preview box when simulating mobile/sidebar width inside a wider desktop browser.

### Named Rules
**The Flat Ledger Rule.** Production workspaces use zero drop shadows on panels, rows, buttons, or drawers; hierarchy derives exclusively from surface luminance steps and `1px` structural borders.

## Shapes

All structural containers, navigation items, segmented controls, text inputs, filter buttons, queue rows, tags, archival stamps, buttons, inline drawers, SVG graph nodes, and loading skeleton blocks enforce strictly sharp `0px` corners. Two functional micro-primitives break from `0px`: `50%` circles reserved exclusively for `7px` status indicator dots in the rail footer, and `4px` rounding reserved exclusively for `7px` custom scrollbar thumbs. The brand emblem (`assets/logo.svg`) keeps its fixed `rx="24"` rounded square housing (`104x104` inside a `128x128` viewBox) as a canonical identity mark.

Recurring structural motifs include a `2px` vertical cyan (`#38BDF8`) edge spine anchored flush to the left side of the active rail workspace row, `3px double` borders (`#64748B` light / `#475569` dark) framing `VOID / SUPERSEDED` archival stamps, and hairline-ruled split panes with zero corner radius.

### Named Rules
**The Zero-Radius Ledger Rule.** Every interactive control, container, badge, and SVG node keeps sharp `0px` corners so the interface reads as a ruled archival ledger rather than soft rounded cards.

## Components

### Buttons
Crisp rectilinear controls (`0px` radius) engineered for clear primary vs. reversible governance actions.
- **Shape:** Sharp rectangular edges (`0px` radius), `1px` solid border, `13px` semibold sans (`600`).
- **Primary:** Deep slate background (`#111827`) with crisp linen text (`#F8FAFC`) in light mode (inverting to `#38BDF8` background and `#0B111A` text in dark mode), `7px 14px` padding, matching border color.
- **Hover / Focus:** Primary hover applies `brightness(1.12)`; secondary hover shifts background to `#E2E8F0` (`#1E293B` in dark mode); danger hover applies `brightness(0.95)`; keyboard focus renders a `2px` solid `#0284C7` (`#38BDF8` dark) outline with `2px` offset; disabled buttons drop to `0.52` opacity.
- **Secondary / Danger / Segmented:** Secondary uses `#FFFFFF` ground, `1px` `#CBD5E1` border, `#0F172A` text (`7px 14px` padding; `5px 10px` or `3px 8px` in compact headers/tables); Danger uses `#FEE2E2` ground, `1px` `#DC2626` border, `#991B1B` ink; Segmented controls pack `0px`-radius `4px 10px` buttons inside a `#F1F5F9` bordered trough with active segments matching primary inverse styling.

### Chips
Compact semantic status badges, provenance link chips, and archival retirement stamps.
- **Style:** Sharp `0px` corners, `2px 7px` padding, `12px` semibold sans (`line-height: 1.3`), `1px` solid semantic border pairing `#FEF3C7`/`#D97706`/`#92400E` (staged/warn), `#FEE2E2`/`#DC2626`/`#991B1B` (conflict/error), `#ECFDF5`/`#059669`/`#065F46` (applied/ok), or `#E0F2FE`/`#0284C7`/`#075985` (info). Link chips use `12px` monospace at `2px 8px` padding on `#F8FAFC` with `#CBD5E1` border and `#075985` ink, shifting to `#E0F2FE` and `#0284C7` on hover.
- **State:** Retired/superseded badges become archival stamps (`2px 8px` padding, `#E2E8F0` ground, `3px double #64748B` border, `#334155` bold `700` monospace with `0.04em` letter-spacing). Filter chips use `3px 9px` padding on `#FFFFFF` and shift to `#E0F2FE` fill, `#0284C7` border, and `#075985` semibold ink when pressed.

### Cards / Containers
Edge-to-edge hairline-ruled panes replacing floating boxed cards across queue rows, metadata strips, proof diffs, drawers, and data tables.
- **Corner Style:** Strictly sharp `0px` corners throughout.
- **Background:** Triage queue rows rest on `#F1F5F9` (`#111827` dark), shifting to `#E2E8F0` on hover and `#FFFFFF` (`#0F172A` dark) when selected; metadata strips, proof diff panes, inline drawers, notice strips, and code wells sit on `#F8FAFC` or `#FFFFFF` (`#FEF2F2` and `#ECFDF5` for light-mode Before/After proof diff halves).
- **Shadow Strategy:** Flat at rest; selected queue rows use `inset 0 0 0 1px #0284C7` (`#38BDF8` dark) per the Elevation & Depth rules.
- **Border:** Continuous `1px` `#CBD5E1` outer/column hairlines (`#1E293B` dark) with `#E2E8F0` internal cell and table-row rules; error notice strips border in `#DC2626` on `#FEE2E2` and confirmation strips border in `#059669` on `#ECFDF5`.
- **Internal Padding:** `13px 16px` on queue rows, `12px 14px` on metadata and step-rail cells, `14px 16px` on proof diff panes and code blocks, `16px` on inline drawers, `10px 12px` on ledger table cells, and `12px 16px` on notice strips.

### Inputs / Fields
Monospace query and drafting controls built for exact ID, path, and proposal editing.
- **Style:** Full-width `0px`-radius fields (`6px 10px` padding) with `13px` monospace text, `#F8FAFC` ground, `#0F172A` ink, and `1px` `#CBD5E1` hairline border (`#0B111A` / `#1E293B` in dark mode). Rail scope selectors use `#1E293B` ground, `#334155` border, `#F8FAFC` `12px` monospace ink, and `3px 8px` padding.
- **Focus:** Caret color tracks `#0284C7` (`#38BDF8` dark) and keyboard focus draws a `2px` solid `#0284C7` (`#38BDF8` dark) ring with `2px` offset.

### Navigation
Dual-mode structural navigation anchoring 6 workspaces across desktop and `360px` narrow panes.
- **Desktop Left Rail:** Sticky `236px` `#111827` column partitioned by `1px` `#1F2937` dividers into a `16px`-padded brand header (`30px` `assets/logo.svg` mark + `Evolve Studio` title), `10px 14px` scope bar, `6`-item workspace list (`9px 14px` padding, `16px` `1.6`-stroke inline SVG icon, `13px` sans label, `0px`-radius double-padded monospace count badge on `#0B111A` with `#38BDF8` or `#FCD34D` pending ink), and `12px 14px` health footer with `7px` circular dots. Hover washes at `rgba(255,255,255,0.06)`; active workspace takes `#1E293B` ground, `#334155` top/bottom `1px` borders, `#FFFFFF` semibold text, and a `2px` left `#38BDF8` edge spine.
- **Mobile / `360px` Aux Collapse:** Below `960px` (or simulated narrow width), the left rail swaps to a `#111827` top bar (`10px 12px` padding) pairing a `24px` emblem and compact scope selector with a `3`-column workspace tab grid (`5px 6px` padding, `4px` gap, `#1E293B` active ground with `#38BDF8` border) plus a mobile back bar for list/detail drill-down.

### Provenance Accession Strip
Continuous horizontal lineage bar bridging Host Turn, Workflow Run, Staged Change, and Wiki Target above every inspection folio.
- **Style & Behavior:** Full-width `10px 24px` (`10px 16px` narrow) strip on `#F8FAFC` with a `1px` bottom `#CBD5E1` border, rendering `/` slash-separated clickable `0px`-radius monospace accession nodes (`2px 8px` padding, `#FFFFFF` ground, `1px` `#CBD5E1` border). Active nodes fill `#E0F2FE` with `#0284C7` border and `#075985` semibold ink; jumping to a linked specimen fires a single `720ms` `cubic-bezier(0.2, 0.8, 0.2, 1)` arrival highlight pulse on the target section.

## Do's and Don'ts

### Do:
- **Do** separate adjacent workbench columns, headers, metadata cells, and proof diff panes with continuous `1px` structural hairlines (`#CBD5E1` light / `#1E293B` dark) on flat grounds instead of floating shadowed cards.
- **Do** keep `0px` sharp corners across all workspace panels, queue rows, buttons, tags, inputs, and SVG graph nodes, reserving `50%` circles solely for `7px` status dots and `4px` rounding solely for scrollbar thumbs.
- **Do** route cross-layer provenance jumps through the continuous Provenance Accession Strip and confirm navigation targets with a single `720ms` arrival highlight.
- **Do** apply `tabular-nums` monospace typography to all SHA-256 digests, file paths, database anchors, telemetry hit rates, line counts, and rail counters while keeping prose and button labels in the UI sans face.
- **Do** mark retired or superseded records with a `3px double` bordered `VOID / SUPERSEDED` stamp and muted row ink (`#475569`) while preserving their clickable lineage links.
- **Do** collapse the tri-column shell into single-column list/detail drill-down with a `3`-column top workspace bar at `<= 960px` so `360px` Aux Panes operate without horizontal scrolling.

### Don't:
- **Don't** build equal-height SaaS card grids or nest boxed cards inside the triage queue or inspection folio.
- **Don't** add ambient drop shadows, glowing neon halos, or translucent glass fills to panels, buttons, or badges in production workspaces.
- **Don't** replace the deep slate (`#111827`) navigation rail with a light background in light mode or remove its `2px` cyan (`#38BDF8`) active edge spine.
- **Don't** introduce external webfont CDNs or icon-font packages that violate the strict `default-src 'none'` single-file HTML Content Security Policy; inline all `16px` monochrome SVG icons at `1.6` stroke width.
- **Don't** style prose headings or action buttons in monospace as decorative costume; restrict monospace strictly to machine identifiers, code, diffs, hashes, and telemetry data.
- **Don't** allow primary Wiki write approvals (`kb apply`) without displaying the side-by-side Before/After proof diff and baseline SHA-256 verification status directly above the bottom action bar.

---
version: 1
slug: "impeccable-mocks-evolve-studio-html"
primary_target: ".impeccable/mocks/evolve-studio.html"
related_targets: []
---

# Evolve Studio Workbench

- **Mode**: Operate (embedded Read inspection for Wiki entries, Run artifacts, and transcripts)
- **Target**: `.impeccable/mocks/evolve-studio.html` (static workbench prototype; mirrors `ui_static_mockup.html` artifact and guides Phase 2 `dist/app-panel.html`)
- **Audience & Job**: Local engineers and workflow maintainers triaging pending Closeout candidates, inspecting governed `propose -> apply` Wiki diffs, resolving telemetry conflicts, and navigating three-tier sessions across 360px IDE sidebars and 1440px+ consoles.
- **Required States**: Active triage with Before/After SHA diff, conflict side-by-side adjudication, empty repository state, baseline SHA mismatch / CAS conflict error, loading skeleton, and 360px narrow-rail collapse.

## Direction contract

THESIS: Treat unverified episodic captures, staged `wiki_changes` diffs, and canonical Wiki rules as specimens moving through an archival classification ledger linked by a continuous clickable provenance strip—refusing equal-height SaaS card grids and glowing dark hacker cockpits.

OWN-WORLD: Deep slate `#111827` navigation rail housing `assets/logo.svg`, crisp linen `#F8FAFC` work ground (`#0B111A` in dark mode) with `#F1F5F9` triage column separated strictly by `1px` hairlines (`#CBD5E1` / `#1E293B`), `#38BDF8` active selection & reference cyan, `#34D399` verified/applied emerald, `#D97706` staged/episodic amber, `#DC2626` conflict crimson, `tabular-nums` alignment, and explicit `SUPERSEDED`/`VOID` archival stamps.

STORY: Within three seconds of opening, the engineer sees pending governance actions first, verifies exact provenance (`Host Turn -> Run -> Staged Change -> Wiki Target`) and baseline SHA integrity, and approves or defers without terminal friction.

FIRST VIEWPORT: `1440x900` master-detail tri-column layout: `236px` left rail (Logo, scoped counters, 5 primary workspaces, CodeGraph health), `360px` hairline-ruled triage queue, and right specimen inspection folio opening directly onto the Provenance Accession Strip, Before/After proof diff, and bottom governance action bar; collapses cleanly to single-column drill-down at `360px`.

FORM: Archival Specimen Classification Ledger (Candidate 3 of 7 grounded directions, `seed:fd090b643c3f24c8`).

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

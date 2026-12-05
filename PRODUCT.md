# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Preact + TypeScript + esbuild bundled into a single self-contained HTML document (`dist/app-panel.html`, `< 10 MiB`, compliant with strict CSP `default-src 'none'`). Dual-transport adapter: SEP-1865 MCP Apps (`@modelcontextprotocol/ext-apps` over `postMessage` for Antigravity, Codex, and Claude) and standalone loopback HTTP REST (`127.0.0.1` via `evolve kb ui`).

## Users

Software engineers and AI-assisted workflow maintainers operating `self-evolving-workflow` locally inside Antigravity (`global` full-screen sidebar and `aux_pane` 360px side panel), Codex Desktop/CLI (`.mcp.json`), Claude Code/Desktop, or a local loopback browser console. They open the workbench to triage pending knowledge closeout candidates, inspect and approve governed Wiki proposals with baseline diff verification, resolve knowledge conflicts, trace lineage/telemetry, and inspect or recover across Workflow Sessions, Managed Agent Sessions, and Host Native Conversations.

## Product Purpose

Provide a crisp, trustworthy visual operations workbench (**Evolve Studio**) over Evolve's local knowledge bases, governance staging queues, code graph, and three-tier session stores—eliminating terminal-only friction (manual JSON proposals, 64-char SHA copying, fragmented CLI session queries) while preserving every CLI contract and governance invariant.

## Positioning

Unlike generic AI chat history viewers or unmanaged Markdown note apps, Evolve Studio separates unverified working memory from governed formal Wiki knowledge (`constraint` / `reference`) via mandatory `propose → baseline-SHA diff preview → human apply` staging, unifies three distinct session layers (`workflow.db`, `orchestrator.db`, and Codex/Claude/Agy native transcripts) with source-to-conversation traceability, and runs identically across host IDE surfaces without polluting the agent model's tool context (`visibility: ["app"]`).

## Operating Context

- **Primary surface mode**: Operate (with embedded Read inspection for Markdown Wiki entries, artifacts, and conversation logs).
- **Primary workflow priority**: Knowledge governance & closeout triage first (pending Closeout candidates, staged `wiki_changes` diff approvals, unresolved conflicts), paired with live awareness of active/blocked Workflow Sessions and unified three-tier session navigation.
- **Viewports**: Must scale cleanly from 360px Antigravity `aux_pane` sidebars to 1440px+ `global` / standalone browser viewports, adapting to host light and dark themes.
- **Deliverable scope (current phase)**: First produce an optimized, non-slop static workbench design/prototype (`ui_static_mockup.html` / surface design system) demonstrating authentic visual hierarchy, structural master-detail navigation, real workflow states, and viewport responsiveness before backend/plugin implementation.

## Capabilities and Constraints

- **Knowledge governance invariant**: Formal Wiki files under `wiki/entries/*.md` are never edited directly; all mutations stage into `.evolve/closeout.db` (`proposeWikiChange`) with Before/After diff and baseline SHA-256 checks before explicit user `applyWikiChange`.
- **CLI contract preservation**: Must not break `evolve` top-level CLI family boundaries (`test/evolve-workflow.test.mjs`) or `codex-replay` pure-CLI sandbox isolation (`test/codex-replay-contract.mjs`).
- **Context hygiene**: Model-visible MCP tools are limited to lightweight entrypoints (`evolve_open_workspace`, `evolve_open_knowledge_item`, `evolve_open_session`); all CRUD, governance, and session-control tools stay hidden under `visibility: ["app"]`.
- **Single-file CSP constraint**: Self-contained HTML bundle without external CDNs, inline-capable styling/scripts, and graceful degradation when `message` / `updateModelContext` / `toggle-aux-pane` capabilities vary across host surfaces (`global` vs `aux_pane` vs browser).
- **Required real states**: Empty states (new repo, zero pending candidates, zero conflicts), loading skeletons, baseline-SHA mismatch / CAS `REVISION_CONFLICT` errors, and narrow-pane responsive collapse.

## Brand Commitments

- **Name**: Self-Evolving Workflow · **Evolve Studio**
- **Logo asset**: `assets/logo.svg` (deep slate `#111827` rounded square housing `#38BDF8` cyan and `#34D399` emerald bidirectional loop arrows around a `#F9FAFB` central node).
- **Aesthetic restraint**: Preserve brand colors (`#38BDF8` / `#34D399` / `#111827`) meaningfully without decorative neon glow, card-slop grids, or terminal-costume clichés.

## Evidence on Hand

- Existing codebase schemas and fixtures in `src/kb.ts`, `src/wiki-change.ts`, `src/knowledge-telemetry.ts`, `src/runtime/session-queries.ts`, `src/orchestrator/session-store.ts`, `src/history/transcript-adapters.ts`, `src/http.ts`, and `src/install/plugins.ts`.
- Representative repository entries (`entries/release-guide`, `entries/legacy-8c576fc4`, episodic memory `8783c4b6`, `331b52c9`, session `odyssey-improve-workflow-20261202` / `run-001`..`run-002`).
- Existing architecture plan (`architecture_and_plan.md`) and initial baseline mockup (`ui_static_mockup.html`, flagged for structural/visual optimization).

## Product Principles

1. **Governance over convenience**: Destructive or formal Wiki mutations always pass through inspectable Diff + SHA verification before apply.
2. **Hierarchy over uniform grids**: Distinguish primary triage/detail workspaces from compact queues and status rails instead of stacking equal-sized cards.
3. **Traceability across layers**: Every rule, memory, candidate, run artifact, and host transcript links bidirectionally to its real provenance anchor.
4. **Zero context bloat**: Keep host model tool surfaces minimal while giving humans rich interactive control inside the app surface.
5. **Graceful surface adaptation**: Deliver full command-center utility at desktop widths while staying operable without horizontal scrolling at 360px.

import type { ComponentChildren } from 'preact';
import type { PanelTabId } from '../../src/panel/types.js';

export function NavIcon({ id }: { id: PanelTabId | 'logo' }) {
  switch (id) {
    case 'logo':
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <path d="M12 2L4 7v10l8 5 8-5V7l-8-5z" />
          <path d="M4 7l8 5 8-5M12 12v10" />
        </svg>
      );
    case 'triage':
      return (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <path d="M9 11l3 3L22 4" />
          <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
        </svg>
      );
    case 'kb':
      return (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
          <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
        </svg>
      );
    case 'telemetry':
      return (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <path d="M3 3v18h18" />
          <path d="M7 15l4-4 4 3 5-7" />
        </svg>
      );
    case 'sessions':
      return (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="1" />
          <path d="M7 9l4 3-4 3M13 15h4" />
        </svg>
      );
    case 'codegraph':
      return (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <circle cx="6" cy="6" r="3" />
          <circle cx="18" cy="18" r="3" />
          <circle cx="18" cy="6" r="3" />
          <path d="M8.5 7.5L15.5 16.5M8.5 6H15" />
        </svg>
      );
    case 'plugins':
      return (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
        </svg>
      );
  }
}

export interface AccessionNode {
  label: string;
  title?: string;
  active?: boolean;
  onClick?: () => void;
}

export function AccessionStrip({
  label = '来源链 Accession:',
  nodes,
}: {
  label?: string;
  nodes: AccessionNode[];
}) {
  if (!nodes.length) return null;
  return (
    <div class="accession-strip" aria-label={label}>
      <span class="accession-label">{label}</span>
      {nodes.map((node, idx) => (
        <>
          {idx > 0 && <span style="color:var(--ink-muted);">&rarr;</span>}
          <button
            type="button"
            class={`acc-btn${node.active ? ' active' : ''}`}
            title={node.title ?? node.label}
            onClick={node.onClick}
            disabled={!node.onClick}
          >
            {node.label}
          </button>
        </>
      ))}
    </div>
  );
}

export function MetaStrip({ cells }: { cells: Array<{ key: string; value: ComponentChildren }> }) {
  return (
    <div class="meta-strip">
      {cells.map(cell => (
        <div class="meta-cell" key={cell.key}>
          <span class="meta-k">{cell.key}</span>
          <span class="meta-v">{cell.value}</span>
        </div>
      ))}
    </div>
  );
}

export function SplitDiffProof({
  leftTitle,
  leftSubtitle,
  leftBody,
  rightTitle,
  rightSubtitle,
  rightBody,
  neutral,
}: {
  leftTitle: string;
  leftSubtitle?: string;
  leftBody: string;
  rightTitle: string;
  rightSubtitle?: string;
  rightBody: string;
  neutral?: boolean;
}) {
  return (
    <div class="split-proof">
      <div class={`proof-pane${neutral ? ' neutral-left' : ''}`}>
        <div class="q-item-top">
          <strong>{leftTitle}</strong>
          {leftSubtitle && <span class="mono folio-sub">{leftSubtitle}</span>}
        </div>
        <pre class="diff-lines">{leftBody || '(无基线内容 — 新建条目)'}</pre>
      </div>
      <div class={`proof-pane${neutral ? ' neutral-right' : ''}`}>
        <div class="q-item-top">
          <strong>{rightTitle}</strong>
          {rightSubtitle && <span class="mono folio-sub">{rightSubtitle}</span>}
        </div>
        <pre class="diff-lines">{rightBody || '(空)'}</pre>
      </div>
    </div>
  );
}

export function NoticeStrip({
  tone = 'info',
  message,
  actionLabel,
  onAction,
}: {
  tone?: 'info' | 'ok' | 'warn' | 'error';
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  const cls = tone === 'info' ? 'notice-strip' : `notice-strip ${tone}`;
  return (
    <div class={cls} role={tone === 'error' ? 'alert' : 'status'}>
      <span>{message}</span>
      {actionLabel && onAction && (
        <button type="button" class="btn btn-sm" onClick={onAction}>
          {actionLabel}
        </button>
      )}
    </div>
  );
}

export function EmptyState({
  title,
  description,
  actionLabel,
  onAction,
}: {
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div class="empty-state">
      <div class="archival-stamp">EMPTY LEDGER</div>
      <h2 style="margin:0;font-size:18px;">{title}</h2>
      <p class="prose-block">{description}</p>
      {actionLabel && onAction && (
        <button type="button" class="btn btn-primary" onClick={onAction}>
          {actionLabel}
        </button>
      )}
    </div>
  );
}

export function MobileBackBar({
  label,
  onBack,
  rightContent,
}: {
  label?: string;
  onBack: () => void;
  rightContent?: ComponentChildren;
}) {
  return (
    <div class="mobile-back-bar">
      <button type="button" class="btn btn-sm" onClick={onBack}>
        &larr; 返回列表
      </button>
      {label && <span class="mono folio-sub">{label}</span>}
      {rightContent}
    </div>
  );
}

export function shortHash(sha?: string | null): string {
  if (!sha) return 'none';
  return sha.length > 14 ? sha.slice(0, 14) : sha;
}

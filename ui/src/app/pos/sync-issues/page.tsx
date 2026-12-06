"use client";
// src/app/pos/sync-issues/page.tsx — dead-letter queue for rejected sync rows
//
// A rejected row stops retrying so a permanent validation error cannot spin the
// outbox forever. An operator can retry (mark dirty again) or dismiss (accept
// that this write will not reach the cloud).

import { useState } from "react";
import {
  useSyncRejections, useRetrySyncRejectionMutation, useDismissSyncRejectionMutation,
} from "@/lib/queries";

function age(ms: number): string {
  const secs = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

export default function SyncIssuesPage() {
  const [includeDismissed, setIncludeDismissed] = useState(false);
  const { data: rows = [], isLoading } = useSyncRejections(includeDismissed);
  const retry = useRetrySyncRejectionMutation();
  const dismiss = useDismissSyncRejectionMutation();

  return (
    <div className="h-full overflow-y-auto scrollable p-6 space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="mono text-sm font-bold" style={{ color: "var(--accent)" }}>SYNC ISSUES</h1>
          <p className="mono text-[10px] mt-1" style={{ color: "var(--text-muted)" }}>
            Rows the cloud rejected. Retry after fixing the cause, or dismiss to stop tracking.
          </p>
        </div>
        <label className="flex items-center gap-2 mono text-[10px] cursor-pointer"
               style={{ color: "var(--text-muted)" }}>
          <input
            type="checkbox"
            checked={includeDismissed}
            onChange={(e) => setIncludeDismissed(e.target.checked)}
            style={{ accentColor: "var(--accent)" }} />
          SHOW DISMISSED
        </label>
      </div>

      {isLoading && (
        <div className="mono text-[11px] animate-pulse" style={{ color: "var(--text-muted)" }}>LOADING...</div>
      )}

      {!isLoading && rows.length === 0 && (
        <div className="rounded-xl border p-10 text-center"
             style={{ borderColor: "var(--border)", background: "var(--surface-1)" }}>
          <div className="text-3xl mb-2">✓</div>
          <div className="mono text-[11px]" style={{ color: "var(--accent)" }}>NO SYNC ISSUES</div>
          <div className="mono text-[10px] mt-1" style={{ color: "var(--text-muted)" }}>
            Every local write has been accepted by the cloud.
          </div>
        </div>
      )}

      {rows.map(row => {
        const dismissed = row.dismissedAt !== null;
        return (
          <div key={row.id}
               className="rounded-xl border p-4"
               style={{
                 borderColor: dismissed ? "var(--border)" : "#ef444455",
                 background: "var(--surface-1)",
                 opacity: dismissed ? 0.6 : 1,
               }}>
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="mono text-[10px] font-bold px-2 py-0.5 rounded"
                        style={{ background: "var(--surface-2)", color: "var(--text-muted)" }}>
                    {row.entity.toUpperCase()}
                  </span>
                  <span className="mono text-[11px]" style={{ color: "#f0f0f0" }}>
                    {row.entityId}
                  </span>
                  {dismissed && (
                    <span className="mono text-[9px]" style={{ color: "var(--text-muted)" }}>DISMISSED</span>
                  )}
                </div>
                <p className="mono text-[11px] mt-2" style={{ color: "#ef4444" }}>{row.reason}</p>
                <p className="mono text-[9px] mt-1" style={{ color: "var(--text-muted)" }}>
                  {age(row.createdAt)}
                </p>
              </div>
              {!dismissed && (
                <div className="flex gap-2 flex-shrink-0">
                  <button
                    onClick={() => retry.mutate(row.id)}
                    disabled={retry.isPending}
                    className="mono text-[10px] px-3 py-1.5 disabled:opacity-50"
                    style={{ color: "var(--accent)", border: "1px solid var(--accent-border)" }}>
                    RETRY
                  </button>
                  <button
                    onClick={() => dismiss.mutate(row.id)}
                    disabled={dismiss.isPending}
                    className="mono text-[10px] px-3 py-1.5 disabled:opacity-50"
                    style={{ color: "var(--text-muted)", border: "1px solid var(--border-bright)" }}>
                    DISMISS
                  </button>
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

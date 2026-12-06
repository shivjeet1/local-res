"use client";
// src/components/SyncIndicator.tsx
//
// Compact terminal sync state + manual "sync now". Polls the Rust status
// command every 10s; stale/offline states are visible instead of silent.

import { useSyncMutation, useSyncStatus } from "@/lib/queries";

function relative(ms: number | null): string {
  if (!ms) return "never";
  const secs = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  return `${Math.floor(secs / 3600)}h ago`;
}

export default function SyncIndicator({ compact = false }: { compact?: boolean }) {
  const { data: status } = useSyncStatus();
  const sync = useSyncMutation();

  const error = status?.lastError ?? null;
  const syncing = status?.syncing || sync.isPending;
  const state = syncing
    ? "SYNCING"
    : error
      ? "SYNC ERROR"
      : status?.lastSuccessAt
        ? "SYNCED"
        : "OFFLINE";

  const color = syncing
    ? "text-amber-500"
    : error
      ? "text-red-500"
      : status?.lastSuccessAt
        ? "text-emerald-500"
        : "text-muted";

  const dot = syncing
    ? "bg-amber-500 animate-pulse"
    : error
      ? "bg-red-500"
      : status?.lastSuccessAt
        ? "bg-emerald-500"
        : "bg-muted";

  const detail = error
    ? error
    : status?.lastSuccessAt
      ? `Last sync ${relative(status.lastSuccessAt)} · ${status.lastPushed} pushed / ${status.lastPulled} pulled${status.lastRejected ? ` · ${status.lastRejected} rejected` : ""}`
      : "No successful sync yet";

  return (
    <button
      type="button"
      onClick={() => sync.mutate()}
      disabled={syncing}
      title={`${detail}\nClick to sync now`}
      className={`flex items-center gap-2 rounded-xl transition-colors hover:bg-surface-2 focus:outline-none focus:ring-2 focus:ring-accent disabled:opacity-60 ${
        compact ? "px-2 py-2" : "px-3 py-2"
      }`}
      aria-label="Sync status and sync now"
    >
      <span className={`h-2.5 w-2.5 rounded-full ${dot}`} />
      {!compact && (
        <span className={`font-mono text-[9px] font-bold tracking-widest ${color}`}>
          {state}
        </span>
      )}
    </button>
  );
}

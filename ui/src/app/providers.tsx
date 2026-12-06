"use client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { useDevMockSync } from "@/lib/queries";
import { refreshSession } from "@/lib/ipc";
import { connectRealtime, disconnectRealtime } from "@/lib/realtime";
import { usePosStore } from "@/lib/store";

// Subscribes to cross-tab dev-mock changes (see ipc.ts) and invalidates
// open-orders/menu queries immediately. Must live inside QueryClientProvider
// since it needs useQueryClient(). No-op / inert when running under Tauri.
function DevMockSyncBridge({ children }: { children: ReactNode }) {
  useDevMockSync();
  return <>{children}</>;
}

/**
 * Reconnect the realtime socket after a reload/rehydration. Previously the
 * socket was only connected inside the login mutation, so refreshing the page
 * silently disabled kitchen notifications until the user logged out and in.
 */
function SessionBridge({ children }: { children: ReactNode }) {
  const jwt      = usePosStore((s) => s.jwt);
  const deviceId = usePosStore((s) => s.deviceId);
  const authed   = Boolean(jwt);

  useEffect(() => {
    if (jwt) connectRealtime(jwt, deviceId);
    else disconnectRealtime();
  }, [jwt, deviceId]);

  // The cloud access token lives 7 days. Refresh on a timer so a terminal
  // that is opened regularly never drops into the "session expired" state.
  // Offline failures are intentionally ignored: local POS keeps working.
  useEffect(() => {
    if (!authed) return;
    let cancelled = false;

    const refresh = async () => {
      try {
        const token = await refreshSession();
        if (!cancelled && token) usePosStore.getState().setJwt(token);
      } catch {
        // Offline or transient failure — try again on the next interval.
      }
    };

    const first  = setTimeout(refresh, 30_000);
    const timer  = setInterval(refresh, 6 * 60 * 60 * 1000);
    return () => {
      cancelled = true;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [authed]);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    // The Tauri webview serves a static export; the service worker is a
    // browser/PWA enhancement only. Failure is non-fatal.
    if ("__TAURI_INTERNALS__" in window) return;
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }, []);

  return <>{children}</>;
}

export function Providers({ children }: { children: ReactNode }) {
  const [qc] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry:                1,
            refetchOnWindowFocus: false,
            staleTime:            30_000,
          },
        },
      })
  );
  return (
    <QueryClientProvider client={qc}>
      <SessionBridge>
        <DevMockSyncBridge>{children}</DevMockSyncBridge>
      </SessionBridge>
    </QueryClientProvider>
  );
}

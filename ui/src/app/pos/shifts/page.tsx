"use client";
// src/app/pos/shifts/page.tsx — ADMIN cash-drawer shifts and Z-reports
//
// A shift is opened with a counted float and closed with a counted drawer. The
// Z-report is a server query over immutable payment timestamps, so it matches
// the cloud ledger even if this terminal was offline when cash was taken.

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  useCurrentShift, useOpenShiftMutation, useCloseShiftMutation,
} from "@/lib/queries";
import { usePosStore } from "@/lib/store";
import {
  centsToDisplay, listShifts, fetchShiftReport,
  type Shift, type ShiftReport,
} from "@/lib/ipc";

function money(cents: number | null | undefined) {
  return centsToDisplay(cents ?? 0);
}

function methodLabel(m: string) {
  return m === "UNKNOWN" ? "OTHER" : m;
}

export default function ShiftsPage() {
  const jwt = usePosStore((s) => s.jwt ?? "");
  const { data: current, isLoading } = useCurrentShift();
  const openShift  = useOpenShiftMutation();
  const closeShift = useCloseShiftMutation();

  const [floatAmount, setFloatAmount] = useState("");
  const [counted, setCounted] = useState("");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [zReport, setZReport] = useState<ShiftReport | null>(null);

  const history = useQuery<Shift[]>({
    queryKey: ["shift", "history"],
    queryFn: () => listShifts(jwt),
    enabled: !!jwt,
    refetchInterval: 60_000,
  });

  async function handleOpen(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const n = Number.parseFloat(floatAmount || "0");
    if (!Number.isFinite(n) || n < 0) { setError("Invalid opening float"); return; }
    try {
      await openShift.mutateAsync(Math.round(n * 100));
      setFloatAmount("");
    } catch (err: any) {
      setError(err?.message ?? "Failed to open shift");
    }
  }

  async function handleClose(e: React.FormEvent) {
    e.preventDefault();
    if (!current) return;
    setError(null);
    const n = counted.trim() === "" ? null : Number.parseFloat(counted);
    if (n !== null && (!Number.isFinite(n) || n < 0)) { setError("Invalid counted amount"); return; }
    try {
      const report = await closeShift.mutateAsync({
        id: current.id,
        countedCents: n === null ? null : Math.round(n * 100),
        notes: notes.trim() || undefined,
      });
      setZReport(report);
      setCounted(""); setNotes("");
    } catch (err: any) {
      setError(err?.message ?? "Failed to close shift");
    }
  }

  async function loadReport(shiftId: string) {
    setError(null);
    try {
      setZReport(await fetchShiftReport(jwt, shiftId));
    } catch (err: any) {
      setError(err?.message ?? "Failed to load report");
    }
  }

  return (
    <div className="h-full overflow-y-auto scrollable p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="mono text-sm font-bold" style={{ color: "var(--accent)" }}>SHIFTS & Z-REPORTS</h1>
          <p className="mono text-[10px] mt-1" style={{ color: "var(--text-muted)" }}>
            Cash drawer sessions, payment mix, and variance.
          </p>
        </div>
      </div>

      {error && <div className="mono text-[11px] text-red-500">{error}</div>}

      {isLoading ? (
        <div className="mono text-[11px] animate-pulse" style={{ color: "var(--text-muted)" }}>LOADING...</div>
      ) : current ? (
        <CurrentShift
          shift={current}
          counted={counted}
          notes={notes}
          onCounted={setCounted}
          onNotes={setNotes}
          onClose={handleClose}
          closing={closeShift.isPending}
        />
      ) : (
        <form onSubmit={handleOpen} className="rounded-xl border p-5 space-y-3"
              style={{ borderColor: "var(--border)", background: "var(--surface-1)" }}>
          <div className="mono text-[11px] font-bold" style={{ color: "var(--text-muted)" }}>NO OPEN SHIFT</div>
          <p className="mono text-[10px]" style={{ color: "var(--text-muted)" }}>
            Count the opening float into the drawer, then start a shift. Payments are attributed to it by timestamp.
          </p>
          <div className="flex gap-2 items-end">
            <div className="flex-1">
              <label className="block mono text-[9px] tracking-widest mb-1" style={{ color: "var(--text-muted)" }}>
                OPENING FLOAT (₹)
              </label>
              <input
                inputMode="decimal" value={floatAmount}
                onChange={(e) => setFloatAmount(e.target.value)}
                placeholder="0.00"
                className="w-full bg-surface-1 border text-foreground mono text-sm px-3 py-2 outline-none rounded"
                style={{ borderColor: "var(--border-bright)" }} />
            </div>
            <button type="submit" disabled={openShift.isPending}
                    className="px-5 py-2 mono text-sm font-bold text-background disabled:opacity-50"
                    style={{ background: "var(--accent)" }}>
              {openShift.isPending ? "OPENING..." : "OPEN SHIFT"}
            </button>
          </div>
        </form>
      )}

      {zReport && <ReportCard report={zReport} onClose={() => setZReport(null)} />}

      <div>
        <div className="mono text-[10px] tracking-widest mb-2" style={{ color: "var(--text-muted)" }}>
          SHIFT HISTORY
        </div>
        <div className="rounded-xl border overflow-hidden" style={{ borderColor: "var(--border)" }}>
          <div className="grid grid-cols-12 px-4 py-2 mono text-[9px] tracking-widest"
               style={{ color: "var(--text-muted)", background: "var(--surface-2)" }}>
            <span className="col-span-3">OPENED</span>
            <span className="col-span-3">CLOSED</span>
            <span className="col-span-2 text-right">FLOAT</span>
            <span className="col-span-2 text-right">COUNTED</span>
            <span className="col-span-2 text-right">REPORT</span>
          </div>
          {(history.data ?? []).map(shift => (
            <div key={shift.id} className="grid grid-cols-12 px-4 py-2.5 border-t mono text-[10px]"
                 style={{ borderColor: "var(--border)", background: "var(--surface-1)" }}>
              <span className="col-span-3" style={{ color: "var(--foreground)" }}>
                {new Date(shift.openedAt).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}
              </span>
              <span className="col-span-3" style={{ color: "var(--text-muted)" }}>
                {shift.closedAt ? new Date(shift.closedAt).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "OPEN"}
              </span>
              <span className="col-span-2 text-right" style={{ color: "var(--text-muted)" }}>{money(shift.openingFloatCents)}</span>
              <span className="col-span-2 text-right" style={{ color: "var(--text-muted)" }}>{shift.countedCents === null ? "—" : money(shift.countedCents)}</span>
              <span className="col-span-2 text-right">
                <button onClick={() => loadReport(shift.id)}
                        className="mono text-[10px] px-2 py-1"
                        style={{ color: "var(--accent)", border: "1px solid var(--accent-border)" }}>
                  {shift.closedAt ? "Z" : "X"}
                </button>
              </span>
            </div>
          ))}
          {!history.isLoading && (history.data ?? []).length === 0 && (
            <div className="px-4 py-8 text-center mono text-[10px]" style={{ color: "var(--text-muted)" }}>
              NO SHIFTS YET
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function CurrentShift({
  shift, counted, notes, onCounted, onNotes, onClose, closing,
}: {
  shift: Shift & { summary: import("@/lib/ipc").ShiftSummary };
  counted: string;
  notes: string;
  onCounted: (v: string) => void;
  onNotes: (v: string) => void;
  onClose: (e: React.FormEvent) => void;
  closing: boolean;
}) {
  const s = shift.summary;
  const expectedCash =
    shift.openingFloatCents +
    (s.byMethod.CASH?.totalCents ?? 0) -
    (s.byMethod.CASH?.refundedCents ?? 0);

  return (
    <div className="grid lg:grid-cols-2 gap-6">
      <div className="rounded-xl border p-5 space-y-4"
           style={{ borderColor: "var(--border)", background: "var(--surface-1)" }}>
        <div className="flex items-center justify-between">
          <span className="mono text-[11px] font-bold" style={{ color: "var(--accent)" }}>SHIFT OPEN</span>
          <span className="mono text-[9px]" style={{ color: "var(--text-muted)" }}>
            {new Date(shift.openedAt).toLocaleString("en-IN")}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-3 mono text-[11px]">
          <Stat label="ORDERS" value={String(s.orderCount)} />
          <Stat label="GROSS" value={money(s.grossCents)} />
          <Stat label="TAX" value={money(s.taxCents)} />
          <Stat label="DISCOUNTS" value={money(s.discountCents)} />
          <Stat label="REFUNDS" value={money(s.refundedCents)} />
          <Stat label="NET" value={money(s.netCents)} highlight />
        </div>
        <div className="border-t pt-3" style={{ borderColor: "var(--border)" }}>
          <div className="mono text-[9px] tracking-widest mb-2" style={{ color: "var(--text-muted)" }}>BY METHOD</div>
          {Object.entries(s.byMethod).length === 0 && (
            <div className="mono text-[10px]" style={{ color: "var(--text-muted)" }}>NO PAYMENTS YET</div>
          )}
          {Object.entries(s.byMethod).map(([method, agg]) => (
            <div key={method} className="flex justify-between mono text-[11px] py-0.5">
              <span style={{ color: "var(--text-muted)" }}>{methodLabel(method)} × {agg.count}</span>
              <span style={{ color: "var(--foreground)" }}>{money(agg.totalCents - agg.refundedCents)}</span>
            </div>
          ))}
        </div>
        <div className="flex justify-between mono text-[12px] border-t pt-3" style={{ borderColor: "var(--border)" }}>
          <span style={{ color: "var(--text-muted)" }}>EXPECTED CASH</span>
          <span style={{ color: "var(--accent)" }}>{money(expectedCash)}</span>
        </div>
      </div>

      <form onSubmit={onClose} className="rounded-xl border p-5 space-y-3"
            style={{ borderColor: "var(--border)", background: "var(--surface-1)" }}>
        <div className="mono text-[11px] font-bold" style={{ color: "var(--text-muted)" }}>CLOSE & Z-REPORT</div>
        <p className="mono text-[10px]" style={{ color: "var(--text-muted)" }}>
          Count the drawer. Variance is counted minus expected cash; leave blank to close without counting.
        </p>
        <div>
          <label className="block mono text-[9px] tracking-widest mb-1" style={{ color: "var(--text-muted)" }}>COUNTED CASH (₹)</label>
          <input
            inputMode="decimal" value={counted}
            onChange={(e) => onCounted(e.target.value)}
            placeholder="0.00"
            className="w-full bg-surface-1 border text-foreground mono text-sm px-3 py-2 outline-none rounded"
            style={{ borderColor: "var(--border-bright)" }} />
        </div>
        <div>
          <label className="block mono text-[9px] tracking-widest mb-1" style={{ color: "var(--text-muted)" }}>NOTES</label>
          <textarea
            rows={2} value={notes}
            onChange={(e) => onNotes(e.target.value)}
            className="w-full bg-surface-1 border text-foreground mono text-sm px-3 py-2 outline-none resize-none rounded"
            style={{ borderColor: "var(--border-bright)" }} />
        </div>
        <button type="submit" disabled={closing}
                className="w-full py-3 mono text-sm font-bold text-background disabled:opacity-50"
                style={{ background: "var(--accent)" }}>
          {closing ? "CLOSING..." : "CLOSE SHIFT & GENERATE Z"}
        </button>
      </form>
    </div>
  );
}

function Stat({ label, value, highlight }: { label: string; value: string; highlight?: boolean }) {
  return (
    <div>
      <div className="mono text-[9px] tracking-widest" style={{ color: "var(--text-muted)" }}>{label}</div>
      <div className="mono text-[13px] font-bold" style={{ color: highlight ? "var(--accent)" : "var(--foreground)" }}>{value}</div>
    </div>
  );
}

function ReportCard({ report, onClose }: { report: ShiftReport; onClose: () => void }) {
  const { shift, summary, expectedCashCents, varianceCents } = report;
  return (
    <div className="rounded-xl border p-5 space-y-3"
         style={{ borderColor: "var(--accent-border)", background: "var(--surface-1)" }}>
      <div className="flex items-center justify-between">
        <span className="mono text-[11px] font-bold" style={{ color: "var(--accent)" }}>
          {shift.closedAt ? "Z-REPORT" : "X-REPORT"} · {new Date(shift.openedAt).toLocaleDateString("en-IN")}
        </span>
        <button onClick={onClose} className="mono text-[10px]" style={{ color: "var(--text-muted)" }}>CLOSE</button>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mono text-[11px]">
        <Stat label="ORDERS" value={String(summary.orderCount)} />
        <Stat label="GROSS" value={money(summary.grossCents)} />
        <Stat label="NET" value={money(summary.netCents)} highlight />
        <Stat label="TAX" value={money(summary.taxCents)} />
        <Stat label="DISCOUNTS" value={money(summary.discountCents)} />
        <Stat label="REFUNDS" value={money(summary.refundedCents)} />
        <Stat label="EXPECTED CASH" value={money(expectedCashCents)} />
        <Stat
          label="VARIANCE"
          value={varianceCents === null ? "—" : money(varianceCents)}
          highlight={varianceCents !== null && varianceCents !== 0}
        />
      </div>
      {Object.entries(summary.byMethod).map(([method, agg]) => (
        <div key={method} className="flex justify-between mono text-[11px]">
          <span style={{ color: "var(--text-muted)" }}>{methodLabel(method)} × {agg.count}</span>
          <span style={{ color: "var(--foreground)" }}>{money(agg.totalCents)} (ref {money(agg.refundedCents)})</span>
        </div>
      ))}
    </div>
  );
}

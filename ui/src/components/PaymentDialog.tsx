"use client";
// src/components/PaymentDialog.tsx
//
// Take payment for a delivered bill. The server owns the money: the device sends
// the method and tendered amount, the cloud assigns the canonical invoice number
// and stamps paidAt. The dialog never invents totals locally — it only renders
// what the order already carries.

import { useEffect, useMemo, useState } from "react";
import { usePayOrderMutation } from "@/lib/queries";
import {
  centsToDisplay, printReceipt, type Order, type PaymentMethod,
} from "@/lib/ipc";

const METHODS: { id: PaymentMethod; label: string; hint: string }[] = [
  { id: "CASH", label: "CASH", hint: "Tendered / change" },
  { id: "CARD", label: "CARD", hint: "Terminal charge" },
  { id: "UPI",  label: "UPI",  hint: "QR / VPA" },
];

export default function PaymentDialog({
  order, onClose,
}: { order: Order; onClose: () => void }) {
  const pay = usePayOrderMutation();
  const [method, setMethod] = useState<PaymentMethod>("CASH");
  const [tendered, setTendered] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [paid, setPaid] = useState<Order | null>(null);
  const [printing, setPrinting] = useState(false);
  const [printNote, setPrintNote] = useState<string | null>(null);

  const tenderedCents = useMemo(() => {
    const n = Number.parseFloat(tendered);
    return Number.isFinite(n) ? Math.round(n * 100) : 0;
  }, [tendered]);

  const changeCents = method === "CASH" ? tenderedCents - order.totalCents : 0;
  const cashShort = method === "CASH" && tendered !== "" && changeCents < 0;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function submit() {
    setError(null);
    if (method === "CASH" && tendered === "") {
      setError("Enter the cash received");
      return;
    }
    if (cashShort) {
      setError("Tendered cash is less than the total");
      return;
    }
    try {
      const result = await pay.mutateAsync({
        orderId: order.id,
        paymentMethod: method,
        tenderedCents: method === "CASH" ? tenderedCents : null,
      });
      setPaid(result);
    } catch (err: any) {
      setError(err?.message ?? "Payment failed");
    }
  }

  async function reprint(target: Order) {
    setPrinting(true);
    setPrintNote(null);
    try {
      await printReceipt(target);
      setPrintNote("Receipt sent to printer");
    } catch (err: any) {
      setPrintNote(err?.message ?? "Printer not available");
    } finally {
      setPrinting(false);
    }
  }

  if (paid) {
    return (
      <Shell onClose={onClose} title="PAYMENT COMPLETE">
        <div className="flex flex-col items-center py-6 text-center">
          <div className="w-16 h-16 rounded-full bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center mb-4">
            <svg className="w-8 h-8 text-emerald-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
            </svg>
          </div>
          <div className="font-mono text-[11px] tracking-widest text-muted mb-1">INVOICE</div>
          <div className="font-mono text-xl font-bold text-foreground mb-4">
            {paid.invoiceNumber ?? "PENDING SYNC"}
          </div>
          <div className="w-full rounded-xl border border-border bg-surface-2 p-4 space-y-2 font-mono text-[12px]">
            <Row label="METHOD" value={paid.paymentMethod ?? method} />
            <Row label="TOTAL" value={centsToDisplay(paid.totalCents)} bold />
            {paid.paymentMethod === "CASH" && (
              <>
                <Row label="TENDERED" value={centsToDisplay(paid.tenderedCents ?? 0)} />
                <Row label="CHANGE" value={centsToDisplay(paid.changeCents ?? 0)} />
              </>
            )}
          </div>
          {paid.invoiceNumber === null && (
            <p className="font-mono text-[10px] text-amber-600 mt-3">
              Provisional bill saved offline. The cloud assigns the final invoice number on sync.
            </p>
          )}
          {printNote && (
            <p className="font-mono text-[10px] text-muted mt-3">{printNote}</p>
          )}
        </div>
        <div className="flex gap-3 mt-2">
          <button
            onClick={() => reprint(paid)}
            disabled={printing}
            className="flex-1 py-3 rounded-xl font-mono text-[11px] font-bold tracking-widest text-accent border border-accent-border hover:bg-accent-dim disabled:opacity-50">
            {printing ? "PRINTING…" : "PRINT RECEIPT"}
          </button>
          <button
            onClick={onClose}
            className="flex-1 py-3 rounded-xl font-mono text-[11px] font-bold tracking-widest text-background bg-accent hover:opacity-90">
            DONE
          </button>
        </div>
      </Shell>
    );
  }

  return (
    <Shell onClose={onClose} title="TAKE PAYMENT">
      <div className="rounded-xl border border-border bg-surface-2 p-4 mb-4">
        <div className="flex items-end justify-between">
          <span className="font-mono text-[10px] tracking-widest text-muted">AMOUNT DUE</span>
          <span className="font-mono text-2xl font-bold text-accent">{centsToDisplay(order.totalCents)}</span>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-2 mb-4">
        {METHODS.map(m => (
          <button
            key={m.id}
            type="button"
            onClick={() => { setMethod(m.id); setError(null); }}
            aria-pressed={method === m.id}
            className={`py-3 rounded-xl border font-mono text-[11px] font-bold tracking-widest transition-all ${
              method === m.id
                ? "bg-accent text-background border-accent"
                : "bg-surface-2 text-muted border-border hover:text-foreground"
            }`}>
            {m.label}
            <span className="block text-[8px] font-normal tracking-normal opacity-70 mt-0.5">{m.hint}</span>
          </button>
        ))}
      </div>

      {method === "CASH" && (
        <div className="mb-4">
          <label className="block font-mono text-[10px] tracking-widest text-muted mb-1.5" htmlFor="tendered">
            CASH RECEIVED
          </label>
          <input
            id="tendered"
            inputMode="decimal"
            autoFocus
            value={tendered}
            onChange={(e) => { setTendered(e.target.value); setError(null); }}
            onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
            placeholder="0.00"
            className="w-full bg-surface-2 border border-border rounded-xl px-4 py-3 font-mono text-lg text-foreground focus:outline-none focus:ring-2 focus:ring-accent"
          />
          <div className="flex flex-wrap gap-2 mt-2">
            {[order.totalCents, 50000, 100000, 200000].map((amount, i) => (
              <button
                key={`${amount}-${i}`}
                type="button"
                onClick={() => setTendered((amount / 100).toFixed(2))}
                className="px-3 py-1.5 rounded-lg bg-surface-2 border border-border font-mono text-[10px] text-muted hover:text-foreground">
                {centsToDisplay(amount)}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setTendered("")}
              className="px-3 py-1.5 rounded-lg bg-surface-2 border border-border font-mono text-[10px] text-muted hover:text-foreground">
              CLR
            </button>
          </div>
          <div className="flex justify-between font-mono text-[12px] mt-3">
            <span className="text-muted tracking-widest">CHANGE</span>
            <span className={changeCents < 0 ? "text-red-500" : "text-emerald-500"}>
              {centsToDisplay(Math.max(0, changeCents))}
            </span>
          </div>
        </div>
      )}

      {error && <p className="font-mono text-[11px] text-red-500 mb-3">{error}</p>}

      <button
        onClick={submit}
        disabled={pay.isPending || cashShort}
        className="w-full py-4 rounded-xl font-mono text-[12px] font-bold tracking-widest text-background bg-accent hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-all">
        {pay.isPending ? "PROCESSING…" : `CONFIRM ${method} PAYMENT`}
      </button>
    </Shell>
  );
}

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div className="flex justify-between">
      <span className="text-muted">{label}</span>
      <span className={bold ? "text-accent font-bold" : "text-foreground"}>{value}</span>
    </div>
  );
}

export function Shell({
  title, onClose, children,
}: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm p-0 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl border border-border bg-surface-1 shadow-2xl p-6 max-h-[92vh] overflow-y-auto scrollable">
        <div className="flex items-center justify-between mb-5">
          <h2 className="font-mono text-[12px] font-bold tracking-widest text-foreground">{title}</h2>
          <button
            onClick={onClose}
            aria-label="Close"
            className="w-8 h-8 rounded-full flex items-center justify-center text-muted hover:text-foreground hover:bg-surface-2">
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

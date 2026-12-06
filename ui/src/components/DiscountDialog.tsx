"use client";
// src/components/DiscountDialog.tsx
//
// Apply a bill discount. Discounts reduce the subtotal before tax; the backend
// recomputes tax proportionally, so this dialog only sends the operator's intent.

import { useMemo, useState } from "react";
import { useDiscountOrderMutation } from "@/lib/queries";
import { centsToDisplay, type Order } from "@/lib/ipc";
import { Shell } from "./PaymentDialog";

export default function DiscountDialog({
  order, onClose,
}: { order: Order; onClose: () => void }) {
  const discount = useDiscountOrderMutation();
  const [mode, setMode] = useState<"amount" | "percent">("amount");
  const [value, setValue] = useState(
    order.discountCents ? (order.discountCents / 100).toFixed(2) : "",
  );
  const [reason, setReason] = useState(order.discountReason ?? "");
  const [error, setError] = useState<string | null>(null);

  const discountCents = useMemo(() => {
    const n = Number.parseFloat(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return mode === "percent"
      ? Math.round(order.subtotalCents * Math.min(n, 100) / 100)
      : Math.round(n * 100);
  }, [value, mode, order.subtotalCents]);

  const capped = Math.min(discountCents, order.subtotalCents);
  const previewTotal = Math.max(
    0,
    order.subtotalCents - capped + Math.round(
      order.taxCents * (order.subtotalCents > 0
        ? (order.subtotalCents - capped) / order.subtotalCents
        : 0),
    ),
  );

  async function submit() {
    setError(null);
    if (discountCents > order.subtotalCents) {
      setError("Discount cannot exceed the subtotal");
      return;
    }
    try {
      await discount.mutateAsync({
        orderId: order.id,
        discountCents,
        reason: reason.trim() || null,
      });
      onClose();
    } catch (err: any) {
      setError(err?.message ?? "Failed to apply discount");
    }
  }

  return (
    <Shell onClose={onClose} title="BILL DISCOUNT">
      <div className="grid grid-cols-2 gap-2 mb-4">
        {(["amount", "percent"] as const).map(m => (
          <button
            key={m}
            type="button"
            onClick={() => { setMode(m); setValue(""); }}
            aria-pressed={mode === m}
            className={`py-2.5 rounded-xl border font-mono text-[10px] font-bold tracking-widest transition-all ${
              mode === m ? "bg-accent text-background border-accent"
                : "bg-surface-2 text-muted border-border hover:text-foreground"}`}>
            {m === "amount" ? "FIXED ₹" : "PERCENT %"}
          </button>
        ))}
      </div>

      <label className="block font-mono text-[10px] tracking-widest text-muted mb-1.5" htmlFor="discount-value">
        {mode === "amount" ? "DISCOUNT (₹)" : "DISCOUNT (%)"}
      </label>
      <input
        id="discount-value"
        autoFocus
        inputMode="decimal"
        value={value}
        onChange={(e) => { setValue(e.target.value); setError(null); }}
        onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
        placeholder="0"
        className="w-full bg-surface-2 border border-border rounded-xl px-4 py-3 font-mono text-lg text-foreground focus:outline-none focus:ring-2 focus:ring-accent mb-3"
      />

      <label className="block font-mono text-[10px] tracking-widest text-muted mb-1.5" htmlFor="discount-reason">
        REASON (OPTIONAL)
      </label>
      <input
        id="discount-reason"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        placeholder="Staff meal, manager approval…"
        className="w-full bg-surface-2 border border-border rounded-xl px-4 py-2.5 font-mono text-[12px] text-foreground focus:outline-none focus:ring-2 focus:ring-accent mb-4"
      />

      <div className="rounded-xl border border-border bg-surface-2 p-4 space-y-2 font-mono text-[12px] mb-4">
        <div className="flex justify-between"><span className="text-muted">SUBTOTAL</span><span>{centsToDisplay(order.subtotalCents)}</span></div>
        <div className="flex justify-between"><span className="text-muted">DISCOUNT</span><span className="text-amber-600">-{centsToDisplay(capped)}</span></div>
        <div className="flex justify-between"><span className="text-muted">TAX (ADJUSTED)</span><span>{centsToDisplay(Math.max(0, previewTotal - (order.subtotalCents - capped)))}</span></div>
        <div className="flex justify-between border-t border-border pt-2">
          <span className="text-muted font-bold">NEW TOTAL</span>
          <span className="text-accent font-bold">{centsToDisplay(previewTotal)}</span>
        </div>
        <p className="text-[9px] text-muted pt-1">Final tax and total are recomputed by the server.</p>
      </div>

      {error && <p className="font-mono text-[11px] text-red-500 mb-3">{error}</p>}

      <div className="flex gap-3">
        <button
          onClick={onClose}
          className="flex-1 py-3 rounded-xl font-mono text-[11px] font-bold tracking-widest text-muted border border-border hover:text-foreground">
          CANCEL
        </button>
        <button
          onClick={submit}
          disabled={discount.isPending}
          className="flex-1 py-3 rounded-xl font-mono text-[11px] font-bold tracking-widest text-background bg-accent hover:opacity-90 disabled:opacity-50">
          {discount.isPending ? "APPLYING…" : "APPLY"}
        </button>
      </div>
    </Shell>
  );
}

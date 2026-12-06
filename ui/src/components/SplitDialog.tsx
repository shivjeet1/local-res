"use client";
// src/components/SplitDialog.tsx
//
// Split selected lines onto a new OPEN bill. The cloud recalculates both bills;
// this dialog validates locally (at least one line moved, one line left) so the
// operator gets immediate feedback.

import { useMemo, useState } from "react";
import { useSplitOrderMutation } from "@/lib/queries";
import { centsToDisplay, type Order, type RestaurantTable } from "@/lib/ipc";
import { Shell } from "./PaymentDialog";

export default function SplitDialog({
  order, tables, onClose, onSplit,
}: {
  order: Order;
  tables: RestaurantTable[];
  onClose: () => void;
  onSplit?: (newOrder: Order) => void;
}) {
  const split = useSplitOrderMutation();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [tableId, setTableId] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  const items = useMemo(() => order.items.filter(i => !i.deletedAt), [order.items]);

  const selectedTotal = items
    .filter(i => selected.has(i.id))
    .reduce((s, i) => s + i.unitPriceCents * i.quantity, 0);
  const remainingTotal = items
    .filter(i => !selected.has(i.id))
    .reduce((s, i) => s + i.unitPriceCents * i.quantity, 0);

  function toggle(id: string) {
    setError(null);
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function submit() {
    setError(null);
    if (selected.size === 0) { setError("Select at least one item"); return; }
    if (selected.size >= items.length) {
      setError("Leave at least one item on the original bill");
      return;
    }
    try {
      const child = await split.mutateAsync({
        orderId: order.id,
        itemIds: [...selected],
        tableId: tableId || order.tableId || null,
      });
      onSplit?.(child);
      onClose();
    } catch (err: any) {
      setError(err?.message ?? "Failed to split bill");
    }
  }

  return (
    <Shell onClose={onClose} title="SPLIT BILL">
      <p className="font-mono text-[10px] text-muted mb-3">
        Move selected lines to a new OPEN bill. The original bill keeps the rest.
      </p>

      <div className="rounded-xl border border-border divide-y divide-border overflow-hidden mb-4">
        {items.map(item => {
          const checked = selected.has(item.id);
          const name = item.productName || item.productId.slice(-8);
          return (
            <label
              key={item.id}
              className={`flex items-center gap-3 px-3 py-2.5 cursor-pointer transition-colors ${checked ? "bg-accent-dim" : "bg-surface-2 hover:bg-surface-3"}`}>
              <input
                type="checkbox"
                checked={checked}
                onChange={() => toggle(item.id)}
                className="accent-current w-4 h-4"
                style={{ accentColor: "var(--accent)" }}
              />
              <span className="flex-1 min-w-0">
                <span className="block text-[12px] text-foreground truncate">
                  {item.quantity}× {name}
                </span>
                {item.notes && (
                  <span className="block font-mono text-[9px] text-amber-600 truncate">{item.notes}</span>
                )}
              </span>
              <span className="font-mono text-[11px] text-muted">
                {centsToDisplay(item.unitPriceCents * item.quantity)}
              </span>
            </label>
          );
        })}
      </div>

      {tables.length > 0 && (
        <div className="mb-4">
          <label className="block font-mono text-[10px] tracking-widest text-muted mb-1.5" htmlFor="split-table">
            TABLE FOR NEW BILL
          </label>
          <select
            id="split-table"
            value={tableId}
            onChange={(e) => setTableId(e.target.value)}
            className="w-full bg-surface-2 border border-border rounded-xl px-3 py-2.5 font-mono text-[11px] text-foreground focus:outline-none focus:ring-2 focus:ring-accent">
            <option value="">SAME TABLE ({order.tableId ? "keep" : "none"})</option>
            {tables.filter(t => !t.deletedAt).map(t => (
              <option key={t.id} value={t.id}>{t.label}</option>
            ))}
          </select>
        </div>
      )}

      <div className="flex justify-between font-mono text-[11px] mb-1">
        <span className="text-muted">MOVING</span>
        <span className="text-accent">{centsToDisplay(selectedTotal)}</span>
      </div>
      <div className="flex justify-between font-mono text-[11px] mb-4">
        <span className="text-muted">STAYS ON ORIGINAL</span>
        <span className="text-foreground">{centsToDisplay(remainingTotal)}</span>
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
          disabled={split.isPending || selected.size === 0 || selected.size >= items.length}
          className="flex-1 py-3 rounded-xl font-mono text-[11px] font-bold tracking-widest text-background bg-accent hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed">
          {split.isPending ? "SPLITTING…" : "SPLIT"}
        </button>
      </div>
    </Shell>
  );
}

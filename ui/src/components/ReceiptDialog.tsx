"use client";
// src/components/ReceiptDialog.tsx
//
// Recent receipts, reprints, and (admin-only) refunds. Reads the terminal's own
// paid/voided history so it works offline; refunds are audit-logged server-side.

import { useMemo, useState } from "react";
import {
  useRecentOrders, useRefundOrderMutation,
} from "@/lib/queries";
import {
  centsToDisplay, printReceipt, type Order,
} from "@/lib/ipc";
import { usePosStore } from "@/lib/store";

export default function ReceiptDialog({ onClose }: { onClose: () => void }) {
  const { data: orders = [], isLoading } = useRecentOrders(100);
  const user = usePosStore((s) => s.user);
  const [search, setSearch] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const s = search.trim().toUpperCase();
    if (!s) return orders;
    return orders.filter(o => {
      const invoice = (o.invoiceNumber ?? "").toUpperCase();
      const short = o.id.slice(-6).toUpperCase();
      return invoice.includes(s) || short.includes(s);
    });
  }, [orders, search]);

  const active = orders.find(o => o.id === activeId) ?? null;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm p-0 sm:p-6"
      role="dialog" aria-modal="true" aria-label="Recent receipts" onClick={onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full sm:max-w-3xl rounded-t-2xl sm:rounded-2xl border border-border bg-surface-1 shadow-2xl flex flex-col max-h-[92vh] overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-border flex-shrink-0">
          <div>
            <h2 className="font-mono text-[12px] font-bold tracking-widest text-foreground">RECENT RECEIPTS</h2>
            <p className="font-mono text-[9px] text-muted mt-0.5">Paid and voided orders on this terminal</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="w-8 h-8 rounded-full flex items-center justify-center text-muted hover:text-foreground hover:bg-surface-2">×</button>
        </div>

        <div className="flex flex-col md:flex-row flex-1 min-h-0">
          <div className="md:w-1/2 flex flex-col min-h-0 border-b md:border-b-0 md:border-r border-border">
            <div className="p-3 border-b border-border flex-shrink-0">
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search invoice or order #"
                className="w-full bg-surface-2 border border-border rounded-lg px-3 py-2 font-mono text-[11px] text-foreground placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent"
              />
            </div>
            <div className="flex-1 overflow-y-auto scrollable">
              {isLoading && <p className="p-4 font-mono text-[10px] text-muted animate-pulse">LOADING…</p>}
              {!isLoading && filtered.length === 0 && (
                <p className="p-6 text-center font-mono text-[10px] text-muted tracking-widest">NO RECEIPTS</p>
              )}
              {filtered.map(o => (
                <button
                  key={o.id}
                  onClick={() => setActiveId(o.id)}
                  className={`w-full text-left px-4 py-3 border-b border-border transition-colors ${
                    activeId === o.id ? "bg-accent-dim" : "hover:bg-surface-2"
                  }`}>
                  <div className="flex justify-between items-baseline">
                    <span className="font-mono text-[11px] font-bold text-foreground">
                      {o.invoiceNumber ?? `#${o.id.slice(-6).toUpperCase()}`}
                    </span>
                    <span className="font-mono text-[11px] text-accent">{centsToDisplay(o.totalCents)}</span>
                  </div>
                  <div className="flex justify-between mt-0.5">
                    <span className="font-mono text-[9px] text-muted uppercase">
                      {o.status} · {o.paymentMethod ?? "—"}
                    </span>
                    <span className="font-mono text-[9px] text-muted">
                      {o.paidAt ? new Date(o.paidAt).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : ""}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          </div>

          <div className="md:w-1/2 overflow-y-auto scrollable">
            {active ? (
              <ReceiptDetail order={active} canRefund={user?.role === "ADMIN"} />
            ) : (
              <div className="h-full flex items-center justify-center p-8">
                <p className="font-mono text-[10px] text-muted tracking-widest text-center">SELECT A RECEIPT</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function ReceiptDetail({ order, canRefund }: { order: Order; canRefund: boolean }) {
  const refund = useRefundOrderMutation();
  const [printing, setPrinting] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [showRefund, setShowRefund] = useState(false);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const remaining = order.totalCents - order.refundedCents;
  const items = order.items.filter(i => !i.deletedAt);

  async function reprint() {
    setPrinting(true); setNote(null);
    try {
      await printReceipt(order);
      setNote("Receipt sent to printer");
    } catch (err: any) {
      setNote(err?.message ?? "Printer not available");
    } finally {
      setPrinting(false);
    }
  }

  async function submitRefund() {
    setError(null);
    if (!reason.trim()) { setError("A refund reason is required"); return; }
    const n = Number.parseFloat(amount);
    if (amount && (!Number.isFinite(n) || n <= 0)) { setError("Invalid refund amount"); return; }
    try {
      await refund.mutateAsync({
        orderId: order.id,
        amountCents: amount ? Math.round(n * 100) : remaining,
        reason: reason.trim(),
      });
      setShowRefund(false); setAmount(""); setReason(""); setNote("Refund recorded");
    } catch (err: any) {
      setError(err?.message ?? "Refund failed");
    }
  }

  return (
    <div className="p-5">
      <div className="text-center pb-4 border-b border-dashed border-border">
        <p className="font-mono text-[13px] font-bold text-foreground">{order.invoiceNumber ?? `#${order.id.slice(-6).toUpperCase()}`}</p>
        <p className="font-mono text-[9px] text-muted mt-1">
          {order.paidAt ? new Date(order.paidAt).toLocaleString("en-IN") : new Date(order.updatedAt).toLocaleString("en-IN")}
        </p>
        <p className="font-mono text-[9px] text-muted uppercase mt-0.5">
          {order.paymentMethod ?? "UNPAID"} · {order.status}
        </p>
      </div>

      <div className="py-3 space-y-1.5 border-b border-dashed border-border">
        {items.map(item => (
          <div key={item.id} className="flex justify-between font-mono text-[11px]">
            <span className="text-foreground truncate pr-2">
              {item.quantity}× {item.productName || item.productId.slice(-8)}
            </span>
            <span className="text-muted">{centsToDisplay(item.unitPriceCents * item.quantity)}</span>
          </div>
        ))}
      </div>

      <div className="py-3 space-y-1.5 border-b border-dashed border-border font-mono text-[11px]">
        <div className="flex justify-between"><span className="text-muted">SUBTOTAL</span><span>{centsToDisplay(order.subtotalCents)}</span></div>
        {order.discountCents > 0 && (
          <div className="flex justify-between"><span className="text-muted">DISCOUNT</span><span className="text-amber-600">-{centsToDisplay(order.discountCents)}</span></div>
        )}
        <div className="flex justify-between"><span className="text-muted">TAX</span><span>{centsToDisplay(order.taxCents)}</span></div>
        <div className="flex justify-between font-bold"><span className="text-foreground">TOTAL</span><span className="text-accent">{centsToDisplay(order.totalCents)}</span></div>
        {order.paymentMethod === "CASH" && (
          <>
            <div className="flex justify-between"><span className="text-muted">TENDERED</span><span>{centsToDisplay(order.tenderedCents ?? 0)}</span></div>
            <div className="flex justify-between"><span className="text-muted">CHANGE</span><span>{centsToDisplay(order.changeCents ?? 0)}</span></div>
          </>
        )}
        {order.refundedCents > 0 && (
          <div className="flex justify-between text-red-500">
            <span>REFUNDED</span><span>-{centsToDisplay(order.refundedCents)}</span>
          </div>
        )}
      </div>

      {note && <p className="font-mono text-[10px] text-emerald-500 pt-3">{note}</p>}

      <div className="flex flex-col gap-2 pt-4">
        <button
          onClick={reprint}
          disabled={printing}
          className="w-full py-3 rounded-xl font-mono text-[11px] font-bold tracking-widest text-accent border border-accent-border hover:bg-accent-dim disabled:opacity-50">
          {printing ? "PRINTING…" : "REPRINT RECEIPT"}
        </button>

        {canRefund && order.status === "COMPLETED" && remaining > 0 && (
          showRefund ? (
            <div className="rounded-xl border border-red-500/30 bg-red-500/5 p-3">
              <label className="block font-mono text-[9px] tracking-widest text-muted mb-1">REFUND AMOUNT (₹, blank = full {centsToDisplay(remaining)})</label>
              <input
                inputMode="decimal" value={amount}
                onChange={(e) => { setAmount(e.target.value); setError(null); }}
                className="w-full bg-surface-2 border border-border rounded-lg px-3 py-2 font-mono text-[12px] mb-2 focus:outline-none focus:ring-2 focus:ring-red-500" />
              <label className="block font-mono text-[9px] tracking-widest text-muted mb-1">REASON</label>
              <input
                value={reason}
                onChange={(e) => { setReason(e.target.value); setError(null); }}
                className="w-full bg-surface-2 border border-border rounded-lg px-3 py-2 font-mono text-[12px] mb-2 focus:outline-none focus:ring-2 focus:ring-red-500" />
              {error && <p className="font-mono text-[10px] text-red-500 mb-2">{error}</p>}
              <div className="flex gap-2">
                <button onClick={() => setShowRefund(false)}
                  className="flex-1 py-2 rounded-lg font-mono text-[10px] text-muted border border-border">CANCEL</button>
                <button onClick={submitRefund} disabled={refund.isPending}
                  className="flex-1 py-2 rounded-lg font-mono text-[10px] font-bold text-white bg-red-600 hover:bg-red-500 disabled:opacity-50">
                  {refund.isPending ? "REFUNDING…" : "CONFIRM REFUND"}
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => setShowRefund(true)}
              className="w-full py-2.5 rounded-xl font-mono text-[10px] font-bold tracking-widest text-red-500 border border-red-500/20 hover:bg-red-500/10">
              ISSUE REFUND
            </button>
          )
        )}
      </div>
    </div>
  );
}

"use client";
// src/app/pos/menu/page.tsx — ADMIN menu management
//
// Create/edit products, mark items unavailable ("86"), and manage categories.
// Availability changes are server-authoritative and immediately hide the item
// from the POS grid for every terminal after sync.

import { useState } from "react";
import {
  useMenu, useCreateProductMutation, useDeleteProductMutation,
  useUpdateProductMutation, useCreateCategoryMutation,
} from "@/lib/queries";
import { centsToDisplay, type Category, type Product } from "@/lib/ipc";

function AddProductForm({ categories, onSuccess }: {
  categories: Category[];
  onSuccess: () => void;
}) {
  const create = useCreateProductMutation();
  const [form, setForm] = useState({
    name: "", categoryId: "", description: "",
    priceCents: "", taxRatePct: "5",
  });
  const [error, setError] = useState("");

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    const price = Math.round(parseFloat(form.priceCents) * 100);
    if (isNaN(price) || price < 0) { setError("Invalid price"); return; }
    try {
      await create.mutateAsync({
        name:        form.name.trim(),
        categoryId:  form.categoryId || undefined,
        description: form.description || undefined,
        priceCents:  price,
        taxRatePct:  parseFloat(form.taxRatePct) || 0,
      });
      setForm({ name:"", categoryId:"", description:"", priceCents:"", taxRatePct:"5" });
      onSuccess();
    } catch (err: any) {
      setError(err?.message ?? "Failed");
    }
  }

  const field = "w-full bg-surface-1 border text-foreground mono text-sm px-3 py-2 outline-none rounded";
  const fieldStyle = { borderColor: "var(--border-bright)", caretColor: "var(--accent)" };

  return (
    <form onSubmit={handleSubmit} className="p-4 border-b space-y-3"
          style={{ borderColor: "var(--border)", background: "var(--surface-2)" }}>
      <div className="mono text-[10px] text-muted tracking-widest mb-2">ADD PRODUCT</div>

      <div className="grid grid-cols-2 gap-2">
        <input className={field} style={fieldStyle} placeholder="Product name *"
               value={form.name} onChange={e => setForm(f => ({...f, name: e.target.value}))} required />
        <select className={field} style={fieldStyle}
                value={form.categoryId} onChange={e => setForm(f => ({...f, categoryId: e.target.value}))}>
          <option value="">No category</option>
          {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <input className={field} style={fieldStyle} placeholder="Price (₹) *" type="number" min="0" step="0.01"
               value={form.priceCents} onChange={e => setForm(f => ({...f, priceCents: e.target.value}))} required />
        <input className={field} style={fieldStyle} placeholder="GST %" type="number" min="0" max="100"
               value={form.taxRatePct} onChange={e => setForm(f => ({...f, taxRatePct: e.target.value}))} />
      </div>
      <input className={`${field} w-full`} style={fieldStyle} placeholder="Description (optional)"
             value={form.description} onChange={e => setForm(f => ({...f, description: e.target.value}))} />

      {error && <div className="mono text-[11px] text-red-500">✗ {error}</div>}

      <button type="submit" disabled={create.isPending}
              className="px-4 py-2 mono text-sm font-bold text-background disabled:opacity-50"
              style={{ background: "var(--accent)" }}>
        {create.isPending ? "SAVING..." : "+ ADD PRODUCT"}
      </button>
    </form>
  );
}

function EditProductForm({ product, categories, onClose }: {
  product: Product;
  categories: Category[];
  onClose: () => void;
}) {
  const update = useUpdateProductMutation();
  const [form, setForm] = useState({
    name:        product.name,
    categoryId:  product.categoryId ?? "",
    description: product.description ?? "",
    priceCents:  (product.priceCents / 100).toFixed(2),
    taxRatePct:  String(product.taxRatePct),
  });
  const [error, setError] = useState("");

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    const price = Math.round(parseFloat(form.priceCents) * 100);
    if (isNaN(price) || price < 0) { setError("Invalid price"); return; }
    try {
      await update.mutateAsync({
        id: product.id,
        name:        form.name.trim(),
        categoryId:  form.categoryId || undefined,
        description: form.description || undefined,
        priceCents:  price,
        taxRatePct:  parseFloat(form.taxRatePct) || 0,
      });
      onClose();
    } catch (err: any) {
      setError(err?.message ?? "Failed to save");
    }
  }

  const field = "w-full bg-surface-1 border text-foreground mono text-sm px-3 py-2 outline-none rounded";
  const fieldStyle = { borderColor: "var(--border-bright)", caretColor: "var(--accent)" };

  return (
    <form onSubmit={save} className="p-4 space-y-3 border-b"
          style={{ borderColor: "var(--border)", background: "var(--surface-2)" }}>
      <div className="mono text-[10px] text-muted tracking-widest mb-2">EDIT PRODUCT</div>
      <div className="grid grid-cols-2 gap-2">
        <input className={field} style={fieldStyle} placeholder="Product name" required
               value={form.name} onChange={e => setForm(f => ({...f, name: e.target.value}))} />
        <select className={field} style={fieldStyle}
                value={form.categoryId} onChange={e => setForm(f => ({...f, categoryId: e.target.value}))}>
          <option value="">No category</option>
          {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <input className={field} style={fieldStyle} placeholder="Price (₹)" type="number" min="0" step="0.01" required
               value={form.priceCents} onChange={e => setForm(f => ({...f, priceCents: e.target.value}))} />
        <input className={field} style={fieldStyle} placeholder="GST %" type="number" min="0" max="100"
               value={form.taxRatePct} onChange={e => setForm(f => ({...f, taxRatePct: e.target.value}))} />
      </div>
      <input className={`${field} w-full`} style={fieldStyle} placeholder="Description"
             value={form.description} onChange={e => setForm(f => ({...f, description: e.target.value}))} />
      {error && <div className="mono text-[11px] text-red-500">✗ {error}</div>}
      <div className="flex gap-2">
        <button type="submit" disabled={update.isPending}
                className="px-4 py-2 mono text-sm font-bold text-background disabled:opacity-50"
                style={{ background: "var(--accent)" }}>
          {update.isPending ? "SAVING..." : "SAVE CHANGES"}
        </button>
        <button type="button" onClick={onClose}
                className="px-4 py-2 mono text-sm"
                style={{ color: "var(--text-muted)", border: "1px solid var(--border-bright)" }}>
          CANCEL
        </button>
      </div>
    </form>
  );
}

function AddCategoryForm({ onDone }: { onDone: () => void }) {
  const create = useCreateCategoryMutation();
  const [name, setName] = useState("");
  const [order, setOrder] = useState("0");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    await create.mutateAsync({ name: name.trim(), sortOrder: parseInt(order) || 0 });
    setName(""); setOrder("0");
    onDone();
  }

  const field = "bg-surface-1 border text-foreground mono text-sm px-3 py-2 outline-none rounded";
  const fieldStyle = { borderColor: "var(--border-bright)", caretColor: "var(--accent)" };

  return (
    <form onSubmit={submit} className="flex gap-2 p-3 border-b"
          style={{ borderColor: "var(--border)", background: "var(--surface-2)" }}>
      <input className={`${field} flex-1`} style={fieldStyle} placeholder="Category name"
             value={name} onChange={e => setName(e.target.value)} autoFocus required />
      <input className={`${field} w-20`} style={fieldStyle} placeholder="Sort" type="number"
             value={order} onChange={e => setOrder(e.target.value)} />
      <button type="submit" disabled={create.isPending}
              className="px-3 py-2 mono text-xs font-bold text-background disabled:opacity-50"
              style={{ background: "var(--accent)" }}>
        {create.isPending ? "..." : "ADD"}
      </button>
    </form>
  );
}

export default function MenuPage() {
  const { data: menu, isLoading }   = useMenu();
  const deleteProduct               = useDeleteProductMutation();
  const updateProduct               = useUpdateProductMutation();
  const [showForm, setShowForm]     = useState(false);
  const [showCategoryForm, setShowCategoryForm] = useState(false);
  const [activeCat, setActiveCat]   = useState<string | null>(null);
  const [editingId, setEditingId]   = useState<string | null>(null);

  const categories = menu?.categories ?? [];
  const products   = menu?.products   ?? [];
  const filtered   = activeCat ? products.filter(p => p.categoryId === activeCat) : products;

  function toggleAvailability(product: Product) {
    updateProduct.mutate({ id: product.id, isAvailable: !product.isAvailable });
  }

  return (
    <div className="h-full flex flex-col">

      {/* Header */}
      <div className="flex items-center justify-between px-6 py-3 border-b"
           style={{ borderColor: "var(--border)", background: "var(--surface-1)" }}>
        <span className="mono text-sm font-bold" style={{ color: "var(--accent)" }}>MENU MANAGEMENT</span>
        <div className="flex items-center gap-2">
          <button onClick={() => setShowCategoryForm(s => !s)}
                  className="mono text-[10px] px-3 py-1.5 transition-all"
                  style={{ color: "var(--text-muted)", border: "1px solid var(--border-bright)" }}>
            {showCategoryForm ? "✕ CATEGORY" : "+ CATEGORY"}
          </button>
          <button onClick={() => setShowForm(s => !s)}
                  className="mono text-[10px] px-3 py-1.5 transition-all"
                  style={{ color: "var(--accent)", border: "1px solid var(--accent-border)" }}>
            {showForm ? "✕ CLOSE" : "+ ADD ITEM"}
          </button>
        </div>
      </div>

      {/* Add forms */}
      {showCategoryForm && <AddCategoryForm onDone={() => setShowCategoryForm(false)} />}
      {showForm && (
        <AddProductForm categories={categories} onSuccess={() => setShowForm(false)} />
      )}

      {/* Category filter */}
      <div className="flex border-b overflow-x-auto"
           style={{ borderColor: "var(--border)", background: "var(--surface-1)" }}>
        <button onClick={() => setActiveCat(null)}
                className="px-4 py-2.5 mono text-[10px] tracking-widest transition-all"
                style={{
                  color: !activeCat ? "var(--accent)" : "var(--text-muted)",
                  borderBottom: !activeCat ? "2px solid var(--accent)" : "2px solid transparent",
                }}>
          ALL ({products.length})
        </button>
        {categories.map(cat => {
          const count  = products.filter(p => p.categoryId === cat.id).length;
          const active = activeCat === cat.id;
          return (
            <button key={cat.id} onClick={() => setActiveCat(cat.id)}
                    className="px-4 py-2.5 mono text-[10px] tracking-widest whitespace-nowrap transition-all"
                    style={{
                      color: active ? "var(--accent)" : "var(--text-muted)",
                      borderBottom: active ? "2px solid var(--accent)" : "2px solid transparent",
                    }}>
              {cat.name.toUpperCase()} ({count})
            </button>
          );
        })}
      </div>

      {/* Product table */}
      <div className="flex-1 scrollable">
        {isLoading && (
          <div className="p-6 mono text-[11px] text-muted animate-pulse">LOADING...</div>
        )}

        {/* Table header */}
        <div className="grid grid-cols-12 px-4 py-2 mono text-[9px] text-muted tracking-widest border-b"
             style={{ borderColor: "var(--border)" }}>
          <span className="col-span-3">NAME</span>
          <span className="col-span-3">CATEGORY</span>
          <span className="col-span-2 text-right">PRICE</span>
          <span className="col-span-1 text-right">GST</span>
          <span className="col-span-1 text-center">AVAIL</span>
          <span className="col-span-2" />
        </div>

        {filtered.map(product => {
          const cat = categories.find(c => c.id === product.categoryId);
          return (
            <div key={product.id} className="border-b" style={{ borderColor: "var(--border)" }}>
              <div className="grid grid-cols-12 items-center px-4 py-3 group transition-colors"
                   onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = "var(--surface-2)"}
                   onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = "transparent"}>
                <div className="col-span-3">
                  <div className="text-sm text-foreground">{product.name}</div>
                  {product.description && (
                    <div className="mono text-[10px] text-muted truncate">{product.description}</div>
                  )}
                </div>
                <div className="col-span-3 mono text-[11px] text-muted">
                  {cat?.name ?? "—"}
                </div>
                <div className="col-span-2 text-right mono text-sm" style={{ color: "var(--accent)" }}>
                  {centsToDisplay(product.priceCents, "₹")}
                </div>
                <div className="col-span-1 text-right mono text-[11px] text-muted">
                  {product.taxRatePct}%
                </div>
                <div className="col-span-1 text-center">
                  <button
                    onClick={() => toggleAvailability(product)}
                    disabled={updateProduct.isPending}
                    title={product.isAvailable ? "Mark 86 (unavailable)" : "Mark available"}
                    className="mono text-[11px] px-2 py-1 rounded transition-colors disabled:opacity-40"
                    style={{ color: product.isAvailable ? "var(--accent)" : "#ef4444" }}>
                    {product.isAvailable ? "● ON" : "○ 86"}
                  </button>
                </div>
                <div className="col-span-2 flex justify-end gap-1">
                  <button
                    onClick={() => setEditingId(editingId === product.id ? null : product.id)}
                    className="mono text-[11px] rounded px-2 py-1 border border-accent-border text-accent hover:bg-accent-dim transition-colors">
                    EDIT
                  </button>
                  <button
                    onClick={() => { if (confirm(`Delete "${product.name}"?`)) deleteProduct.mutate(product.id); }}
                    className="mono text-[11px] rounded px-2 py-1 border border-red-500/30 text-red-500 hover:bg-red-500/10 transition-colors">
                    DEL
                  </button>
                </div>
              </div>
              {editingId === product.id && (
                <EditProductForm
                  product={product}
                  categories={categories}
                  onClose={() => setEditingId(null)}
                />
              )}
            </div>
          );
        })}

        {!isLoading && filtered.length === 0 && (
          <div className="py-12 text-center mono text-[11px] text-muted">NO PRODUCTS</div>
        )}
      </div>
    </div>
  );
}

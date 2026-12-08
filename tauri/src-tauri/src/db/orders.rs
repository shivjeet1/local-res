// src-tauri/src/db/orders.rs
//
// Local order writes. Every mutation runs in a SQLite transaction, enforces
// the shared status graph/RBAC, and snapshots product name + tax rate onto the
// line so historical receipts never change when the menu is repriced.

use rusqlite::{params, Connection};
use cuid2::cuid;
use crate::db::{now_ms, products::get_product};
use crate::error::PosError;
use crate::models::order::{
    AddItemPayload, CreateOrderPayload, DiscountOrderPayload, Order, OrderItem, OrderStatus,
    PaymentMethod, PayOrderPayload, RefundOrderPayload, SplitOrderPayload,
    UpdateOrderStatusPayload,
};
use crate::models::user::UserRole;

pub fn get_order(conn: &Connection, id: &str) -> Result<Order, PosError> {
    let mut order = conn.query_row(
        "SELECT id, restaurant_id, table_id, user_id, device_id, status,
                notes, apply_gst, subtotal_cents, tax_cents, total_cents,
                discount_cents, discount_reason, payment_method, tendered_cents,
                change_cents, invoice_number, refunded_cents, refunded_at,
                refund_reason, parent_order_id,
                paid_at, created_at, updated_at, deleted_at, synced_at
         FROM orders WHERE id = ?1 AND deleted_at IS NULL",
        params![id],
        map_order,
    )
    .map_err(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => PosError::NotFound(format!("Order {id}")),
        other => PosError::Database(other),
    })?;
    order.items = list_items_for_order(conn, id)?;
    Ok(order)
}

pub fn get_order_for_restaurant(
    conn: &Connection,
    restaurant_id: &str,
    id: &str,
) -> Result<Order, PosError> {
    let mut order = conn.query_row(
        "SELECT id, restaurant_id, table_id, user_id, device_id, status,
                notes, apply_gst, subtotal_cents, tax_cents, total_cents,
                discount_cents, discount_reason, payment_method, tendered_cents,
                change_cents, invoice_number, refunded_cents, refunded_at,
                refund_reason, parent_order_id,
                paid_at, created_at, updated_at, deleted_at, synced_at
         FROM orders
         WHERE id = ?1 AND restaurant_id = ?2 AND deleted_at IS NULL",
        params![id, restaurant_id],
        map_order,
    )
    .map_err(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => PosError::NotFound(format!("Order {id}")),
        other => PosError::Database(other),
    })?;
    order.items = list_items_for_order(conn, id)?;
    Ok(order)
}

pub fn list_open_orders(conn: &Connection, restaurant_id: &str) -> Result<Vec<Order>, PosError> {
    let mut stmt = conn.prepare(
        "SELECT id, restaurant_id, table_id, user_id, device_id, status,
                notes, apply_gst, subtotal_cents, tax_cents, total_cents,
                discount_cents, discount_reason, payment_method, tendered_cents,
                change_cents, invoice_number, refunded_cents, refunded_at,
                refund_reason, parent_order_id,
                paid_at, created_at, updated_at, deleted_at, synced_at
         FROM orders
         WHERE restaurant_id = ?1
           AND deleted_at IS NULL
           AND status NOT IN ('COMPLETED','VOIDED')
         ORDER BY created_at DESC",
    )?;
    let mut orders: Vec<Order> = stmt
        .query_map(params![restaurant_id], map_order)?
        .collect::<Result<_, _>>()
        .map_err(PosError::Database)?;
    for o in &mut orders {
        o.items = list_items_for_order(conn, &o.id)?;
    }
    Ok(orders)
}

pub fn list_recent_orders(
    conn: &Connection,
    restaurant_id: &str,
    limit: i64,
) -> Result<Vec<Order>, PosError> {
    let mut stmt = conn.prepare(
        "SELECT id, restaurant_id, table_id, user_id, device_id, status,
                notes, apply_gst, subtotal_cents, tax_cents, total_cents,
                discount_cents, discount_reason, payment_method, tendered_cents,
                change_cents, invoice_number, refunded_cents, refunded_at,
                refund_reason, parent_order_id,
                paid_at, created_at, updated_at, deleted_at, synced_at
         FROM orders
         WHERE restaurant_id = ?1 AND status IN ('COMPLETED','VOIDED')
         ORDER BY COALESCE(paid_at, updated_at) DESC
         LIMIT ?2",
    )?;
    let mut orders: Vec<Order> = stmt
        .query_map(params![restaurant_id, limit], map_order)?
        .collect::<Result<_, _>>()
        .map_err(PosError::Database)?;
    for o in &mut orders {
        o.items = list_items_for_order(conn, &o.id)?;
    }
    Ok(orders)
}

fn list_items_for_order(conn: &Connection, order_id: &str) -> Result<Vec<OrderItem>, PosError> {
    let mut stmt = conn.prepare(
        "SELECT id, restaurant_id, order_id, product_id, device_id,
                quantity, unit_price_cents, product_name, tax_rate_pct, notes,
                created_at, updated_at, deleted_at, synced_at
         FROM order_items
         WHERE order_id = ?1 AND deleted_at IS NULL
         ORDER BY created_at ASC",
    )?;
    let rows = stmt.query_map(params![order_id], map_item)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(PosError::Database)
}

pub fn create_order(
    conn: &Connection,
    restaurant_id: &str,
    user_id: &str,
    device_id: &str,
    payload: &CreateOrderPayload,
) -> Result<Order, PosError> {
    if let Some(table_id) = &payload.table_id {
        let exists: bool = conn
            .query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM restaurant_tables
                    WHERE id = ?1 AND restaurant_id = ?2 AND deleted_at IS NULL
                 )",
                params![table_id, restaurant_id],
                |r| r.get(0),
            )
            .unwrap_or(false);
        if !exists {
            return Err(PosError::Validation("Table does not belong to this restaurant".into()));
        }
    }

    let id  = cuid();
    let now = now_ms();
    conn.execute(
        "INSERT INTO orders
            (id, restaurant_id, table_id, user_id, device_id,
             status, notes, apply_gst, subtotal_cents, tax_cents, total_cents,
             created_at, updated_at, _synced)
         VALUES (?1,?2,?3,?4,?5,'OPEN',?6,1,0,0,0,?7,?7,0)",
        params![id, restaurant_id, payload.table_id, user_id, device_id, payload.notes, now],
    )?;
    get_order(conn, &id)
}

pub fn add_item(
    conn: &Connection,
    restaurant_id: &str,
    role: &UserRole,
    device_id: &str,
    payload: &AddItemPayload,
) -> Result<Order, PosError> {
    if payload.quantity < 1 {
        return Err(PosError::Validation("quantity must be >= 1".into()));
    }

    let tx = conn.unchecked_transaction().map_err(PosError::Database)?;
    ensure_editable(&tx, restaurant_id, role, &payload.order_id)?;

    let product = get_product(&tx, &payload.product_id)?;
    if product.restaurant_id != restaurant_id {
        return Err(PosError::Validation("Product does not belong to this restaurant".into()));
    }

    let item_id = cuid();
    let now     = now_ms();
    tx.execute(
        "INSERT INTO order_items
            (id, restaurant_id, order_id, product_id, device_id,
             quantity, unit_price_cents, product_name, tax_rate_pct, notes,
             created_at, updated_at, _synced)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11,0)",
        params![
            item_id, restaurant_id, payload.order_id, payload.product_id,
            device_id, payload.quantity, product.price_cents,
            product.name, product.tax_rate_pct, payload.notes, now
        ],
    )?;
    recalculate_order_totals(&tx, &payload.order_id)?;
    tx.commit().map_err(PosError::Database)?;
    get_order(conn, &payload.order_id)
}

pub fn update_item(
    conn: &Connection,
    restaurant_id: &str,
    role: &UserRole,
    order_id: &str,
    item_id: &str,
    quantity: i32,
    notes: Option<String>,
) -> Result<Order, PosError> {
    if quantity < 1 {
        return Err(PosError::Validation("quantity must be >= 1".into()));
    }

    let tx = conn.unchecked_transaction().map_err(PosError::Database)?;
    ensure_editable(&tx, restaurant_id, role, order_id)?;

    let now = now_ms();
    let rows = tx.execute(
        "UPDATE order_items
         SET quantity = ?1, notes = ?2, updated_at = ?3, _synced = 0
         WHERE id = ?4 AND order_id = ?5 AND restaurant_id = ?6 AND deleted_at IS NULL",
        params![quantity, notes, now, item_id, order_id, restaurant_id],
    )?;
    if rows == 0 { return Err(PosError::NotFound(format!("OrderItem {item_id}"))); }
    recalculate_order_totals(&tx, order_id)?;
    tx.commit().map_err(PosError::Database)?;
    get_order(conn, order_id)
}

pub fn remove_item(
    conn: &Connection,
    restaurant_id: &str,
    role: &UserRole,
    order_id: &str,
    item_id: &str,
) -> Result<Order, PosError> {
    let tx = conn.unchecked_transaction().map_err(PosError::Database)?;
    ensure_editable(&tx, restaurant_id, role, order_id)?;

    let now = now_ms();
    let rows = tx.execute(
        "UPDATE order_items SET deleted_at = ?1, updated_at = ?1, _synced = 0
         WHERE id = ?2 AND order_id = ?3 AND restaurant_id = ?4 AND deleted_at IS NULL",
        params![now, item_id, order_id, restaurant_id],
    )?;
    if rows == 0 { return Err(PosError::NotFound(format!("OrderItem {item_id}"))); }
    recalculate_order_totals(&tx, order_id)?;
    tx.commit().map_err(PosError::Database)?;
    get_order(conn, order_id)
}

pub fn update_order_status(
    conn: &Connection,
    restaurant_id: &str,
    role: &UserRole,
    payload: &UpdateOrderStatusPayload,
) -> Result<Order, PosError> {
    // Completion carries payment facts (method, tender, change, invoice), so it
    // must go through pay_order rather than the generic status transition.
    if payload.status == OrderStatus::Completed {
        return Err(PosError::Validation(
            "Use pay_order to complete an order".into(),
        ));
    }
    let current = load_status(conn, restaurant_id, &payload.order_id)?;
    if !current.can_transition(role, &payload.status) {
        return Err(PosError::Validation(format!(
            "{} cannot move an order {} -> {}",
            role.as_str(), current.as_str(), payload.status.as_str()
        )));
    }

    let tx     = conn.unchecked_transaction().map_err(PosError::Database)?;
    let now    = now_ms();
    let paid_at = if payload.status == OrderStatus::Completed { Some(now) } else { None };
    let rows = tx.execute(
        "UPDATE orders
         SET status = ?1, updated_at = ?2,
             paid_at = COALESCE(?3, paid_at), _synced = 0
         WHERE id = ?4 AND restaurant_id = ?5 AND status = ?6 AND deleted_at IS NULL",
        params![
            payload.status.as_str(), now, paid_at,
            payload.order_id, restaurant_id, current.as_str()
        ],
    )?;
    if rows == 0 {
        return Err(PosError::Validation("Order changed concurrently; refresh and retry".into()));
    }
    tx.commit().map_err(PosError::Database)?;
    get_order(conn, &payload.order_id)
}

pub fn void_order(
    conn: &Connection,
    restaurant_id: &str,
    role: &UserRole,
    order_id: &str,
) -> Result<(), PosError> {
    if !matches!(role, UserRole::Admin) {
        return Err(PosError::Auth("Only an admin can void an order".into()));
    }
    let current = load_status(conn, restaurant_id, order_id)?;
    if current == OrderStatus::Completed {
        return Err(PosError::Validation(
            "Completed orders cannot be voided; issue a refund/credit note".into(),
        ));
    }
    if current == OrderStatus::Voided {
        return Ok(());
    }

    let tx  = conn.unchecked_transaction().map_err(PosError::Database)?;
    let now = now_ms();
    tx.execute(
        "UPDATE order_items SET deleted_at = ?1, updated_at = ?1, _synced = 0
         WHERE order_id = ?2 AND restaurant_id = ?3 AND deleted_at IS NULL",
        params![now, order_id, restaurant_id],
    )?;
    let rows = tx.execute(
        "UPDATE orders SET deleted_at = ?1, updated_at = ?1, status = 'VOIDED', _synced = 0
         WHERE id = ?2 AND restaurant_id = ?3 AND deleted_at IS NULL",
        params![now, order_id, restaurant_id],
    )?;
    if rows == 0 { return Err(PosError::NotFound(format!("Order {order_id}"))); }
    tx.commit().map_err(PosError::Database)?;
    Ok(())
}

pub fn update_order_notes(
    conn: &Connection,
    restaurant_id: &str,
    role: &UserRole,
    order_id: &str,
    notes: Option<String>,
) -> Result<Order, PosError> {
    let tx = conn.unchecked_transaction().map_err(PosError::Database)?;
    ensure_editable(&tx, restaurant_id, role, order_id)?;

    let now = now_ms();
    let rows = tx.execute(
        "UPDATE orders SET notes = ?1, updated_at = ?2, _synced = 0
         WHERE id = ?3 AND restaurant_id = ?4 AND deleted_at IS NULL",
        params![notes, now, order_id, restaurant_id],
    )?;
    if rows == 0 { return Err(PosError::NotFound(format!("Order {order_id}"))); }
    tx.commit().map_err(PosError::Database)?;
    get_order(conn, order_id)
}

pub fn toggle_order_gst(
    conn: &Connection,
    restaurant_id: &str,
    role: &UserRole,
    order_id: &str,
    apply_gst: bool,
) -> Result<Order, PosError> {
    let tx = conn.unchecked_transaction().map_err(PosError::Database)?;
    ensure_gst_toggleable(&tx, restaurant_id, role, order_id)?;

    let now = now_ms();
    tx.execute(
        "UPDATE orders SET apply_gst = ?1, updated_at = ?2, _synced = 0
         WHERE id = ?3 AND restaurant_id = ?4 AND deleted_at IS NULL",
        params![apply_gst, now, order_id, restaurant_id],
    )?;
    recalculate_order_totals(&tx, order_id)?;
    tx.commit().map_err(PosError::Database)?;
    get_order(conn, order_id)
}

pub fn pay_order(
    conn: &Connection,
    restaurant_id: &str,
    role: &UserRole,
    payload: &PayOrderPayload,
) -> Result<Order, PosError> {
    if matches!(role, UserRole::Kitchen) {
        return Err(PosError::Auth("Kitchen users cannot take payment".into()));
    }
    let current = load_status(conn, restaurant_id, &payload.order_id)?;
    if current == OrderStatus::Completed {
        return Err(PosError::Validation("Order is already paid".into()));
    }
    if !current.can_transition(role, &OrderStatus::Completed) {
        return Err(PosError::Validation(format!(
            "Cannot complete an order from {}", current.as_str()
        )));
    }

    let tx = conn.unchecked_transaction().map_err(PosError::Database)?;
    recalculate_order_totals(&tx, &payload.order_id)?;

    let (total, discount): (i64, i64) = tx.query_row(
        "SELECT total_cents, discount_cents FROM orders WHERE id = ?1 AND restaurant_id = ?2",
        params![payload.order_id, restaurant_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ).map_err(PosError::Database)?;

    let tendered = payload.tendered_cents.unwrap_or(total);
    if matches!(payload.payment_method, PaymentMethod::Cash) && tendered < total {
        return Err(PosError::Validation(
            "Tendered cash is less than the total".into(),
        ));
    }
    let change = if matches!(payload.payment_method, PaymentMethod::Cash) {
        tendered - total
    } else {
        0
    };

    let seq: i64 = tx.query_row(
        "INSERT INTO invoice_counters(restaurant_id, next_seq) VALUES (?1, 1)
         ON CONFLICT(restaurant_id) DO UPDATE SET next_seq = next_seq + 1
         RETURNING next_seq",
        params![restaurant_id],
        |r| r.get(0),
    ).map_err(PosError::Database)?;
    // Provisional only: the cloud replaces it with the canonical restaurant
    // invoice number when the payment syncs.
    let invoice_number = format!("INV-{seq:06}");

    let now = now_ms();
    let rows = tx.execute(
        "UPDATE orders
         SET status = 'COMPLETED', payment_method = ?1, tendered_cents = ?2,
             change_cents = ?3, invoice_number = ?4, discount_cents = ?5,
             paid_at = COALESCE(paid_at, ?6), updated_at = ?6, _synced = 0
         WHERE id = ?7 AND restaurant_id = ?8 AND status = ?9 AND deleted_at IS NULL",
        params![
            payload.payment_method.as_str(), tendered, change, invoice_number,
            discount, now, payload.order_id, restaurant_id, current.as_str()
        ],
    )?;
    if rows == 0 {
        return Err(PosError::Validation(
            "Order changed concurrently; refresh and retry".into(),
        ));
    }
    tx.commit().map_err(PosError::Database)?;
    get_order(conn, &payload.order_id)
}

pub fn discount_order(
    conn: &Connection,
    restaurant_id: &str,
    role: &UserRole,
    payload: &DiscountOrderPayload,
) -> Result<Order, PosError> {
    if payload.discount_cents < 0 {
        return Err(PosError::Validation("Discount cannot be negative".into()));
    }
    let tx = conn.unchecked_transaction().map_err(PosError::Database)?;
    ensure_editable(&tx, restaurant_id, role, &payload.order_id)?;

    let now = now_ms();
    let rows = tx.execute(
        "UPDATE orders
         SET discount_cents = ?1, discount_reason = ?2, updated_at = ?3, _synced = 0
         WHERE id = ?4 AND restaurant_id = ?5 AND deleted_at IS NULL",
        params![
            payload.discount_cents, payload.reason, now,
            payload.order_id, restaurant_id
        ],
    )?;
    if rows == 0 { return Err(PosError::NotFound(format!("Order {}", payload.order_id))); }
    recalculate_order_totals(&tx, &payload.order_id)?;
    tx.commit().map_err(PosError::Database)?;
    get_order(conn, &payload.order_id)
}

pub fn split_order(
    conn: &Connection,
    restaurant_id: &str,
    role: &UserRole,
    device_id: &str,
    user_id: &str,
    payload: &SplitOrderPayload,
) -> Result<Order, PosError> {
    if payload.item_ids.is_empty() {
        return Err(PosError::Validation("Select at least one item to split".into()));
    }
    let tx = conn.unchecked_transaction().map_err(PosError::Database)?;
    ensure_editable(&tx, restaurant_id, role, &payload.order_id)?;

    let total_items: i64 = tx.query_row(
        "SELECT COUNT(*) FROM order_items
         WHERE order_id = ?1 AND restaurant_id = ?2 AND deleted_at IS NULL",
        params![payload.order_id, restaurant_id],
        |r| r.get(0),
    )?;
    let wanted: std::collections::HashSet<&String> = payload.item_ids.iter().collect();
    let mut found = 0i64;
    for item_id in &wanted {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM order_items
              WHERE id = ?1 AND order_id = ?2 AND restaurant_id = ?3 AND deleted_at IS NULL)",
            params![item_id, payload.order_id, restaurant_id],
            |r| r.get(0),
        )?;
        if exists { found += 1; }
    }
    if found != wanted.len() as i64 {
        return Err(PosError::Validation(
            "One or more items do not belong to this order".into(),
        ));
    }
    if found >= total_items {
        return Err(PosError::Validation(
            "Leave at least one item on the original bill".into(),
        ));
    }

    if let Some(table_id) = &payload.table_id {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM restaurant_tables
              WHERE id = ?1 AND restaurant_id = ?2 AND deleted_at IS NULL)",
            params![table_id, restaurant_id],
            |r| r.get(0),
        )?;
        if !exists {
            return Err(PosError::Validation("Table does not belong to this restaurant".into()));
        }
    }

    let order = get_order(&tx, &payload.order_id)?;
    let new_id = cuid();
    let now = now_ms();
    tx.execute(
        "INSERT INTO orders
            (id, restaurant_id, table_id, user_id, device_id, status, notes,
             apply_gst, subtotal_cents, tax_cents, total_cents, discount_cents,
             parent_order_id, created_at, updated_at, _synced)
         VALUES (?1,?2,?3,?4,?5,'OPEN',?6,?7,0,0,0,0,?8,?9,?9,0)",
        params![
            new_id, restaurant_id,
            payload.table_id.clone().or(order.table_id.clone()),
            user_id, device_id,
            format!("Split from #{}", short_id(&payload.order_id)),
            order.apply_gst as i64,
            payload.order_id, now
        ],
    )?;
    for item_id in &payload.item_ids {
        tx.execute(
            "UPDATE order_items
             SET order_id = ?1, updated_at = ?2, _synced = 0
             WHERE id = ?3 AND order_id = ?4 AND restaurant_id = ?5 AND deleted_at IS NULL",
            params![new_id, now, item_id, payload.order_id, restaurant_id],
        )?;
    }

    recalculate_order_totals(&tx, &payload.order_id)?;
    recalculate_order_totals(&tx, &new_id)?;
    tx.commit().map_err(PosError::Database)?;
    get_order(conn, &new_id)
}

pub fn refund_order(
    conn: &Connection,
    restaurant_id: &str,
    role: &UserRole,
    payload: &RefundOrderPayload,
) -> Result<Order, PosError> {
    if !matches!(role, UserRole::Admin) {
        return Err(PosError::Auth("Only an admin can refund an order".into()));
    }
    if payload.reason.trim().is_empty() {
        return Err(PosError::Validation("A refund reason is required".into()));
    }
    let order = get_order_for_restaurant(conn, restaurant_id, &payload.order_id)?;
    if order.status != OrderStatus::Completed {
        return Err(PosError::Validation("Only paid orders can be refunded".into()));
    }
    let remaining = order.total_cents - order.refunded_cents;
    let amount = payload.amount_cents.unwrap_or(remaining);
    if remaining <= 0 {
        return Err(PosError::Validation("Order is already fully refunded".into()));
    }
    if amount <= 0 || amount > remaining {
        return Err(PosError::Validation(format!(
            "Refund must be between 1 and {remaining} cents"
        )));
    }

    let now = now_ms();
    conn.execute(
        "UPDATE orders
         SET refunded_cents = refunded_cents + ?1, refunded_at = ?2,
             refund_reason = ?3, updated_at = ?2, _synced = 0
         WHERE id = ?4 AND restaurant_id = ?5",
        params![amount, now, payload.reason, payload.order_id, restaurant_id],
    )?;
    get_order(conn, &payload.order_id)
}

fn short_id(id: &str) -> String {
    id.chars().rev().take(6).collect::<String>().chars().rev().collect::<String>().to_uppercase()
}

fn load_status(conn: &Connection, restaurant_id: &str, order_id: &str) -> Result<OrderStatus, PosError> {
    let raw: String = conn
        .query_row(
            "SELECT status FROM orders
             WHERE id = ?1 AND restaurant_id = ?2 AND deleted_at IS NULL",
            params![order_id, restaurant_id],
            |r| r.get(0),
        )
        .map_err(|e| match e {
            rusqlite::Error::QueryReturnedNoRows =>
                PosError::NotFound(format!("Order {order_id}")),
            other => PosError::Database(other),
        })?;
    OrderStatus::try_from(raw).map_err(PosError::Validation)
}

fn ensure_editable(
    conn: &Connection,
    restaurant_id: &str,
    role: &UserRole,
    order_id: &str,
) -> Result<(), PosError> {
    let status = load_status(conn, restaurant_id, order_id)?;
    if !status.is_editable(role) {
        return Err(PosError::Validation(format!(
            "Order is {}; only OPEN orders can be edited by non-kitchen roles",
            status.as_str()
        )));
    }
    Ok(())
}

/// GST may change until the order is paid, even after it leaves OPEN.
fn ensure_gst_toggleable(
    conn: &Connection,
    restaurant_id: &str,
    role: &UserRole,
    order_id: &str,
) -> Result<(), PosError> {
    let status = load_status(conn, restaurant_id, order_id)?;
    if !status.can_toggle_gst(role) {
        return Err(PosError::Validation(format!(
            "Order is {}; GST cannot be changed after payment or by kitchen users",
            status.as_str()
        )));
    }
    Ok(())
}

/// Recompute exclusively from the immutable line snapshots. Never joins the
/// current product row, so a menu repricing cannot rewrite an old order.
fn recalculate_order_totals(conn: &Connection, order_id: &str) -> Result<(), PosError> {
    let (apply_gst, discount): (bool, i64) = conn
        .query_row(
            "SELECT apply_gst, discount_cents FROM orders WHERE id = ?1",
            params![order_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap_or((true, 0));

    let (subtotal, gross_tax): (i64, i64) = conn.query_row(
        "SELECT
            COALESCE(SUM(quantity * unit_price_cents), 0),
            COALESCE(SUM(CAST(quantity * unit_price_cents * tax_rate_pct / 100.0 AS INTEGER)), 0)
         FROM order_items
         WHERE order_id = ?1 AND deleted_at IS NULL",
        params![order_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;

    // Mirror backend computeTotals: discount reduces the subtotal, and tax is
    // scaled proportionally so a deep discount cannot leave tax above the bill.
    let discount = discount.clamp(0, subtotal);
    let tax = if apply_gst && subtotal > 0 {
        gross_tax * (subtotal - discount) / subtotal
    } else {
        0
    };
    let total = subtotal - discount + tax;

    let now = now_ms();
    conn.execute(
        "UPDATE orders SET subtotal_cents=?1, discount_cents=?2, tax_cents=?3,
                           total_cents=?4, updated_at=?5, _synced=0
         WHERE id = ?6",
        params![subtotal, discount, tax, total, now, order_id],
    )?;
    Ok(())
}

fn map_order(r: &rusqlite::Row<'_>) -> rusqlite::Result<Order> {
    let status_str: String = r.get(5)?;
    let payment_raw: Option<String> = r.get(13)?;
    let payment_method = payment_raw.and_then(|raw| PaymentMethod::try_from(raw).ok());
    Ok(Order {
        id:             r.get(0)?,
        restaurant_id:  r.get(1)?,
        table_id:       r.get(2)?,
        user_id:        r.get(3)?,
        device_id:      r.get(4)?,
        status: OrderStatus::try_from(status_str)
            .map_err(|e| rusqlite::Error::InvalidParameterName(e))?,
        notes:          r.get(6)?,
        apply_gst:      r.get(7)?,
        subtotal_cents: r.get(8)?,
        tax_cents:      r.get(9)?,
        total_cents:    r.get(10)?,
        discount_cents: r.get(11)?,
        discount_reason: r.get(12)?,
        payment_method,
        tendered_cents: r.get(14)?,
        change_cents:   r.get(15)?,
        invoice_number: r.get(16)?,
        refunded_cents: r.get(17)?,
        refunded_at:    r.get(18)?,
        refund_reason:  r.get(19)?,
        parent_order_id: r.get(20)?,
        paid_at:        r.get(21)?,
        created_at:     r.get(22)?,
        updated_at:     r.get(23)?,
        deleted_at:     r.get(24)?,
        synced_at:      r.get(25)?,
        items:          vec![],
    })
}

fn map_item(r: &rusqlite::Row<'_>) -> rusqlite::Result<OrderItem> {
    Ok(OrderItem {
        id:               r.get(0)?,
        restaurant_id:    r.get(1)?,
        order_id:         r.get(2)?,
        product_id:       r.get(3)?,
        device_id:        r.get(4)?,
        quantity:         r.get(5)?,
        unit_price_cents: r.get(6)?,
        product_name:     r.get(7)?,
        tax_rate_pct:     r.get(8)?,
        notes:            r.get(9)?,
        created_at:       r.get(10)?,
        updated_at:       r.get(11)?,
        deleted_at:       r.get(12)?,
        synced_at:        r.get(13)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::run_migrations;
    use rusqlite::Connection;

    fn setup() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        run_migrations(&conn).unwrap();
        let now = now_ms();
        conn.execute(
            "INSERT INTO users
                (id, restaurant_id, name, email, password_hash, role,
                 created_at, updated_at, _synced)
             VALUES ('u1','r1','Admin','admin@test.local','hash','ADMIN',?1,?1,1)",
            params![now],
        ).unwrap();
        for (id, name, price) in [("p1", "Burger", 10_000i64), ("p2", "Fries", 5_000)] {
            conn.execute(
                "INSERT INTO products
                    (id, restaurant_id, name, price_cents, tax_rate_pct,
                     created_at, updated_at, _synced)
                 VALUES (?1,'r1',?2,?3,5.0,?4,?4,1)",
                params![id, name, price, now],
            ).unwrap();
        }
        conn
    }

    fn new_order(conn: &Connection) -> Order {
        create_order(conn, "r1", "u1", "d1", &CreateOrderPayload {
            table_id: None, notes: None,
        }).unwrap()
    }

    #[test]
    fn pay_discount_split_and_refund_round_trip() {
        let conn = setup();
        let staff = UserRole::Staff;
        let admin = UserRole::Admin;

        let order = new_order(&conn);
        let order = add_item(&conn, "r1", &staff, "d1", &AddItemPayload {
            order_id: order.id.clone(), product_id: "p1".into(),
            quantity: 2, notes: None,
        }).unwrap();
        assert_eq!(order.subtotal_cents, 20_000);
        assert_eq!(order.tax_cents, 1_000);
        assert_eq!(order.total_cents, 21_000);

        let order = discount_order(&conn, "r1", &staff, &DiscountOrderPayload {
            order_id: order.id.clone(), discount_cents: 2_000,
            reason: Some("staff meal".into()),
        }).unwrap();
        assert_eq!(order.discount_cents, 2_000);
        assert_eq!(order.tax_cents, 900);
        assert_eq!(order.total_cents, 18_900);

        // Completion is not a generic transition; the generic path must refuse.
        let blocked = update_order_status(&conn, "r1", &staff, &UpdateOrderStatusPayload {
            order_id: order.id.clone(), status: OrderStatus::Completed,
        });
        assert!(blocked.is_err());

        for status in [OrderStatus::SentToKitchen, OrderStatus::Ready] {
            update_order_status(&conn, "r1", &admin, &UpdateOrderStatusPayload {
                order_id: order.id.clone(), status,
            }).unwrap();
        }

        let paid = pay_order(&conn, "r1", &staff, &PayOrderPayload {
            order_id: order.id.clone(),
            payment_method: PaymentMethod::Cash,
            tendered_cents: Some(20_000),
        }).unwrap();
        assert_eq!(paid.status, OrderStatus::Completed);
        assert_eq!(paid.invoice_number.as_deref(), Some("INV-000001"));
        assert_eq!(paid.change_cents, Some(1_100));
        assert_eq!(paid.tendered_cents, Some(20_000));

        // Staff cannot refund; admin can, with a required reason.
        assert!(refund_order(&conn, "r1", &staff, &RefundOrderPayload {
            order_id: paid.id.clone(), amount_cents: Some(5_000),
            reason: "customer complaint".into(),
        }).is_err());
        let refunded = refund_order(&conn, "r1", &admin, &RefundOrderPayload {
            order_id: paid.id.clone(), amount_cents: Some(5_000),
            reason: "customer complaint".into(),
        }).unwrap();
        assert_eq!(refunded.refunded_cents, 5_000);

        // Split one of two lines onto a new bill and re-total both.
        let second = new_order(&conn);
        let second = add_item(&conn, "r1", &staff, "d1", &AddItemPayload {
            order_id: second.id.clone(), product_id: "p1".into(),
            quantity: 1, notes: None,
        }).unwrap();
        let second = add_item(&conn, "r1", &staff, "d1", &AddItemPayload {
            order_id: second.id.clone(), product_id: "p2".into(),
            quantity: 1, notes: None,
        }).unwrap();
        let fries = second.items.iter()
            .find(|i| i.product_id == "p2").unwrap().id.clone();

        let child = split_order(&conn, "r1", &staff, "d1", "u1", &SplitOrderPayload {
            order_id: second.id.clone(), item_ids: vec![fries],
            table_id: None, device_id: None,
        }).unwrap();
        assert_eq!(child.parent_order_id.as_deref(), Some(second.id.as_str()));
        assert_eq!(child.subtotal_cents, 5_000);
        assert_eq!(child.tax_cents, 250);
        assert_eq!(child.total_cents, 5_250);
        let parent = get_order(&conn, &second.id).unwrap();
        assert_eq!(parent.subtotal_cents, 10_000);
        assert_eq!(parent.total_cents, 10_500);
    }

    #[test]
    fn gst_can_toggle_until_payment() {
        let conn = setup();
        let staff = UserRole::Staff;
        let admin = UserRole::Admin;
        let kitchen = UserRole::Kitchen;

        let order = new_order(&conn);
        let order = add_item(&conn, "r1", &staff, "d1", &AddItemPayload {
            order_id: order.id.clone(), product_id: "p1".into(),
            quantity: 1, notes: None,
        }).unwrap();
        assert_eq!(order.tax_cents, 500);

        // Kitchen never handles money, even while the bill is editable.
        assert!(toggle_order_gst(&conn, "r1", &kitchen, &order.id, false).is_err());

        // GST can be removed after SEND and re-applied at READY.
        let order = update_order_status(&conn, "r1", &admin, &UpdateOrderStatusPayload {
            order_id: order.id.clone(), status: OrderStatus::SentToKitchen,
        }).unwrap();
        let order = toggle_order_gst(&conn, "r1", &staff, &order.id, false).unwrap();
        assert!(!order.apply_gst);
        assert_eq!(order.tax_cents, 0);
        assert_eq!(order.total_cents, 10_000);

        let order = update_order_status(&conn, "r1", &admin, &UpdateOrderStatusPayload {
            order_id: order.id.clone(), status: OrderStatus::Ready,
        }).unwrap();
        let order = toggle_order_gst(&conn, "r1", &admin, &order.id, true).unwrap();
        assert!(order.apply_gst);
        assert_eq!(order.tax_cents, 500);

        // It is still legal at DELIVERED, right up to payment.
        let order = update_order_status(&conn, "r1", &staff, &UpdateOrderStatusPayload {
            order_id: order.id.clone(), status: OrderStatus::Delivered,
        }).unwrap();
        let order = toggle_order_gst(&conn, "r1", &staff, &order.id, false).unwrap();
        assert_eq!(order.total_cents, 10_000);

        let paid = pay_order(&conn, "r1", &staff, &PayOrderPayload {
            order_id: order.id.clone(),
            payment_method: PaymentMethod::Cash,
            tendered_cents: Some(10_000),
        }).unwrap();
        assert_eq!(paid.total_cents, 10_000);
        assert_eq!(paid.change_cents, Some(0));

        // The paid record is immutable.
        assert!(toggle_order_gst(&conn, "r1", &admin, &paid.id, true).is_err());
    }
}

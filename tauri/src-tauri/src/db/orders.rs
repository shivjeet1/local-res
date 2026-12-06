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
    AddItemPayload, CreateOrderPayload, Order, OrderItem, OrderStatus, UpdateOrderStatusPayload,
};
use crate::models::user::UserRole;

pub fn get_order(conn: &Connection, id: &str) -> Result<Order, PosError> {
    let mut order = conn.query_row(
        "SELECT id, restaurant_id, table_id, user_id, device_id, status,
                notes, apply_gst, subtotal_cents, tax_cents, total_cents,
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
    ensure_editable(&tx, restaurant_id, role, order_id)?;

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

/// Recompute exclusively from the immutable line snapshots. Never joins the
/// current product row, so a menu repricing cannot rewrite an old order.
fn recalculate_order_totals(conn: &Connection, order_id: &str) -> Result<(), PosError> {
    let apply_gst: bool = conn
        .query_row(
            "SELECT apply_gst FROM orders WHERE id = ?1",
            params![order_id],
            |r| r.get(0),
        )
        .unwrap_or(true);

    let (subtotal, mut tax): (i64, i64) = conn.query_row(
        "SELECT
            COALESCE(SUM(quantity * unit_price_cents), 0),
            COALESCE(SUM(CAST(quantity * unit_price_cents * tax_rate_pct / 100.0 AS INTEGER)), 0)
         FROM order_items
         WHERE order_id = ?1 AND deleted_at IS NULL",
        params![order_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;

    if !apply_gst {
        tax = 0;
    }

    let now = now_ms();
    conn.execute(
        "UPDATE orders SET subtotal_cents=?1, tax_cents=?2, total_cents=?3,
                           updated_at=?4, _synced=0
         WHERE id = ?5",
        params![subtotal, tax, subtotal + tax, now, order_id],
    )?;
    Ok(())
}

fn map_order(r: &rusqlite::Row<'_>) -> rusqlite::Result<Order> {
    let status_str: String = r.get(5)?;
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
        paid_at:        r.get(11)?,
        created_at:     r.get(12)?,
        updated_at:     r.get(13)?,
        deleted_at:     r.get(14)?,
        synced_at:      r.get(15)?,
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

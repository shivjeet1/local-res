// src-tauri/src/db/sync_issues.rs
//
// Dead-letter queue for rows the cloud rejected. Retrying marks the local row
// dirty again; dismissing acknowledges the failure and leaves the row clean so
// the outbox does not loop forever on a permanent validation error.

use rusqlite::{params, Connection};
use crate::db::now_ms;
use crate::error::PosError;
use crate::models::order::SyncRejection;

fn table_for_entity(entity: &str) -> Option<&'static str> {
    match entity {
        "orders"     => Some("orders"),
        "orderItems" => Some("order_items"),
        "products"   => Some("products"),
        _            => None,
    }
}

pub fn list(
    conn: &Connection,
    restaurant_id: &str,
    include_dismissed: bool,
) -> Result<Vec<SyncRejection>, PosError> {
    let sql = if include_dismissed {
        "SELECT id, entity, entity_id, reason, created_at, dismissed_at
         FROM sync_rejections WHERE restaurant_id = ?1 ORDER BY created_at DESC"
    } else {
        "SELECT id, entity, entity_id, reason, created_at, dismissed_at
         FROM sync_rejections
         WHERE restaurant_id = ?1 AND dismissed_at IS NULL
         ORDER BY created_at DESC"
    };
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params![restaurant_id], |r| Ok(SyncRejection {
        id:           r.get(0)?,
        entity:       r.get(1)?,
        entity_id:    r.get(2)?,
        reason:       r.get(3)?,
        created_at:   r.get(4)?,
        dismissed_at: r.get(5)?,
    }))?;
    rows.collect::<Result<Vec<_>, _>>().map_err(PosError::Database)
}

pub fn record(
    conn: &Connection,
    restaurant_id: &str,
    entity: &str,
    entity_id: &str,
    reason: &str,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO sync_rejections
            (restaurant_id, entity, entity_id, reason, created_at, dismissed_at)
         VALUES (?1,?2,?3,?4,?5,NULL)
         ON CONFLICT(restaurant_id, entity, entity_id) DO UPDATE SET
            reason       = excluded.reason,
            created_at   = excluded.created_at,
            dismissed_at = NULL",
        params![restaurant_id, entity, entity_id, reason, now_ms()],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

/// Put the rejected row back in the outbox. Returns NotFound when the id does
/// not belong to this restaurant, so the UI cannot mutate another tenant.
pub fn retry(conn: &Connection, restaurant_id: &str, rejection_id: i64) -> Result<(), PosError> {
    let (entity, entity_id): (String, String) = conn.query_row(
        "SELECT entity, entity_id FROM sync_rejections
         WHERE id = ?1 AND restaurant_id = ?2",
        params![rejection_id, restaurant_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ).map_err(|e| match e {
        rusqlite::Error::QueryReturnedNoRows =>
            PosError::NotFound(format!("Sync rejection {rejection_id}")),
        other => PosError::Database(other),
    })?;

    if let Some(table) = table_for_entity(&entity) {
        let sql = format!(
            "UPDATE {table} SET _synced = 0, updated_at = ?1
             WHERE id = ?2 AND restaurant_id = ?3"
        );
        conn.execute(&sql, params![now_ms(), entity_id, restaurant_id])
            .map_err(PosError::Database)?;
    }
    conn.execute(
        "DELETE FROM sync_rejections WHERE id = ?1 AND restaurant_id = ?2",
        params![rejection_id, restaurant_id],
    ).map_err(PosError::Database)?;
    Ok(())
}

/// Acknowledge the failure without re-sending. The row stays clean.
pub fn dismiss(conn: &Connection, restaurant_id: &str, rejection_id: i64) -> Result<(), PosError> {
    let rows = conn.execute(
        "UPDATE sync_rejections SET dismissed_at = ?1
         WHERE id = ?2 AND restaurant_id = ?3 AND dismissed_at IS NULL",
        params![now_ms(), rejection_id, restaurant_id],
    ).map_err(PosError::Database)?;
    if rows == 0 {
        return Err(PosError::NotFound(format!("Sync rejection {rejection_id}")));
    }
    Ok(())
}

// src-tauri/src/db/mod.rs

pub mod orders;
pub mod products;
pub mod sync_issues;
pub mod tables;
pub mod users;

use r2d2::Pool;
use r2d2_sqlite::SqliteConnectionManager;
use std::path::Path;

pub type DbPool = Pool<SqliteConnectionManager>;

const MIGRATIONS: &[&str] = &[
    include_str!("../../migrations/001_initial.sql"),
    include_str!("../../migrations/002_tables_checkpoint.sql"),
    include_str!("../../migrations/003_add_apply_gst.sql"),
    include_str!("../../migrations/004_sync_integrity.sql"),
    include_str!("../../migrations/005_product_synced_at.sql"),
    include_str!("../../migrations/006_payments_sync_issues.sql"),
];

pub fn init_pool(db_path: &Path) -> Result<DbPool, String> {
    let manager = SqliteConnectionManager::file(db_path)
        .with_init(|conn| {
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 PRAGMA foreign_keys = ON;
                 PRAGMA synchronous   = NORMAL;
                 PRAGMA cache_size    = -8000;",
            )
        });

    let pool = Pool::builder()
        .max_size(4)
        .build(manager)
        .map_err(|e| format!("Pool init failed: {e}"))?;

    // Get a PooledConnection — deref to &Connection via run_migrations
    {
        let conn = pool.get().map_err(|e| e.to_string())?;
        run_migrations(&*conn)?;
    }

    Ok(pool)
}

pub(crate) fn run_migrations(conn: &rusqlite::Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS _migrations (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            applied_at INTEGER NOT NULL
         );",
    ).map_err(|e| e.to_string())?;

    let applied: i64 = conn
        .query_row("SELECT COUNT(*) FROM _migrations", [], |r| r.get(0))
        .unwrap_or(0);

    for (i, sql) in MIGRATIONS.iter().enumerate() {
        if (i as i64) < applied { continue; }
        conn.execute_batch(sql).map_err(|e| format!("Migration {i} failed: {e}"))?;
        conn.execute(
            "INSERT INTO _migrations (applied_at) VALUES (?1)",
            [now_ms()],
        ).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    #[test]
    fn migrations_build_a_sync_ready_schema() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        run_migrations(&conn).unwrap();

        let migrations: i64 = conn
            .query_row("SELECT COUNT(*) FROM _migrations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(migrations, MIGRATIONS.len() as i64);

        conn.execute(
            "INSERT INTO users
                (id, restaurant_id, name, email, password_hash, role,
                 created_at, updated_at, _synced)
             VALUES ('u1','r1','Admin','a@example.com','hash','ADMIN',1,1,1)",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO restaurant_tables
                (id, restaurant_id, label, capacity, created_at, updated_at, _synced)
             VALUES ('t1','r1','T-01',4,1,1,1)",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO products
                (id, restaurant_id, name, price_cents, tax_rate_pct,
                 created_at, updated_at, _synced)
             VALUES ('p1','r1','Tea',10000,5,1,1,1)",
            [],
        ).unwrap();

        // DELIVERED must pass the rebuilt CHECK constraint.
        conn.execute(
            "INSERT INTO orders
                (id, restaurant_id, table_id, user_id, device_id, status,
                 apply_gst, created_at, updated_at, _synced)
             VALUES ('o1','r1','t1','u1','d1','DELIVERED',1,1,1,1)",
            [],
        ).unwrap();

        conn.execute(
            "INSERT INTO order_items
                (id, restaurant_id, order_id, product_id, device_id, quantity,
                 unit_price_cents, product_name, tax_rate_pct,
                 created_at, updated_at, _synced)
             VALUES ('i1','r1','o1','p1','d1',2,10000,'Tea',5,1,1,1)",
            [],
        ).unwrap();

        let (name, rate): (String, f64) = conn.query_row(
            "SELECT product_name, tax_rate_pct FROM order_items WHERE id = 'i1'",
            [], |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        assert_eq!(name, "Tea");
        assert_eq!(rate, 5.0);

        // c005: push bookkeeping exists for products.
        let synced_at: Option<i64> = conn.query_row(
            "SELECT synced_at FROM products WHERE id = 'p1'", [], |r| r.get(0),
        ).unwrap();
        assert_eq!(synced_at, None);

        let cursor: String = conn.query_row(
            "SELECT last_id FROM sync_checkpoints WHERE entity = 'orderItems'",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!(cursor, "");

        let fk_errors: i64 = conn
            .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| r.get(0))
            .unwrap();
        assert_eq!(fk_errors, 0);
    }
}


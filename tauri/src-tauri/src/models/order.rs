// src-tauri/src/models/order.rs

use serde::{Deserialize, Serialize};
use crate::models::user::UserRole;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PaymentMethod {
    Cash,
    Card,
    Upi,
}

impl PaymentMethod {
    pub fn as_str(&self) -> &'static str {
        match self {
            PaymentMethod::Cash => "CASH",
            PaymentMethod::Card => "CARD",
            PaymentMethod::Upi  => "UPI",
        }
    }
}

impl TryFrom<String> for PaymentMethod {
    type Error = String;
    fn try_from(s: String) -> Result<Self, Self::Error> {
        match s.as_str() {
            "CASH" => Ok(PaymentMethod::Cash),
            "CARD" => Ok(PaymentMethod::Card),
            "UPI"  => Ok(PaymentMethod::Upi),
            other  => Err(format!("Unknown payment method: {other}")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum OrderStatus {
    Open,
    SentToKitchen,
    Ready,
    Delivered,
    Completed,
    Voided,
}

impl OrderStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            OrderStatus::Open          => "OPEN",
            OrderStatus::SentToKitchen => "SENT_TO_KITCHEN",
            OrderStatus::Ready         => "READY",
            OrderStatus::Delivered     => "DELIVERED",
            OrderStatus::Completed     => "COMPLETED",
            OrderStatus::Voided        => "VOIDED",
        }
    }
}

impl TryFrom<String> for OrderStatus {
    type Error = String;
    fn try_from(s: String) -> Result<Self, Self::Error> {
        match s.as_str() {
            "OPEN"             => Ok(OrderStatus::Open),
            "SENT_TO_KITCHEN"  => Ok(OrderStatus::SentToKitchen),
            "READY"            => Ok(OrderStatus::Ready),
            "DELIVERED"        => Ok(OrderStatus::Delivered),
            "COMPLETED"        => Ok(OrderStatus::Completed),
            "VOIDED"           => Ok(OrderStatus::Voided),
            other              => Err(format!("Unknown status: {other}")),
        }
    }
}

impl OrderStatus {
    /// Mirrors backend/src/domain/orders.ts. The local terminal must enforce
    /// the same graph so an offline device cannot create an illegal state.
    pub fn can_transition(&self, role: &UserRole, to: &OrderStatus) -> bool {
        if self == to { return true; }

        match (self, to) {
            (OrderStatus::Open, OrderStatus::SentToKitchen) =>
                matches!(role, UserRole::Admin | UserRole::Staff),
            (OrderStatus::Open, OrderStatus::Voided) =>
                matches!(role, UserRole::Admin),

            (OrderStatus::SentToKitchen, OrderStatus::Ready) =>
                matches!(role, UserRole::Admin | UserRole::Kitchen),
            (OrderStatus::SentToKitchen, OrderStatus::Voided) =>
                matches!(role, UserRole::Admin),

            (OrderStatus::Ready, OrderStatus::Delivered) |
            (OrderStatus::Ready, OrderStatus::Completed) =>
                matches!(role, UserRole::Admin | UserRole::Staff),
            (OrderStatus::Ready, OrderStatus::Voided) =>
                matches!(role, UserRole::Admin),

            (OrderStatus::Delivered, OrderStatus::Completed) =>
                matches!(role, UserRole::Admin | UserRole::Staff),
            (OrderStatus::Delivered, OrderStatus::Voided) =>
                matches!(role, UserRole::Admin),

            _ => false,
        }
    }

    pub fn is_editable(&self, role: &UserRole) -> bool {
        !matches!(role, UserRole::Kitchen) && self == &OrderStatus::Open
    }

    /// GST is a billing decision that may change until payment, even after the
    /// order leaves OPEN. It is never legal on a terminal order or from the
    /// kitchen role.
    pub fn can_toggle_gst(&self, role: &UserRole) -> bool {
        !matches!(role, UserRole::Kitchen) && !self.is_terminal()
    }

    pub fn is_terminal(&self) -> bool {
        matches!(self, OrderStatus::Completed | OrderStatus::Voided)
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Order {
    pub id:             String,
    pub restaurant_id:  String,
    pub table_id:       Option<String>,
    pub user_id:        String,
    pub device_id:      String,
    pub status:         OrderStatus,
    pub notes:          Option<String>,
    pub apply_gst:      bool,
    pub subtotal_cents: i64,
    pub tax_cents:      i64,
    pub total_cents:    i64,
    pub discount_cents: i64,
    pub discount_reason: Option<String>,
    pub payment_method: Option<PaymentMethod>,
    pub tendered_cents: Option<i64>,
    pub change_cents:   Option<i64>,
    pub invoice_number: Option<String>,
    pub refunded_cents: i64,
    pub refunded_at:    Option<i64>,
    pub refund_reason:  Option<String>,
    pub parent_order_id: Option<String>,
    pub paid_at:        Option<i64>,
    pub created_at:     i64,
    pub updated_at:     i64,
    pub deleted_at:     Option<i64>,
    pub synced_at:      Option<i64>,
    pub items:          Vec<OrderItem>,   // always eagerly loaded
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderItem {
    pub id:               String,
    pub restaurant_id:    String,
    pub order_id:         String,
    pub product_id:       String,
    pub device_id:        String,
    pub quantity:         i32,
    pub unit_price_cents: i64,
    pub product_name:     String,
    pub tax_rate_pct:     f64,
    pub notes:            Option<String>,
    pub created_at:       i64,
    pub updated_at:       i64,
    pub deleted_at:       Option<i64>,
    pub synced_at:        Option<i64>,
}

// ---- Inbound payloads ----

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateOrderPayload {
    pub table_id: Option<String>,
    pub notes:    Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddItemPayload {
    pub order_id:   String,
    pub product_id: String,
    pub quantity:   i32,
    pub notes:      Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOrderStatusPayload {
    pub order_id: String,
    pub status:   OrderStatus,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOrderItemPayload {
    pub order_id: String,
    pub item_id:  String,
    pub quantity: i32,
    pub notes:    Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOrderNotesPayload {
    pub order_id: String,
    pub notes:    Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PayOrderPayload {
    pub order_id:       String,
    pub payment_method: PaymentMethod,
    pub tendered_cents: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscountOrderPayload {
    pub order_id:       String,
    pub discount_cents: i64,
    pub reason:         Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitOrderPayload {
    pub order_id:  String,
    pub item_ids:  Vec<String>,
    pub table_id:  Option<String>,
    pub device_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefundOrderPayload {
    pub order_id:     String,
    pub amount_cents: Option<i64>,
    pub reason:       String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRejection {
    pub id:           i64,
    pub entity:       String,
    pub entity_id:    String,
    pub reason:       String,
    pub created_at:   i64,
    pub dismissed_at: Option<i64>,
}

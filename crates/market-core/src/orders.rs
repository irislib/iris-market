//! Private orders carried inside authenticated Iris Chat kind-14 messages.
//! The caller commits this book and the ratchet checkpoint in one encrypted
//! transaction. A relay acknowledgement is delivery to a relay, never payment.

mod device_sync;
mod handoff;
pub(crate) mod pickup_receipt;
pub use handoff::{HandoffAction, HandoffKind, HandoffView, RecipientHandoff};
pub use pickup_receipt::{PickupReceiptRole, PickupReceiptView, PreviousPickupReceipt};

use std::collections::{BTreeMap, BTreeSet};

use nostr::{JsonUtil, PublicKey, UnsignedEvent};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

pub const ORDER_TAG: &str = "iris-market-order";
pub const LOCATION_TTL: u64 = 120;
/// The stop a seller's delivery goes to when the order has no route of its own: the buyer's address.
pub const DELIVER_TO: &str = "deliver-to";
const MAX_ORDERS: usize = 256;
const PENDING_TTL: u64 = 7 * 86_400;
const MAX_JOBS: usize = 512;
type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum OrderStatus {
    Requested,
    Accepted,
    InTransit,
    Delivered,
    Cancelled,
}
impl OrderStatus {
    pub(crate) fn terminal(&self) -> bool {
        matches!(self, Self::Delivered | Self::Cancelled)
    }
    fn rank(&self) -> u8 {
        match self {
            Self::Requested => 0,
            Self::Accepted => 1,
            Self::InTransit => 2,
            Self::Delivered => 3,
            Self::Cancelled => 4,
        }
    }
    fn label(&self) -> &'static str {
        match self {
            Self::Requested => "requested",
            Self::Accepted => "accepted",
            Self::InTransit => "in-transit",
            Self::Delivered => "delivered",
            Self::Cancelled => "cancelled",
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Default)]
#[serde(rename_all = "lowercase")]
pub enum StopStatus {
    #[default]
    Pending,
    Arrived,
    Completed,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ShipmentStop {
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub address: String,
    #[serde(default)]
    pub status: StopStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordinates: Option<[f64; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub courier_pubkey: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ShipmentLocation {
    pub coordinates: [f64; 2],
    pub at: u64,
    pub courier_pubkey: String,
    pub stop_id: String,
    /// Where the buyer lives, when their own address has no map point but the seller found it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination: Option<[f64; 2]>,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Shipment {
    pub stops: Vec<ShipmentStop>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tracking_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eta: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<ShipmentLocation>,
}
/// The most listings one order holds.
pub const MAX_ITEMS: usize = 20;
/// An order photo is a plain public HTTPS address, as listings publish.
fn order_image(url: &str) -> bool {
    if url.len() > 2048 || url.chars().any(char::is_control) || url.contains('\\') {
        return false;
    }
    url::Url::parse(url).is_ok_and(|parsed| {
        parsed.scheme() == "https"
            && parsed.host_str().is_some()
            && parsed.username().is_empty()
            && parsed.password().is_none()
    })
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct OrderItem {
    pub id: String,
    pub title: String,
    pub price: String,
    pub currency: String,
    pub quantity: u16,
    /// The exact signed listing revision ordered; `id` stays the replaceable address.
    #[serde(default, rename = "eventId", skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
    /// The listing's public photo when ordered, so the order keeps a picture after edits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PaymentStatus {
    Requested,
    Received,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct OrderPayment {
    pub mint: String,
    pub amount: String,
    pub unit: String,
    pub status: PaymentStatus,
    /// Messages whose payment the seller says never reached them, so the buyer pays again.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing: Vec<String>,
}
const MAX_MISSING: usize = 20;
const MAX_TOOK_BACK: usize = 20;
/// Payment messages whose sender took the money back. Each side speaks only for what it sent itself.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct TookBack {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub buyer: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub seller: Vec<String>,
}
impl TookBack {
    fn is_empty(&self) -> bool {
        self.buyer.is_empty() && self.seller.is_empty()
    }
    fn valid(&self) -> bool {
        [&self.buyer, &self.seller]
            .iter()
            .all(|ids| ids.len() <= MAX_TOOK_BACK && ids.iter().all(|id| hex(id)))
    }
    /// Taking money back can't be undone, so what any device knows about it stays.
    fn add(&mut self, buyer: bool, ids: &[String]) {
        let known = if buyer {
            &mut self.buyer
        } else {
            &mut self.seller
        };
        for id in ids {
            if !known.contains(id) {
                known.push(id.clone());
            }
        }
        known.drain(..known.len().saturating_sub(MAX_TOOK_BACK));
    }
}
/// Mints keep a small fee from each payment, so somebody who has only the money they were paid
/// cannot send all of it back. This much is still the whole refund.
pub fn least_refund(amount: u64) -> u64 {
    amount
        .saturating_sub(amount.div_ceil(50).clamp(12, 200))
        .max(1)
}

impl OrderPayment {
    /// The sent money is what was asked for: the same mint and unit, and at least the amount.
    pub fn is_met_by(&self, paid: &crate::messaging::CashuPayment) -> bool {
        paid.mint == self.mint
            && paid.unit == self.unit
            && matches!((paid.amount.parse::<u64>(), self.amount.parse::<u64>()), (Ok(paid), Ok(due)) if paid >= due)
    }
    /// What is sent back covers it, apart from payment fees.
    pub fn is_returned_by(&self, paid: &crate::messaging::CashuPayment) -> bool {
        let least = self.amount.parse().map(least_refund).unwrap_or(u64::MAX);
        OrderPayment {
            amount: least.to_string(),
            ..self.clone()
        }
        .is_met_by(paid)
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct DeliveryPlace {
    pub label: String,
    pub address: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordinates: Option<[f64; 2]>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Collection {
    pub merchant: String,
    pub reference: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct DeliveryRequest {
    pub pickup: DeliveryPlace,
    pub destination: DeliveryPlace,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection: Option<Collection>,
    /// How many people ride. None for a parcel, and when an older app made the booking.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passengers: Option<u16>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PickupAuthorization {
    pub courier_pubkey: String,
    pub reference: String,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OrderEscrow {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escrow_trade_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escrow_provider: Option<String>,
}
impl OrderEscrow {
    fn validate(&self, buyer: &str, seller: &str) -> Result<()> {
        match (&self.escrow_trade_id, &self.escrow_provider) {
            (None, None) => Ok(()),
            (Some(trade), Some(provider))
                if hex(trade) && hex(provider) && provider != buyer && provider != seller =>
            {
                Ok(())
            }
            _ => Err("Choose a valid escrow invitation and an independent provider".into()),
        }
    }
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Fulfillment {
    MerchantDelivery,
    Pickup,
    BuyerCourier,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Order {
    /// Where the seller brings the order. Only the buyer and the seller see it here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deliver_to: Option<DeliveryPlace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipient_handoff: Option<RecipientHandoff>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fulfillment: Option<Fulfillment>,
    /// What the seller charges to bring it, as their listing said when this was ordered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_cost: Option<crate::delivery_cost::DeliveryCost>,
    #[serde(flatten)]
    pub escrow: OrderEscrow,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payment: Option<OrderPayment>,
    #[serde(default, skip_serializing_if = "TookBack::is_empty")]
    pub took_back: TookBack,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_request: Option<DeliveryRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pickup_authorization: Option<PickupAuthorization>,
    pub id: String,
    pub buyer: String,
    pub seller: String,
    pub items: Vec<OrderItem>,
    #[serde(default)]
    pub note: String,
    pub status: OrderStatus,
    pub created_at: u64,
    pub updated_at: u64,
    pub shipment: Shipment,
    #[serde(default)]
    pub route_id: String,
}
impl Order {
    /// Everything there is to pay for: each item and the delivery, as price, currency and count.
    pub fn lines(&self) -> impl Iterator<Item = (&str, &str, u16)> {
        let items = self.items.iter();
        items
            .map(|item| (item.price.as_str(), item.currency.as_str(), item.quantity))
            .chain(
                self.delivery_cost
                    .iter()
                    .map(|cost| (cost.price.as_str(), cost.currency.as_str(), 1)),
            )
    }
    /// Whether the person who sent this message said that they took its money back.
    pub(crate) fn took_back(&self, message: &str, from_buyer: bool) -> bool {
        let told = if from_buyer {
            &self.took_back.buyer
        } else {
            &self.took_back.seller
        };
        told.iter().any(|id| id == message)
    }
    /// The seller has confirmed that this money arrived.
    pub(crate) fn has_received(&self, paid: &crate::messaging::CashuPayment) -> bool {
        self.payment.as_ref().is_some_and(|due| {
            due.status == PaymentStatus::Received
                && (&due.mint, &due.unit, &due.amount) == (&paid.mint, &paid.unit, &paid.amount)
        })
    }
    /// Whoever goes on to another stop is still where they just were.
    fn go_onward(&mut self) {
        let Some(here) = &mut self.shipment.location else {
            return;
        };
        let (stops, driver) = (&self.shipment.stops, &here.courier_pubkey);
        let own = driver == &self.seller;
        let open = |stop: &&ShipmentStop| stop.status != StopStatus::Completed;
        if own && here.stop_id == DELIVER_TO
            || stops.iter().filter(open).any(|s| s.id == here.stop_id)
        {
            return;
        }
        let theirs = |s: &&ShipmentStop| own || s.courier_pubkey.as_ref() == Some(driver);
        match stops.iter().filter(open).find(theirs) {
            Some(next) => here.stop_id = next.id.clone(),
            None => self.shipment.location = None,
        }
    }

    fn delivery_organizer(&self) -> Option<&str> {
        match self.fulfillment {
            Some(Fulfillment::MerchantDelivery) => Some(&self.seller),
            Some(Fulfillment::Pickup) => None,
            Some(Fulfillment::BuyerCourier) | None => Some(&self.buyer),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderView {
    /// Payments that were started here and never reached the other person, whose money can come back.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unsent: Vec<UnsentPayment>,
    #[serde(skip)]
    pub cut_off: Option<crate::order_next_step::Unsent>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub previous_pickup_receipts: Vec<PreviousPickupReceipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pickup_receipt_role: Option<PickupReceiptRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pickup_receipt: Option<PickupReceiptView>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub handoffs: Vec<HandoffView>,
    /// What this person does or waits for next.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_step: Option<crate::order_next_step::NextStep>,
    /// The buttons this person has now, the most useful first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<crate::order_next_step::Action>,
    /// Protected money is not locked or not checked yet, or is disputed or returned: hand nothing over.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub held: bool,
    /// What the two of them agreed to lock, when the order itself names no price.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protected_pay: Option<ProtectedPay>,
    /// The message with the money this person can collect or take back now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub money_message: Option<String>,
    /// How often this person took back money they sent for this order. Paying again is then a new payment.
    #[serde(default)]
    pub taken_back: usize,
    /// What was sent back for a cancelled order, which may be a little less because of fees.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refunded: Option<String>,
    /// The heading above the amount of a direct payment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payment_title: Option<String>,
    /// What to ask before cancelling an order that was paid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_question: Option<crate::order_next_step::NextStep>,
    /// What to ask before finishing a delivery or a trip that somebody else carries out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finish_question: Option<crate::order_next_step::NextStep>,
    /// What to ask before archiving an order while money is still owed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_question: Option<crate::order_next_step::NextStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pickup_code: Option<String>,
    /// Where to find a code that this device cannot make.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_order_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_order_id: Option<String>,
    /// The cancelled delivery of this order whose courier still has this person's money.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub courier_owes: Option<String>,
    /// Another of this person's devices has taken part in this order.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub other_device: bool,
    /// Who cancelled the order or turned it down.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancelled_by: Option<String>,
    /// The seller said no before accepting it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub declined: bool,
    /// It was on its way when it was cancelled.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub left: bool,
    /// It had left with a courier who then cancelled, and nobody else has it since.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stranded: bool,
    /// Somebody else than the buyer said that it has arrived.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reported: bool,
    /// What the order comes to in sats, when the seller asks for more than that.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agreed_sats: Option<u64>,
    /// The same, when the seller asks for less. The rest is not owed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub whole_sats: Option<u64>,
    #[serde(
        default,
        rename = "display_delivery",
        skip_serializing_if = "Option::is_none"
    )]
    pub display_delivery: Option<crate::rates::DisplayPrice>,
    #[serde(
        default,
        rename = "display_price",
        skip_serializing_if = "Option::is_none"
    )]
    pub display_price: Option<crate::rates::DisplayPrice>,
    /// The agreed total in sats at today's rate, to suggest when asking for payment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask_sats: Option<u64>,
    /// A proxied thumbnail of the ordered item, for order lists.
    #[serde(
        default,
        rename = "display_image",
        skip_serializing_if = "Option::is_none"
    )]
    pub display_image: Option<String>,
    #[serde(flatten)]
    pub order: Order,
    pub archived: bool,
    pub role: Option<String>,
    pub sync: String,
    pub location_fresh: bool,
    /// The delivery while it is under way, for the map and the estimate above it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live: Option<crate::live_delivery::Live>,
    /// The stop to name when this person shares their own live location.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_to: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ProtectedPay {
    pub mint: String,
    pub sats: u64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Envelope {
    pub v: u8,
    pub id: String,
    pub op_id: String,
    pub seq: u64,
    pub at: u64,
    pub action: String,
    pub payload: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<Order>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_id: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Record {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    closed_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cancelled_by: Option<String>,
    /// Turned down before it was accepted.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    declined: bool,
    /// Cancelled when it was already on its way.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    left: bool,
    /// It had left with a courier who then cancelled, and nobody else has it since.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    stranded: bool,
    /// Delivered, as somebody else than the buyer said.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    reported: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    previous_pickups: Vec<pickup_receipt::Saved>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pickup_receipt: Option<pickup_receipt::Saved>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    checked_handoffs: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_order_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    delivery_order_id: Option<String>,
    order: Order,
    clocks: BTreeMap<String, u64>,
    archived: bool,
}
impl Record {
    /// The order moves on, so a parcel that was left behind is on its way again or no longer needed.
    fn set_moving(&mut self, status: OrderStatus) {
        self.stranded &= matches!(status, OrderStatus::Accepted | OrderStatus::Cancelled);
        self.order.status = status;
    }
    /// Books a courier, or nobody. A parcel is not on its way while the one who carried it has
    /// dropped out, so everybody goes back to handing it over; `stranded` keeps in mind that it
    /// may still be out there.
    fn assign_courier(&mut self, next: Option<PickupAuthorization>) {
        let reference = next.as_ref().map(|next| &next.reference);
        if let Some(had) = &self.order.pickup_authorization
            && Some(&had.reference) != reference
        {
            let moving = self.order.status == OrderStatus::InTransit;
            self.stranded = moving || self.collected_by(&had.reference);
            if moving {
                self.order.status = OrderStatus::Accepted;
                self.order.shipment.location = None;
            }
        }
        self.stranded &= next.is_none();
        self.order.pickup_authorization = next;
    }
}
/// The seller handed it to a courier whom the buyer no longer has, before they heard that.
fn left_with_former(order: &Order, seen: &Order) -> bool {
    order.fulfillment == Some(Fulfillment::BuyerCourier)
        && seen.pickup_authorization.as_ref().is_some_and(|former| {
            order
                .pickup_authorization
                .as_ref()
                .map(|now| &now.reference)
                != Some(&former.reference)
        })
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Job {
    pub id: String,
    pub order_id: String,
    pub recipient: String,
    pub rumor: UnsignedEvent,
    pub action: String,
    pub handed: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Pending {
    event: Envelope,
    sender: String,
    device: String,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct OrderBook {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pending_pickups: Vec<pickup_receipt::PendingPickup>,
    #[serde(default)]
    ephemeral: Vec<Ephemeral>,
    #[serde(skip)]
    developer_mint: Option<String>,
    records: BTreeMap<String, Record>,
    pub(crate) jobs: Vec<Job>,
    #[serde(default)]
    blocked: BTreeSet<String>,
    #[serde(default)]
    pending: Vec<Pending>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    unsent: Vec<UnsentPayment>,
    /// Those that are on their way at this moment, by the wallet's name for them. A restart forgets this.
    #[serde(skip)]
    moving: BTreeSet<String>,
}

/// A payment for an order that was started on this device and has not reached the other person. The money itself
/// stays in the wallet.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnsentPayment {
    /// The wallet's name for it.
    pub request_id: String,
    pub order_id: String,
    pub mint: String,
    pub amount: String,
    /// The seller of a cancelled order sends the money back.
    #[serde(default)]
    pub returning: bool,
}
const MOST_UNSENT: usize = 64;

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Ephemeral {
    id: String,
    order_id: String,
    op_id: String,
    expires_at: u64,
}

fn local_mint(value: &str) -> Result<String> {
    let url = url::Url::parse(value).map_err(|_| "Invalid local test mint")?;
    require(
        url.scheme() == "http"
            && url.host_str() == Some("127.0.0.1")
            && url.port().is_some()
            && url.path() == "/"
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "Invalid local test mint",
    )?;
    Ok(url.as_str().trim_end_matches('/').to_owned())
}
fn payment(mut value: OrderPayment, developer_mint: Option<&str>) -> Result<OrderPayment> {
    require(
        value.unit == "sat"
            && !value.amount.is_empty()
            && value.amount.len() <= 13
            && value.amount.bytes().all(|b| b.is_ascii_digit()),
        "Invalid payment",
    )?;
    let amount = value
        .amount
        .parse::<u64>()
        .map_err(|_| "Invalid payment amount")?;
    require(
        (1..=1_000_000_000_000).contains(&amount),
        "Invalid payment amount",
    )?;
    let url = url::Url::parse(&value.mint).map_err(|_| "Invalid payment mint")?;
    let mint = url
        .as_str()
        .strip_suffix('/')
        .unwrap_or(url.as_str())
        .to_owned();
    let permitted_local = developer_mint
        .is_some_and(|expected| local_mint(expected).is_ok_and(|expected| expected == mint));
    require(
        text(&value.mint, 2048, false)
            && (url.scheme() == "https" || permitted_local)
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "Use a secure payment mint",
    )?;
    require(
        value.missing.len() <= MAX_MISSING && value.missing.iter().all(|id| hex(id)),
        "Invalid payment",
    )?;
    if value.status == PaymentStatus::Received {
        value.missing.clear();
    }
    value.mint = mint;
    value.amount = amount.to_string();
    Ok(value)
}
fn message_ids(value: Value) -> Result<Vec<String>> {
    let ids: Vec<String> = parse(value)?;
    require(
        (1..=MAX_TOOK_BACK).contains(&ids.len()) && ids.iter().all(|id| hex(id)),
        "Invalid payment messages",
    )?;
    Ok(ids)
}
fn delivery_place(value: &DeliveryPlace) -> Result<()> {
    require(
        text(&value.label, 120, true)
            && text(&value.address, 500, false)
            && value.coordinates.is_none_or(coordinates),
        "Invalid delivery place",
    )
}
fn delivery_request(value: &DeliveryRequest) -> Result<()> {
    delivery_place(&value.pickup)?;
    delivery_place(&value.destination)?;
    if let Some(collection) = &value.collection {
        require(
            hex(&collection.merchant) && text(&collection.reference, 80, false),
            "Invalid collection reference",
        )?;
    }
    require(
        value
            .passengers
            .is_none_or(|count| (1..=99).contains(&count) && value.collection.is_none()),
        "Choose between 1 and 99 people",
    )
}
/// Older apps leave out how many people ride when they send the booking back.
fn same_trip(a: Option<&DeliveryRequest>, b: Option<&DeliveryRequest>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => {
            a.pickup == b.pickup
                && a.destination == b.destination
                && a.collection == b.collection
                && (b.passengers.is_none() || a.passengers == b.passengers)
        }
        (a, b) => a.is_none() && b.is_none(),
    }
}
fn pickup_authorization(value: &PickupAuthorization) -> Result<()> {
    require(
        hex(&value.courier_pubkey) && text(&value.reference, 80, false),
        "Invalid pickup authorization",
    )
}

/// Same explicit service tags as the web and native transport browsers.
fn transport_modes(tags: &[String]) -> (bool, bool) {
    use unicode_normalization::UnicodeNormalization;
    let (mut parcel, mut passenger, mut courier) = (false, false, false);
    for tag in tags.iter().take(64) {
        match tag
            .nfkc()
            .collect::<String>()
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "parcel" | "parcels" | "delivery" | "deliveries" => parcel = true,
            "passenger" | "passengers" | "ride" | "rides" => passenger = true,
            "courier" => courier = true,
            _ => {}
        }
    }
    (parcel || (courier && !passenger), passenger)
}

/// Whoever offers this drives people, never a parcel alone.
pub(crate) fn only_people(listing: &crate::Listing) -> bool {
    transport_modes(&listing.tags) == (false, true)
}

const RIDE_WORDS: &str = "ride rides taxi lift driver";
const DELIVERY_WORDS: &str = "courier couriers delivery deliveries parcel";

/// What people type when they look for a ride or a courier, whatever the listing calls itself.
pub(crate) fn transport_words(tags: &[String]) -> String {
    let (parcel, passenger) = transport_modes(tags);
    [(passenger, RIDE_WORDS), (parcel, DELIVERY_WORDS)]
        .into_iter()
        .filter_map(|(offered, words)| offered.then_some(words))
        .collect::<Vec<_>>()
        .join(" ")
}

/// The tag to ask servers for when somebody types one of those words.
pub(crate) fn transport_search_tag(word: &str) -> Option<&'static str> {
    [("passenger", RIDE_WORDS), ("parcel", DELIVERY_WORDS)]
        .into_iter()
        .find_map(|(tag, words)| words.split(' ').any(|known| known == word).then_some(tag))
}

/// Someone offers rides or deliveries here, not goods.
pub(crate) fn is_transport(listing: &crate::model::Listing) -> bool {
    listing.category.trim().eq_ignore_ascii_case("transport")
        || transport_modes(&listing.tags) != (false, false)
}

fn goods_checkout(listing: &crate::model::Listing) -> bool {
    let category = listing.category.trim().to_ascii_lowercase();
    listing.side == "offer"
        && listing.external_order.is_none()
        && !is_transport(listing)
        && (matches!(listing.escrow, Some(crate::escrow::Offer::Goods))
            || !matches!(
                category.as_str(),
                "service" | "services" | "work" | "digital"
            ))
}

fn require(condition: bool, message: &str) -> Result<()> {
    if condition {
        Ok(())
    } else {
        Err(message.into())
    }
}
fn text(value: &str, max: usize, empty: bool) -> bool {
    value.chars().count() <= max && (empty || !value.trim().is_empty())
}
fn hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
fn uuid(value: &str) -> bool {
    Uuid::parse_str(value).is_ok_and(|id| id.to_string() == value)
}
fn coordinates(value: [f64; 2]) -> bool {
    value[0].is_finite() && value[1].is_finite() && value[0].abs() <= 180. && value[1].abs() <= 90.
}
fn parse<T: for<'a> Deserialize<'a>>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|_| "Invalid order update".into())
}
fn wire_shipment(mut value: Shipment) -> Result<Shipment> {
    require(value.stops.len() <= 12, "Use up to 12 delivery stops")?;
    let mut ids = BTreeSet::new();
    for stop in &value.stops {
        require(
            text(&stop.id, 80, false)
                && ids.insert(stop.id.clone())
                && text(&stop.label, 120, true)
                && text(&stop.address, 500, true),
            "Invalid delivery stop",
        )?;
        require(
            stop.coordinates.is_none_or(coordinates)
                && stop.courier_pubkey.as_deref().is_none_or(hex),
            "Invalid delivery location or courier",
        )?;
    }
    if let Some(link) = &mut value.tracking_url {
        let url = url::Url::parse(link).map_err(|_| "Use a secure tracking link")?;
        require(
            link.len() <= 2048
                && url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none(),
            "Use a secure tracking link",
        )?;
        *link = url.to_string();
    }
    require(
        value.eta.is_none_or(|eta| eta <= 9_007_199_254_740_991),
        "Invalid delivery time",
    )?;
    value.location = None; // Snapshots and routes never carry position history.
    Ok(value)
}
/// An order line for an available selling listing, pinned to its signed revision.
fn order_item(listing: &crate::model::Listing, quantity: u16, now: u64) -> Result<OrderItem> {
    require(
        listing.external_order.is_none(),
        "This public quote cannot be purchased through Iris",
    )?;
    require(
        !matches!(
            listing.escrow,
            Some(crate::escrow::Offer::BitcoinFiat { .. })
        ),
        "Use a private escrow proposal for bitcoin offers",
    )?;
    require(
        listing.side == "offer"
            && listing.status != "sold"
            && listing.expires_at.is_none_or(|at| at > now),
        "Choose an available selling listing",
    )?;
    Ok(OrderItem {
        id: listing.id.clone(),
        title: listing.title.clone(),
        price: listing.price.clone(),
        currency: listing.currency.clone(),
        quantity,
        event_id: Some(listing.event_id.clone())
            .filter(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())),
        image: listing.image_url.clone().filter(|url| order_image(url)),
    })
}
fn snapshot_with_mint(mut value: Order, developer_mint: Option<&str>) -> Result<Order> {
    value.escrow.validate(&value.buyer, &value.seller)?;
    require(value.took_back.valid(), "Invalid payment messages")?;
    if let Some(handoff) = &value.recipient_handoff {
        handoff.validate()?;
        require(
            (value.fulfillment.is_some()
                || value
                    .delivery_request
                    .as_ref()
                    .is_some_and(|r| r.collection.is_some()))
                && handoff.key != value.buyer
                && handoff.key != value.seller,
            "Invalid private recipient handoff",
        )?;
    }
    if let Some(place) = &value.deliver_to {
        require(
            value.fulfillment == Some(Fulfillment::MerchantDelivery),
            "Only an order the seller delivers has a delivery address",
        )?;
        delivery_place(place)?;
    }
    if let Some(cost) = &value.delivery_cost {
        require(
            value.fulfillment == Some(Fulfillment::MerchantDelivery) && cost.valid(),
            "Only an order the seller delivers has a delivery cost",
        )?;
    }
    require(
        value.escrow.escrow_trade_id.is_none() || value.payment.is_none(),
        "Use the escrow agreement for this payment",
    )?;
    value.payment = value
        .payment
        .map(|value| payment(value, developer_mint))
        .transpose()?;
    if let Some(request) = &value.delivery_request {
        require(
            value.fulfillment.is_none(),
            "A transport order already has a requested route",
        )?;
        delivery_request(request)?;
    }
    if let Some(pickup) = &value.pickup_authorization {
        pickup_authorization(pickup)?;
        require(
            pickup.courier_pubkey != value.buyer && pickup.courier_pubkey != value.seller,
            "Choose an independent delivery service",
        )?;
    }
    require(
        hex(&value.buyer)
            && hex(&value.seller)
            && value.buyer != value.seller
            && value
                .id
                .strip_prefix(&format!("{}:", value.buyer))
                .is_some_and(uuid),
        "Invalid order identity",
    )?;
    // One seller per order; a basket can hold several of their listings. Escrow covers one listing.
    require(
        (1..=MAX_ITEMS).contains(&value.items.len()),
        "Order between 1 and 20 listings",
    )?;
    require(
        value.escrow.escrow_trade_id.is_none() || value.items.len() == 1,
        "Escrow covers one listing per order",
    )?;
    require(
        value
            .items
            .iter()
            .map(|item| &item.id)
            .collect::<std::collections::HashSet<_>>()
            .len()
            == value.items.len(),
        "Each listing appears once per order",
    )?;
    for item in &mut value.items {
        item.currency.make_ascii_uppercase();
        let valid_price = item.price.is_empty()
            || (item.price.len() <= 24
                && item
                    .price
                    .bytes()
                    .all(|b| b.is_ascii_digit() || b"+.eE-".contains(&b))
                && !item.price.starts_with('-')
                && item
                    .price
                    .parse::<f64>()
                    .is_ok_and(|p| p.is_finite() && p >= 0.));
        require(
            (1..=999).contains(&item.quantity)
                && item.image.as_deref().is_none_or(order_image)
                && item.event_id.as_ref().is_none_or(|id| {
                    id.len() == 64
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                })
                && valid_price
                && (3..=12).contains(&item.currency.len())
                && item.currency.bytes().all(|c| c.is_ascii_uppercase())
                && item.id.starts_with(&format!("{}:", value.seller))
                && text(&item.id, 240, false)
                && text(&item.title, 160, false),
            "Invalid order item",
        )?;
    }
    require(
        text(&value.note, 2000, true)
            && value.updated_at >= value.created_at
            && value.updated_at <= 9_007_199_254_740_991
            && text(&value.route_id, 36, true),
        "Invalid order state",
    )?;
    value.shipment = wire_shipment(value.shipment)?;
    Ok(value)
}
fn delivery_cost<'a>(
    fulfillment: Option<Fulfillment>,
    listings: impl IntoIterator<Item = &'a crate::model::Listing>,
) -> Option<crate::delivery_cost::DeliveryCost> {
    (fulfillment == Some(Fulfillment::MerchantDelivery))
        .then(|| crate::delivery_cost::DeliveryCost::of(listings))
        .flatten()
}
fn immutable(a: &Order, b: &Order) -> bool {
    a.id == b.id
        && a.buyer == b.buyer
        && a.seller == b.seller
        && a.items == b.items
        && a.escrow == b.escrow
        && a.note == b.note
        && a.created_at == b.created_at
        && same_trip(a.delivery_request.as_ref(), b.delivery_request.as_ref())
        && (b.recipient_handoff.is_none() || a.recipient_handoff == b.recipient_handoff)
        // An older client can omit this field from its echo of the initial request.
        && (b.fulfillment.is_none() || a.fulfillment == b.fulfillment)
        && (b.delivery_cost.is_none() || a.delivery_cost == b.delivery_cost)
}
fn role(order: &Order, owner: &str) -> Option<&'static str> {
    if order.buyer == owner {
        Some("buyer")
    } else if order.seller == owner {
        Some("seller")
    } else if order
        .shipment
        .stops
        .iter()
        .any(|stop| stop.courier_pubkey.as_deref() == Some(owner))
    {
        Some("courier")
    } else {
        None
    }
}
fn recipients(order: &Order) -> BTreeSet<String> {
    [order.buyer.clone(), order.seller.clone()]
        .into_iter()
        .chain(
            order
                .shipment
                .stops
                .iter()
                .filter_map(|stop| stop.courier_pubkey.clone()),
        )
        .collect()
}
fn apply_with_mint(
    previous: Option<&Record>,
    event: &Envelope,
    sender: &str,
    device: &str,
    owner: &str,
    now: u64,
    developer_mint: Option<&str>,
) -> Result<(Record, bool)> {
    let snapshot = |value| snapshot_with_mint(value, developer_mint);
    require(
        hex(sender)
            && hex(device)
            && hex(owner)
            && event.v == 1
            && uuid(&event.op_id)
            && (1..=1_000_000_000).contains(&event.seq)
            && event.at <= now.saturating_add(300),
        "Invalid order update",
    )?;
    let mut record = if let Some(record) = previous {
        record.clone()
    } else {
        let order = if event.action == "request" {
            let order = snapshot(parse(event.payload.clone())?)?;
            require(
                order.id == event.id
                    && order.buyer == sender
                    && (owner == order.buyer || owner == order.seller)
                    && order.status == OrderStatus::Requested
                    && order.shipment.stops.is_empty()
                    && order.shipment.tracking_url.is_none()
                    && order.route_id.is_empty()
                    && order.payment.is_none()
                    && order.took_back.is_empty()
                    && order.pickup_authorization.is_none(),
                "Invalid order request",
            )?;
            order
        } else if event.action == "route" {
            let order = snapshot(event.snapshot.clone().ok_or("Order not found")?)?;
            require(
                order.id == event.id
                    && order.seller == sender
                    && owner != order.buyer
                    && owner != order.seller
                    && role(&order, owner) == Some("courier")
                    && !order.status.terminal()
                    && order.status != OrderStatus::Requested,
                "Only the seller can introduce a courier",
            )?;
            order
        } else {
            return Err("Order not found".into());
        };
        Record {
            closed_at: None,
            cancelled_by: None,
            declined: false,
            left: false,
            stranded: false,
            reported: false,
            previous_pickups: Vec::new(),
            pickup_receipt: None,
            checked_handoffs: BTreeSet::new(),
            source_order_id: None,
            delivery_order_id: None,
            order,
            clocks: BTreeMap::new(),
            archived: false,
        }
    };
    let order = &mut record.order;
    require(
        order.created_at <= now.saturating_add(300)
            && order.updated_at <= now.saturating_add(300)
            && order.id == event.id
            && role(order, owner).is_some(),
        "Invalid order timestamp or recipient",
    )?;
    let clock = format!("{sender}:{device}");
    if event.seq <= *record.clocks.get(&clock).unwrap_or(&0) {
        return Ok((record, false));
    }
    let sender_role = role(order, sender).ok_or("This person cannot update the order")?;
    if previous.is_some()
        && matches!(sender_role, "seller" | "buyer")
        && let Some(current) = event.snapshot.clone()
    {
        let current = snapshot(current)?;
        require(
            immutable(order, &current),
            "Delivery update changed the order",
        )?;
        if sender_role == "buyer" {
            order.took_back.add(true, &current.took_back.buyer);
        } else {
            order.took_back.add(false, &current.took_back.seller);
        }
        let further = |record: &mut Record| {
            let order = &record.order;
            if !current.status.terminal()
                && current.status.rank() > order.status.rank()
                && !left_with_former(order, &current)
            {
                record.set_moving(current.status.clone());
            }
        };
        if sender_role == "seller" {
            if current.payment.is_some()
                && !order
                    .payment
                    .as_ref()
                    .is_some_and(|payment| payment.status == PaymentStatus::Received)
            {
                order.payment = current.payment.clone();
            }
            if !order.status.terminal() {
                if !current.route_id.is_empty() {
                    // No snapshot carries a position. On the same route, the one already here still counts.
                    let here = order.shipment.location.take();
                    order.shipment = current.shipment.clone();
                    order.shipment.location = here.filter(|_| order.route_id == current.route_id);
                    order.route_id = current.route_id.clone();
                    order.go_onward();
                }
                further(&mut record);
            }
        }
        let order = &record.order;
        if order.delivery_organizer() == Some(sender)
            && matches!(order.status, OrderStatus::Accepted | OrderStatus::InTransit)
            && (order.fulfillment.is_none() || current.fulfillment == order.fulfillment)
        {
            record.assign_courier(current.pickup_authorization.clone());
            if sender_role == "seller" {
                // It has left again since, with the next courier or the seller.
                further(&mut record);
            }
        }
    }
    let order = &mut record.order;
    match event.action.as_str() {
        "request" => require(
            sender_role == "buyer"
                && previous.is_none()
                && immutable(order, &snapshot(parse(event.payload.clone())?)?),
            "Order request cannot replace an order",
        )?,
        "payment" => {
            require(
                sender_role == "seller",
                "Only the seller can update payment",
            )?;
            require(
                order.escrow.escrow_trade_id.is_none(),
                "Use the escrow agreement for this payment",
            )?;
            let next = payment(parse(event.payload.clone())?, developer_mint)?;
            require(
                !order.payment.as_ref().is_some_and(|previous| {
                    previous.status == PaymentStatus::Received && previous != &next
                }),
                "Received payment cannot change",
            )?;
            order.payment = Some(next);
        }
        "took-back" => {
            require(
                matches!(sender_role, "buyer" | "seller"),
                "Only the buyer and the seller send money for this order",
            )?;
            let ids = message_ids(event.payload["messages"].clone())?;
            order.took_back.add(sender_role == "buyer", &ids);
        }
        "pickup" => {
            require(
                order.delivery_organizer() == Some(sender)
                    && matches!(order.status, OrderStatus::Accepted | OrderStatus::InTransit),
                "Only the person arranging delivery can authorize collection on an accepted order",
            )?;
            let next = if event.payload.is_null() {
                None
            } else {
                let value: PickupAuthorization = parse(event.payload.clone())?;
                pickup_authorization(&value)?;
                require(
                    value.courier_pubkey != order.buyer && value.courier_pubkey != order.seller,
                    "Choose an independent delivery service",
                )?;
                Some(value)
            };
            record.assign_courier(next);
        }
        "status" => {
            let next: OrderStatus =
                parse(event.payload.get("status").cloned().unwrap_or(Value::Null))?;
            if order.status.terminal() {
                if next == order.status {
                    return Ok((record, false));
                }
                return Err("This order is finished".into());
            }
            let allowed = sender_role != "courier"
                && match next {
                    OrderStatus::Cancelled => true,
                    OrderStatus::Accepted => {
                        sender_role == "seller"
                            && matches!(
                                order.status,
                                OrderStatus::Requested | OrderStatus::Accepted
                            )
                    }
                    OrderStatus::InTransit if sender_role == "seller" => {
                        matches!(order.status, OrderStatus::Accepted | OrderStatus::InTransit)
                    }
                    // Whoever booked a courier hears at the counter that they have the parcel.
                    OrderStatus::InTransit => {
                        let job = order.delivery_request.as_ref();
                        order.status == OrderStatus::Accepted
                            && job.is_some_and(|job| job.collection.is_some())
                    }
                    OrderStatus::Delivered => {
                        matches!(order.status, OrderStatus::Accepted | OrderStatus::InTransit)
                            || (sender_role == "seller"
                                && event
                                    .snapshot
                                    .as_ref()
                                    .is_some_and(|s| s.status == OrderStatus::Delivered))
                    }
                    OrderStatus::Requested => false,
                };
            require(allowed, "Invalid order status change")?;
            let declined = order.status == OrderStatus::Requested && sender_role == "seller";
            let left = order.status == OrderStatus::InTransit || record.stranded;
            let seen = event.snapshot.clone().map(snapshot).transpose()?;
            if next != OrderStatus::InTransit
                || seen.is_none_or(|seen| !left_with_former(order, &seen))
            {
                record.set_moving(next);
            }
            if record.order.status == OrderStatus::Cancelled {
                record.cancelled_by = Some(sender.into());
                record.declined = declined;
                record.left = left;
            }
            record.reported =
                record.order.status == OrderStatus::Delivered && sender_role != "buyer";
            if record.order.status.terminal() {
                record.order.shipment.location = None;
            }
        }
        "route" => {
            require(
                sender_role == "seller"
                    && !order.status.terminal()
                    && order.status != OrderStatus::Requested,
                "Only an accepted order can have delivery details",
            )?;
            require(
                immutable(
                    order,
                    &snapshot(event.snapshot.clone().ok_or("Missing order snapshot")?)?,
                ),
                "Delivery update changed the order",
            )?;
            order.shipment = wire_shipment(parse(event.payload.clone())?)?;
            order.route_id = event.op_id.clone();
        }
        "stop" | "location" => {
            require(
                matches!(sender_role, "seller" | "courier")
                    && (!order.status.terminal()
                        || (event.action == "location" && event.payload.is_null())),
                "Only the seller or assigned courier can update delivery",
            )?;
            if event.action == "location" && event.payload.is_null() {
                require(
                    sender_role != "courier"
                        || (event.route_id.as_deref() == Some(&order.route_id)
                            && order
                                .shipment
                                .location
                                .as_ref()
                                .is_none_or(|p| p.courier_pubkey == sender)),
                    "You can only stop your own location sharing",
                )?;
                order.shipment.location = None;
            } else {
                let stop_id = event
                    .payload
                    .get("stopId")
                    .and_then(Value::as_str)
                    .ok_or("Missing delivery stop")?;
                let stop = order
                    .shipment
                    .stops
                    .iter_mut()
                    .find(|stop| stop.id == stop_id);
                // A seller on the way to the buyer's address needs no route for it.
                let to_buyer = event.action == "location"
                    && stop_id == DELIVER_TO
                    && sender_role == "seller"
                    && order.deliver_to.is_some();
                require(stop.is_some() || to_buyer, "Delivery stop not found")?;
                require(
                    sender_role != "courier"
                        || (stop
                            .as_ref()
                            .is_some_and(|stop| stop.courier_pubkey.as_deref() == Some(sender))
                            && event.route_id.as_deref() == Some(&order.route_id)),
                    "This courier is not assigned to this delivery stop",
                )?;
                if event.action == "stop" {
                    let stop = stop.ok_or("Delivery stop not found")?;
                    let next: StopStatus =
                        parse(event.payload.get("status").cloned().unwrap_or(Value::Null))?;
                    require(next >= stop.status, "Invalid delivery stop change")?;
                    stop.status = next;
                    order.go_onward();
                } else {
                    if !crate::live_delivery::current(event.at, now) {
                        return Ok((record, false));
                    }
                    require(
                        stop.is_none_or(|stop| stop.status != StopStatus::Completed),
                        "This delivery stop is complete",
                    )?;
                    let point: [f64; 2] = parse(
                        event
                            .payload
                            .get("coordinates")
                            .cloned()
                            .unwrap_or(Value::Null),
                    )?;
                    let destination: Option<[f64; 2]> = match event.payload.get("destination") {
                        Some(point) if to_buyer => Some(parse(point.clone())?),
                        _ => None,
                    };
                    require(
                        coordinates(point) && destination.is_none_or(coordinates),
                        "Invalid map location",
                    )?;
                    order.shipment.location = Some(ShipmentLocation {
                        destination,
                        coordinates: point,
                        at: event.at,
                        courier_pubkey: sender.into(),
                        stop_id: stop_id.into(),
                    });
                }
            }
        }
        _ => return Err("Unknown order action".into()),
    }
    let order = &mut record.order;
    require(
        role(order, owner).is_some(),
        "This order is no longer assigned to you",
    )?;
    if order.status.terminal() && record.closed_at.is_none() {
        record.closed_at = Some(
            previous
                .filter(|r| r.order.status.terminal())
                .map_or(event.at, |r| r.order.updated_at),
        );
    }
    record.clocks.insert(clock, event.seq);
    order.updated_at = order.updated_at.max(event.at);
    Ok((record, true))
}

#[cfg(test)]
fn apply(
    previous: Option<&Record>,
    event: &Envelope,
    sender: &str,
    device: &str,
    owner: &str,
    now: u64,
) -> Result<(Record, bool)> {
    apply_with_mint(previous, event, sender, device, owner, now, None)
}

pub fn is_order_message(rumor: &UnsignedEvent) -> bool {
    rumor
        .tags
        .iter()
        .any(|t| t.as_slice().first().is_some_and(|s| s == ORDER_TAG))
}
pub fn decode(rumor: &UnsignedEvent) -> Option<Envelope> {
    if rumor.kind.as_u16() != 14 {
        return None;
    }
    let mut tags = rumor
        .tags
        .iter()
        .filter(|t| t.as_slice().first().is_some_and(|s| s == ORDER_TAG));
    let tag = tags.next()?.as_slice();
    if tags.next().is_some() || tag.len() != 3 || tag[2].len() > 24_000 {
        return None;
    }
    let event: Envelope = serde_json::from_str(&tag[2]).ok()?;
    (tag[1] == wire_version(&event)).then_some(event)
}

// Older clients must not silently interpret an escrow request as payable directly.
fn wire_version(event: &Envelope) -> &'static str {
    if event
        .snapshot
        .as_ref()
        .is_some_and(|order| order.escrow.escrow_trade_id.is_some())
        || (event.action == "request" && !event.payload["escrowTradeId"].is_null())
    {
        "2"
    } else {
        "1"
    }
}
fn message_text(event: &Envelope, order: &Order) -> String {
    let title = &order.items[0].title;
    let people = order.delivery_request.as_ref().and_then(|t| t.passengers);
    let ride = people.is_some();
    let (who, trip) = if ride {
        ("driver", "Trip")
    } else {
        ("courier", "Delivery")
    };
    match event.action.as_str() {
        "request" => format!(
            "Order requested: {}{}{}",
            (order.items.iter())
                .map(|item| format!("{} × {}", item.quantity, item.title))
                .collect::<Vec<_>>()
                .join(", "),
            match people {
                Some(1) => ", 1 person".into(),
                Some(count) => format!(", {count} people"),
                None => String::new(),
            },
            if order.note.is_empty() {
                String::new()
            } else {
                format!("\n{}", order.note)
            }
        ),
        "payment" => {
            if event.payload["status"] == "received" {
                "Payment confirmed.".into()
            } else if event.payload["missing"][0].is_string() {
                "Asked to pay again.".into()
            } else {
                "Payment requested.".into()
            }
        }
        "took-back" => "Took the money back.".into(),
        "pickup" if event.payload.is_null() => format!("No courier is booked now: {title}."),
        "pickup" => format!("A courier will pick up: {title}."),
        "route" => format!("{trip} details updated for {title}."),
        "stop" => match parse::<StopStatus>(event.payload["status"].clone()) {
            Ok(StopStatus::Arrived) => format!("The {who} has arrived: {title}."),
            Ok(StopStatus::Completed) if event.payload["stopId"] != "pickup" => {
                format!("The {who} has finished a stop: {title}.")
            }
            Ok(StopStatus::Completed) if ride => format!("The pickup is done: {title}."),
            Ok(StopStatus::Completed) => format!("The courier has collected: {title}."),
            _ => format!("{trip} details updated for {title}."),
        },
        "location" => {
            if event.payload.is_null() {
                "Location sharing stopped.".into()
            } else {
                format!("Live location shared for this {}.", trip.to_lowercase())
            }
        }
        _ => match parse::<OrderStatus>(event.payload["status"].clone()) {
            Ok(OrderStatus::InTransit) if ride => format!("The trip has started: {title}."),
            Ok(OrderStatus::Delivered) if ride => format!("The trip is finished: {title}."),
            Ok(OrderStatus::InTransit) => format!("Order on the way: {title}."),
            Ok(status) => format!("Order {}: {title}.", status.label()),
            Err(_) => format!("Order updated: {title}."),
        },
    }
}
/// What this person chose before, read from their own orders on this device.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct Used {
    /// Where they had something delivered last.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<DeliveryPlace>,
    /// Where something was collected from them last.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pickup: Option<DeliveryPlace>,
    /// Couriers who finished a delivery for them, latest first.
    pub couriers: Vec<String>,
    /// Whoever turned down or cancelled the last trip they were booked for, within a day.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub dropped: Vec<String>,
    /// The last cancelled trip, while nobody else has been booked for it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trip: Option<Trip>,
    /// What was written with it.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub note: String,
}
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Trip {
    pub pickup: DeliveryPlace,
    pub destination: DeliveryPlace,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub passengers: Option<u16>,
}
pub(crate) fn used(orders: &[OrderView], owner: &str, now: u64) -> Used {
    let mut recent: Vec<&OrderView> = orders.iter().collect();
    recent.sort_by_key(|view| std::cmp::Reverse(view.order.created_at));
    let mut used = Used::default();
    let mut drove = std::collections::BTreeSet::new();
    for view in recent {
        let order = &view.order;
        if let Some(job) = order
            .delivery_request
            .as_ref()
            .filter(|_| order.buyer == owner)
        {
            let over = order.status == OrderStatus::Cancelled
                && view.cancelled_by.is_some()
                && order.updated_at + 86_400 > now;
            let dropped = over && view.cancelled_by.as_deref() != Some(owner);
            // A courier for an order is booked again on that order.
            if over && drove.is_empty() && view.source_order_id.is_none() {
                used.trip = Some(Trip {
                    pickup: job.pickup.clone(),
                    destination: job.destination.clone(),
                    passengers: job.passengers,
                });
                // The form adds the choice of a parcel to the note by itself.
                let note = order.note.strip_prefix("A parcel. ");
                let note = note.unwrap_or(&order.note);
                used.note = note.to_owned();
                if note == "A parcel" {
                    used.note.clear();
                }
            }
            // Only the last trip with somebody counts.
            if drove.insert(&order.seller) && dropped {
                used.dropped.push(order.seller.clone());
            }
        }
        if order.buyer == owner {
            if used.delivery.is_none() {
                used.delivery = order.deliver_to.clone();
            }
            if let Some(job) = &order.delivery_request {
                if used.pickup.is_none()
                    && job.collection.as_ref().is_some_and(|c| c.merchant == owner)
                {
                    used.pickup = Some(job.pickup.clone());
                }
                // Somebody who drove people has not carried a parcel yet.
                if order.status == OrderStatus::Delivered
                    && job.passengers.is_none()
                    && !used.couriers.contains(&order.seller)
                {
                    used.couriers.push(order.seller.clone());
                }
            }
        } else if order.seller == owner
            && used.pickup.is_none()
            && matches!(
                order.fulfillment,
                Some(Fulfillment::Pickup | Fulfillment::BuyerCourier)
            )
            && let Some(stop) = order.shipment.stops.first()
            && !stop.address.is_empty()
        {
            used.pickup = Some(DeliveryPlace {
                label: stop.label.clone(),
                address: stop.address.clone(),
                coordinates: stop.coordinates,
            });
        }
    }
    used
}
impl OrderBook {
    pub(crate) fn get(&self, id: &str) -> Option<&Order> {
        self.records.get(id).map(|record| &record.order)
    }
    /// What the seller of a cancelled order gives back: the amount that was asked for.
    pub(crate) fn returned_payment(&self, id: &str, owner: &str) -> Result<OrderPayment> {
        let order = self.get(id).ok_or("Order not found")?;
        require(
            order.seller == owner
                && order.status == OrderStatus::Cancelled
                && order.escrow.escrow_trade_id.is_none(),
            "Only money for a cancelled order is sent back here",
        )?;
        payment(
            order.payment.clone().ok_or("No payment to send back")?,
            self.developer_mint.as_deref(),
        )
    }
    pub(crate) fn buyer_payment_request(&self, id: &str, owner: &str) -> Result<OrderPayment> {
        let order = self.get(id).ok_or("Order not found")?;
        require(
            order.buyer == owner,
            "Only the buyer can send this order payment",
        )?;
        // Couriers and shops are often paid after delivery.
        require(
            order.status != OrderStatus::Cancelled,
            "This order was cancelled",
        )?;
        require(
            order.escrow.escrow_trade_id.is_none(),
            "Use the escrow agreement for this payment",
        )?;
        let request = order.payment.clone().ok_or("No payment requested")?;
        require(
            request.status == PaymentStatus::Requested,
            "Payment is already received",
        )?;
        payment(request, self.developer_mint.as_deref())
    }
    /// The order a message from `peer` belongs to. It can name one this device doesn't have yet:
    /// a new device gets a refund before its order. The name is kept, but counts for nothing.
    pub(crate) fn named_by(
        &self,
        context: &mut Option<crate::conversation_context::MessageContext>,
        owner: &str,
        peer: &str,
    ) -> Option<String> {
        let id = context.as_ref()?.order_id.clone()?;
        if self.context_participant(&id, owner, peer) {
            return Some(id);
        }
        if self.records.contains_key(&id) {
            *context = None;
        }
        None
    }
    pub(crate) fn context_participant(&self, id: &str, owner: &str, peer: &str) -> bool {
        self.records.get(id).is_some_and(|record| {
            let people = recipients(&record.order);
            people.iter().any(|p| p == owner) && people.iter().any(|p| p == peer)
        })
    }
    pub(crate) fn participants(&self) -> BTreeSet<String> {
        self.records
            .values()
            .flat_map(|record| recipients(&record.order))
            .collect()
    }
    /// What this person sends for the order now: the payment, or money of a cancelled order that goes back.
    fn due<'a>(order: &'a Order, owner: &str) -> Option<(&'a OrderPayment, bool)> {
        let cancelled = order.status == OrderStatus::Cancelled;
        let payment = order.payment.as_ref()?;
        if order.escrow.escrow_trade_id.is_some() {
            return None;
        }
        let pays = order.buyer == owner && !cancelled && payment.status == PaymentStatus::Requested;
        let returns = order.seller == owner && cancelled;
        (pays || returns).then_some((payment, returns))
    }
    /// Before the wallet makes a payment, so that its money is never lost sight of.
    pub fn payment_started(&mut self, id: &str, request_id: &str, owner: &str) -> Result<()> {
        require(
            (1..=128).contains(&request_id.len()),
            "Invalid payment request",
        )?;
        let order = self.get(id).ok_or("Order not found")?;
        let (due, returning) =
            Self::due(order, owner).ok_or("There is nothing to pay on this order now")?;
        let unsent = UnsentPayment {
            request_id: request_id.into(),
            order_id: id.into(),
            mint: due.mint.clone(),
            amount: due.amount.clone(),
            returning,
        };
        self.unsent.retain(|other| other.request_id != request_id);
        self.unsent.push(unsent);
        let extra = self.unsent.len().saturating_sub(MOST_UNSENT);
        self.unsent.drain(..extra);
        self.moving.insert(request_id.into());
        Ok(())
    }
    /// `over` when nothing of it is left to finish or to bring back.
    pub fn payment_stopped(&mut self, request_id: &str, over: bool) {
        self.moving.remove(request_id);
        if over {
            self.unsent.retain(|unsent| unsent.request_id != request_id);
        }
    }
    /// The other person gets it now.
    pub fn payment_arrived(&mut self, id: &str, owner: &str) {
        let Some((due, returning)) = self.get(id).and_then(|order| Self::due(order, owner)) else {
            return;
        };
        let (mint, amount) = (due.mint.clone(), due.amount.clone());
        let (moving, unsent) = (&mut self.moving, &mut self.unsent);
        unsent.retain(|unsent| {
            let arrived = unsent.order_id == id
                && unsent.returning == returning
                && (&unsent.mint, &unsent.amount) == (&mint, &amount);
            if arrived {
                moving.remove(&unsent.request_id);
            }
            !arrived
        });
    }
    /// How far the payment that is due now got, and the others that this person can bring back.
    pub(crate) fn unsent(
        &self,
        order: &Order,
        owner: &str,
    ) -> (Option<crate::order_next_step::Unsent>, Vec<UnsentPayment>) {
        use crate::order_next_step::Unsent;
        let due = Self::due(order, owner);
        let mut now = None;
        let mut others = Vec::new();
        for unsent in self.unsent.iter().filter(|u| u.order_id == order.id) {
            let moving = self.moving.contains(&unsent.request_id);
            let is_due = due.is_some_and(|(due, returning)| {
                (returning, &due.mint, &due.amount)
                    == (unsent.returning, &unsent.mint, &unsent.amount)
            });
            if is_due {
                now = Some(if moving { Unsent::Moving } else { Unsent::Due });
            } else if !moving {
                others.push(unsent.clone());
            }
        }
        (
            now.or((!others.is_empty()).then_some(Unsent::Other)),
            others,
        )
    }
    /// Everybody whose name an order shows, also a courier who has only been named for the pickup.
    pub(crate) fn people(&self) -> BTreeSet<String> {
        let mut people = self.participants();
        let named = self
            .records
            .values()
            .filter_map(|r| r.order.pickup_authorization.as_ref());
        people.extend(named.map(|pickup| pickup.courier_pubkey.clone()));
        people
    }
    pub fn views(&self, owner: &str, device: &str, now: u64) -> Vec<OrderView> {
        let (mine, here) = (format!("{owner}:"), format!("{owner}:{device}"));
        let mut result: Vec<_> =
            self.records
                .values()
                .map(|r| {
                    let fresh = r
                        .order
                        .shipment
                        .location
                        .as_ref()
                        .is_some_and(|p| crate::live_delivery::current(p.at, now));
                    let mut order = r.order.clone();
                    if !fresh {
                        order.shipment.location = None;
                    }
                    let job = r
                        .delivery_order_id
                        .as_ref()
                        .and_then(|id| self.records.get(id));
                    let live =
                        crate::live_delivery::live(&order, job.map(|job| &job.order), owner, now);
                    let booked =
                        r.delivery_order_id.is_some() || order.pickup_authorization.is_some();
                    let share_to = crate::live_delivery::share_to(&order, owner, booked);
                    let (pickup_receipt_role, pickup_receipt) = r.pickup_view(owner);
                    let (cut_off, unsent) = self.unsent(&r.order, owner);
                    OrderView {
                        cut_off,
                        unsent,
                        previous_pickup_receipts: r.previous_receipt_views(owner),
                        pickup_receipt_role,
                        pickup_receipt,
                        handoffs: r.handoff_views(owner),
                        next_step: None,
                        money_message: None,
                        taken_back: 0,
                        refunded: None,
                        payment_title: None,
                        cancel_question: None,
                        finish_question: None,
                        archive_question: None,
                        actions: vec![],
                        held: false,
                        protected_pay: None,
                        pickup_code: None,
                        code_hint: None,
                        source_order_id: r.source_order_id.clone(),
                        delivery_order_id: r.delivery_order_id.clone(),
                        courier_owes: None,
                        other_device: r
                            .clocks
                            .keys()
                            .any(|clock| clock.starts_with(&mine) && *clock != here),
                        cancelled_by: r.cancelled_by.clone(),
                        declined: r.declined,
                        left: r.left,
                        stranded: r.stranded,
                        reported: r.reported,
                        agreed_sats: None,
                        whole_sats: None,
                        display_price: None,
                        display_delivery: None,
                        ask_sats: None,
                        display_image: None,
                        role: role(&order, owner).map(str::to_string),
                        order,
                        archived: r.archived,
                        sync: if self.jobs.iter().any(|job| {
                            job.order_id == r.order.id && self.can_publish_at(&job.id, now)
                        }) {
                            "queued"
                        } else {
                            "sent"
                        }
                        .into(),
                        location_fresh: fresh,
                        live,
                        share_to,
                    }
                })
                .collect();
        result.sort_by(|a, b| {
            b.order
                .updated_at
                .cmp(&a.order.updated_at)
                .then(a.order.id.cmp(&b.order.id))
        });
        result
    }
    pub fn request(
        &mut self,
        listing: &crate::model::Listing,
        quantity: u16,
        note: &str,
        owner: &str,
        device: &str,
        now: u64,
    ) -> Result<String> {
        self.request_with_delivery(listing, quantity, note, None, owner, device, now)
    }
    #[allow(clippy::too_many_arguments)] // Keep request data and authenticated owner/device explicit.
    pub fn request_with_delivery(
        &mut self,
        listing: &crate::model::Listing,
        quantity: u16,
        note: &str,
        delivery: Option<DeliveryRequest>,
        owner: &str,
        device: &str,
        now: u64,
    ) -> Result<String> {
        self.request_with_escrow(
            listing,
            quantity,
            note,
            delivery,
            OrderEscrow::default(),
            None,
            None,
            None,
            owner,
            device,
            now,
        )
    }
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn request_with_escrow(
        &mut self,
        listing: &crate::model::Listing,
        quantity: u16,
        note: &str,
        delivery: Option<DeliveryRequest>,
        escrow: OrderEscrow,
        fulfillment: Option<Fulfillment>,
        deliver_to: Option<DeliveryPlace>,
        recipient_handoff: Option<RecipientHandoff>,
        owner: &str,
        device: &str,
        now: u64,
    ) -> Result<String> {
        escrow.validate(owner, &listing.author)?;
        if let Some(trade) = &escrow.escrow_trade_id {
            if let Some(existing) = self
                .records
                .values()
                .map(|r| &r.order)
                .find(|o| o.buyer == owner && o.escrow.escrow_trade_id.as_ref() == Some(trade))
            {
                require(
                    existing.escrow == escrow
                        && existing.items[0].id == listing.id
                        && existing.items[0].quantity == quantity
                        && existing.note == note
                        && existing.delivery_request == delivery
                        && existing.fulfillment == fulfillment,
                    "This escrow invitation already belongs to a different order request",
                )?;
                return Ok(existing.id.clone());
            }
            require(
                matches!(listing.escrow, Some(crate::escrow::Offer::Goods)),
                "This listing does not offer escrow for orders",
            )?;
        }
        require(
            fulfillment.is_none() || goods_checkout(listing),
            "Delivery choices are available for physical goods",
        )?;
        let item = order_item(listing, quantity, now)?;
        let order = snapshot_with_mint(
            Order {
                delivery_cost: delivery_cost(fulfillment, [listing]),
                deliver_to,
                recipient_handoff,
                fulfillment,
                escrow,
                payment: None,
                took_back: TookBack::default(),
                pickup_authorization: None,
                delivery_request: delivery,
                id: format!("{owner}:{}", Uuid::new_v4()),
                buyer: owner.into(),
                seller: listing.author.clone(),
                items: vec![item],
                note: note.into(),
                status: OrderStatus::Requested,
                created_at: now,
                updated_at: now,
                shipment: Shipment::default(),
                route_id: String::new(),
            },
            self.developer_mint.as_deref(),
        )?;
        let id = order.id.clone();
        self.local(&id, "request", json!(order), owner, device, now)?;
        Ok(id)
    }
    /// One order for several listings from one seller, as a basket checkout makes.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn request_basket(
        &mut self,
        lines: &[(crate::model::Listing, u16)],
        note: &str,
        fulfillment: Option<Fulfillment>,
        deliver_to: Option<DeliveryPlace>,
        recipient_handoff: Option<RecipientHandoff>,
        owner: &str,
        device: &str,
        now: u64,
    ) -> Result<String> {
        let seller = &lines.first().ok_or("Your basket is empty")?.0.author;
        let items = lines
            .iter()
            .map(|(listing, quantity)| {
                require(
                    fulfillment.is_none() || goods_checkout(listing),
                    "Delivery choices are available for physical goods",
                )?;
                require(
                    &listing.author == seller,
                    "One order holds listings from one seller",
                )?;
                order_item(listing, *quantity, now)
            })
            .collect::<Result<Vec<_>>>()?;
        let order = snapshot_with_mint(
            Order {
                delivery_cost: delivery_cost(fulfillment, lines.iter().map(|(listing, _)| listing)),
                deliver_to,
                recipient_handoff,
                fulfillment,
                escrow: OrderEscrow::default(),
                payment: None,
                took_back: TookBack::default(),
                pickup_authorization: None,
                delivery_request: None,
                id: format!("{owner}:{}", Uuid::new_v4()),
                buyer: owner.into(),
                seller: seller.clone(),
                items,
                note: note.into(),
                status: OrderStatus::Requested,
                created_at: now,
                updated_at: now,
                shipment: Shipment::default(),
                route_id: String::new(),
            },
            self.developer_mint.as_deref(),
        )?;
        let id = order.id.clone();
        self.local(&id, "request", json!(order), owner, device, now)?;
        Ok(id)
    }
    pub(crate) fn developer_mint(&self) -> Option<&str> {
        self.developer_mint.as_deref()
    }
    /// Explicit test-fixture policy only; normal native constructors never enable HTTP mints.
    pub fn set_developer_mint(&mut self, mint: Option<&str>) -> Result<()> {
        self.developer_mint = mint.map(local_mint).transpose()?;
        Ok(())
    }
    pub fn request_delivery(
        &mut self,
        source_id: &str,
        listing: &crate::model::Listing,
        destination: DeliveryPlace,
        owner: &str,
        device: &str,
        now: u64,
    ) -> Result<String> {
        self.book_delivery(
            source_id,
            listing,
            destination,
            None,
            String::new(),
            owner,
            device,
            now,
        )
    }
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn book_delivery(
        &mut self,
        source_id: &str,
        listing: &crate::model::Listing,
        destination: DeliveryPlace,
        merchant_pickup: Option<DeliveryPlace>,
        note: String,
        owner: &str,
        device: &str,
        now: u64,
    ) -> Result<String> {
        let source = self.records.get(source_id).ok_or("Order not found")?;
        require(
            source.order.delivery_organizer() == Some(owner)
                && matches!(
                    source.order.status,
                    OrderStatus::Accepted | OrderStatus::InTransit
                ),
            "Choose your accepted product order",
        )?;
        require(
            source.delivery_order_id.is_none() && source.order.pickup_authorization.is_none(),
            "Delivery has already been requested",
        )?;
        require(
            source.order.delivery_request.is_none()
                && !source
                    .order
                    .shipment
                    .stops
                    .iter()
                    .any(|stop| stop.courier_pubkey.is_some()),
            "Choose a product pickup shared only with its merchant",
        )?;
        let pickup = if source.order.fulfillment == Some(Fulfillment::MerchantDelivery) {
            merchant_pickup.ok_or("Enter the pickup place to share with this courier")?
        } else {
            require(
                merchant_pickup.is_none(),
                "Use the pickup place the merchant shared",
            )?;
            let stop = source
                .order
                .shipment
                .stops
                .first()
                .ok_or("The merchant must provide a pickup place first")?;
            DeliveryPlace {
                label: stop.label.clone(),
                address: stop.address.clone(),
                coordinates: stop.coordinates,
            }
        };
        require(
            listing.author != source.order.seller
                && listing.author != source.order.buyer
                && transport_modes(&listing.tags).0,
            "Choose an independent parcel delivery service",
        )?;
        let reference = Uuid::new_v4().to_string();
        let delivery = DeliveryRequest {
            pickup,
            destination,
            collection: Some(Collection {
                merchant: source.order.seller.clone(),
                reference: reference.clone(),
            }),
            passengers: None,
        };
        delivery_request(&delivery)?;
        let mut next = self.clone();
        let id = next.request_with_escrow(
            listing,
            1,
            &note,
            Some(delivery),
            OrderEscrow::default(),
            None,
            None,
            source.order.recipient_handoff.clone(),
            owner,
            device,
            now,
        )?;
        next.local(
            source_id,
            "pickup",
            json!(PickupAuthorization {
                courier_pubkey: listing.author.clone(),
                reference
            }),
            owner,
            device,
            now,
        )?;
        next.records
            .get_mut(source_id)
            .ok_or("Order not found")?
            .delivery_order_id = Some(id.clone());
        next.records
            .get_mut(&id)
            .ok_or("Order not found")?
            .source_order_id = Some(source_id.into());
        *self = next;
        Ok(id)
    }
    pub fn update(
        &mut self,
        id: &str,
        patch: Value,
        owner: &str,
        device: &str,
        now: u64,
    ) -> Result<()> {
        let (action, payload) = if let Some(value) = patch.get("payment") {
            (
                "payment",
                json!(payment(
                    parse(value.clone())?,
                    self.developer_mint.as_deref()
                )?),
            )
        } else if let Some(value) = patch.get("tookBack") {
            (
                "took-back",
                json!({"messages": message_ids(value.clone())?}),
            )
        } else if let Some(value) = patch.get("pickupAuthorization") {
            if !value.is_null() {
                pickup_authorization(&parse(value.clone())?)?;
            }
            ("pickup", value.clone())
        } else if let Some(location) = patch.get("location") {
            if !location.is_null() {
                let stop = location
                    .get("stopId")
                    .and_then(Value::as_str)
                    .ok_or("Missing delivery stop")?;
                require(text(stop, 80, false), "Invalid delivery stop")?;
                let point: [f64; 2] =
                    parse(location.get("coordinates").cloned().unwrap_or(Value::Null))?;
                require(coordinates(point), "Invalid map location")?;
                ("location", json!({"stopId":stop,"coordinates":point}))
            } else {
                ("location", Value::Null)
            }
        } else if patch.get("stopId").is_some() {
            (
                "stop",
                json!({"stopId":patch["stopId"],"status":patch["status"]}),
            )
        } else if let Some(shipment) = patch.get("shipment") {
            let mut shipment: Shipment = parse(shipment.clone())?;
            for stop in &mut shipment.stops {
                if let Some(courier) = &mut stop.courier_pubkey {
                    *courier = PublicKey::parse(&*courier)
                        .map_err(|_| "Invalid courier profile")?
                        .to_hex();
                }
            }
            ("route", json!(wire_shipment(shipment)?))
        } else if let Some(status) = patch.get("status") {
            return self.move_job(id, parse(status.clone())?, owner, device, now);
        } else {
            return Err("Choose an order update".into());
        };
        self.local(id, action, payload, owner, device, now)
    }
    /// One tap by the courier or driver also keeps the route in step, so nobody
    /// fills in stops by hand.
    fn move_job(
        &mut self,
        id: &str,
        status: OrderStatus,
        owner: &str,
        device: &str,
        now: u64,
    ) -> Result<()> {
        let order = &self.records.get(id).ok_or("Order not found")?.order;
        let job = order
            .delivery_request
            .clone()
            .filter(|_| order.seller == owner && !order.status.terminal());
        let mut next = self.clone();
        if job.is_some() && order.status != OrderStatus::Requested {
            let stops = &order.shipment.stops;
            let passed = match status {
                OrderStatus::Delivered => stops.len(),
                OrderStatus::InTransit => usize::from(stops.len() > 1),
                _ => 0,
            };
            for stop in stops[..passed]
                .iter()
                .filter(|stop| stop.status != StopStatus::Completed)
            {
                next.local(
                    id,
                    "stop",
                    json!({"stopId":stop.id,"status":StopStatus::Completed}),
                    owner,
                    device,
                    now,
                )?;
            }
        }
        let accepting = status == OrderStatus::Accepted
            && order.shipment.stops.is_empty()
            && order.shipment.tracking_url.is_none();
        next.local(id, "status", json!({"status":status}), owner, device, now)?;
        if let Some(route) = job.filter(|_| accepting) {
            let stop = |id: &str, name: &str, place: DeliveryPlace| ShipmentStop {
                id: id.into(),
                label: if place.label.is_empty() {
                    name.into()
                } else {
                    // Place names may be longer than stop labels.
                    place.label.chars().take(80).collect()
                },
                address: place.address,
                status: StopStatus::Pending,
                coordinates: place.coordinates,
                courier_pubkey: None,
            };
            let shipment = Shipment {
                stops: vec![
                    stop("pickup", "Pickup", route.pickup),
                    stop("destination", "Destination", route.destination),
                ],
                ..Shipment::default()
            };
            next.local(
                id,
                "route",
                json!(wire_shipment(shipment)?),
                owner,
                device,
                now,
            )?;
        }
        *self = next;
        Ok(())
    }
    /// What the signed handover itself says about where the order is now.
    pub(crate) fn after_handover(
        &mut self,
        id: &str,
        owner: &str,
        device: &str,
        now: u64,
    ) -> Result<()> {
        let order = &self.records.get(id).ok_or("Order not found")?.order;
        // A buyer who collects in person has the goods now; protected money
        // then waits for their release.
        let status = if order.fulfillment == Some(Fulfillment::Pickup) {
            if order.seller != owner || order.status.terminal() {
                return Ok(());
            }
            OrderStatus::Delivered
        } else if order.seller == owner && order.status == OrderStatus::Accepted {
            OrderStatus::InTransit
        } else {
            return Ok(());
        };
        self.move_job(id, status, owner, device, now)
    }
    /// Somebody whose code was checked has the goods, so the order moves on by
    /// itself and the other person can no longer cancel it as if nothing had
    /// happened.
    fn follow_handoffs(&mut self, owner: &str, device: &str, now: u64) -> Result<()> {
        let moved: Vec<_> = self
            .records
            .iter()
            .filter_map(|(id, r)| Some((id.clone(), r.handed_over(owner)?)))
            .collect();
        for (id, status) in moved {
            self.move_job(&id, status, owner, device, now)?;
        }
        // The code was checked at the counter, so whoever booked this courier said that they
        // have the parcel.
        let collected: Vec<_> = self
            .records
            .iter()
            .filter_map(|(id, r)| {
                let (order, stops) = (&r.order, &r.order.shipment.stops);
                let job = order.delivery_request.as_ref()?;
                (order.seller == owner
                    && job.collection.is_some()
                    && order.status == OrderStatus::InTransit
                    && stops.len() > 1
                    && stops[0].status != StopStatus::Completed)
                    .then(|| (id.clone(), stops[0].id.clone()))
            })
            .collect();
        for (id, stop) in collected {
            let done = json!({"stopId":stop,"status":StopStatus::Completed});
            self.local(&id, "stop", done, owner, device, now)?;
        }
        Ok(())
    }
    /// Which order a courier's job is for stays on the device that booked it, as the courier isn't told. This person's
    /// other devices know it by the pickup, which both of them name.
    fn link_deliveries(&mut self, owner: &str) {
        let found: Vec<_> = (self.records.iter())
            .filter_map(|(id, record)| {
                let pickup = record.order.pickup_authorization.as_ref()?;
                let open = record.delivery_order_id.is_none()
                    && record.order.delivery_organizer() == Some(owner);
                let (job, _) = self.records.iter().filter(|_| open).find(|(_, job)| {
                    let booked = job.order.delivery_request.as_ref();
                    let about = booked.and_then(|job| job.collection.as_ref());
                    job.source_order_id.is_none()
                        && job.order.buyer == owner
                        && job.order.seller == pickup.courier_pubkey
                        && job.order.status != OrderStatus::Cancelled
                        && about.is_some_and(|about| {
                            about.reference == pickup.reference
                                && about.merchant == record.order.seller
                        })
                })?;
                Some((id.clone(), job.clone()))
            })
            .collect();
        for (id, job) in found {
            if let Some(record) = self.records.get_mut(&id) {
                record.delivery_order_id = Some(job.clone());
            }
            if let Some(record) = self.records.get_mut(&job) {
                record.source_order_id = Some(id);
            }
        }
    }
    /// The person who booked a courier has both the goods order and the
    /// courier's job. Their app passes the courier's progress on to the goods
    /// order, and frees it for another courier when one drops out. When the parcel was
    /// handed over at the counter, the courier's job moves on too. A cancelled order
    /// also calls off its courier, unless they already have it.
    pub(crate) fn follow_deliveries(&mut self, owner: &str, device: &str, now: u64) -> Result<()> {
        self.follow_handoffs(owner, device, now)?;
        self.link_deliveries(owner);
        let booked: Vec<_> = self
            .records
            .iter()
            .filter_map(|(id, r)| Some((id.clone(), r.delivery_order_id.clone()?)))
            .collect();
        for (id, job_id) in booked {
            let (Some(record), Some(job)) = (self.records.get(&id), self.records.get(&job_id))
            else {
                continue;
            };
            let order = &record.order;
            if order.delivery_organizer() != Some(owner) {
                continue;
            }
            if order.status == OrderStatus::Cancelled
                && matches!(
                    job.order.status,
                    OrderStatus::Requested | OrderStatus::Accepted
                )
                && job.order.escrow.escrow_trade_id.is_none()
                && !job.pickup_confirmed()
            {
                self.move_job(&job_id, OrderStatus::Cancelled, owner, device, now)?;
                continue;
            }
            if order.status.terminal() {
                continue;
            }
            let (own, status) = (order.seller == owner, order.status.clone());
            let progress = job.order.status.clone();
            if progress == OrderStatus::Cancelled {
                if order.pickup_authorization.is_some() {
                    self.local(&id, "pickup", Value::Null, owner, device, now)?;
                }
                if let Some(record) = self.records.get_mut(&id) {
                    record.delivery_order_id = None;
                }
                continue;
            }
            if status == OrderStatus::InTransit
                && progress == OrderStatus::Accepted
                && job.order.escrow.escrow_trade_id.is_none()
            {
                self.move_job(&job_id, OrderStatus::InTransit, owner, device, now)?;
                continue;
            }
            // Only the seller's word moves the goods order; a buyer who booked
            // the courier confirms the arrival themself.
            if !own || !matches!(progress, OrderStatus::InTransit | OrderStatus::Delivered) {
                continue;
            }
            if status == OrderStatus::Accepted {
                self.move_job(&id, OrderStatus::InTransit, owner, device, now)?;
            }
            if progress == OrderStatus::Delivered {
                self.move_job(&id, OrderStatus::Delivered, owner, device, now)?;
            } else {
                self.pass_on_location(&id, &job_id, owner, device, now)?;
            }
        }
        Ok(())
    }
    /// The buyer follows a parcel the seller's courier has collected. The courier
    /// shares their location with the seller, whose app passes it on until they stop.
    fn pass_on_location(
        &mut self,
        id: &str,
        job_id: &str,
        owner: &str,
        device: &str,
        now: u64,
    ) -> Result<()> {
        let (Some(record), Some(job)) = (self.records.get(id), self.records.get(job_id)) else {
            return Ok(());
        };
        let (order, job) = (&record.order, &job.order);
        let fresh = |p: &&ShipmentLocation| crate::live_delivery::current(p.at, now);
        let shown = order.shipment.location.as_ref().filter(fresh);
        let found = job
            .shipment
            .location
            .as_ref()
            .filter(fresh)
            .filter(|p| p.courier_pubkey == job.seller);
        if order.status != OrderStatus::InTransit
            || order.deliver_to.is_none()
            || !order.shipment.stops.is_empty()
        {
            return Ok(());
        }
        let payload = match (found, shown) {
            (Some(found), shown) if shown.is_none_or(|shown| shown.at < found.at) => {
                let mut payload = json!({"stopId":DELIVER_TO,"coordinates":found.coordinates});
                // The buyer may have typed an address without a map point; the seller
                // found it to book the courier.
                let known = order
                    .deliver_to
                    .as_ref()
                    .is_some_and(|p| p.coordinates.is_some());
                if let Some(home) = job.shipment.stops.last().and_then(|stop| stop.coordinates)
                    && !known
                {
                    payload["destination"] = json!(home);
                }
                payload
            }
            (None, Some(shown)) if shown.courier_pubkey == owner => Value::Null,
            _ => return Ok(()),
        };
        self.local(id, "location", payload, owner, device, now)
    }
    fn local(
        &mut self,
        id: &str,
        action: &str,
        payload: Value,
        owner: &str,
        device: &str,
        now: u64,
    ) -> Result<()> {
        let previous = self.records.get(id);
        let mut event = Envelope {
            v: 1,
            id: id.into(),
            op_id: Uuid::new_v4().to_string(),
            seq: previous
                .and_then(|r| r.clocks.get(&format!("{owner}:{device}")))
                .copied()
                .unwrap_or(0)
                + 1,
            at: now,
            action: action.into(),
            payload,
            snapshot: None,
            route_id: None,
        };
        if action == "route" {
            let mut order = previous.ok_or("Order not found")?.order.clone();
            order.shipment = parse(event.payload.clone())?;
            order.route_id = event.op_id.clone();
            event.snapshot = Some(order);
        }
        if matches!(action, "stop" | "location") {
            event.route_id = Some(previous.ok_or("Order not found")?.order.route_id.clone());
        }
        let (record, _) = apply_with_mint(
            previous,
            &event,
            owner,
            device,
            owner,
            now,
            self.developer_mint.as_deref(),
        )?;
        if matches!(role(&record.order, owner), Some("buyer" | "seller")) && action != "location" {
            event.snapshot = Some(snapshot_with_mint(
                record.order.clone(),
                self.developer_mint.as_deref(),
            )?);
        }
        require(
            previous.is_some() || self.records.len() < MAX_ORDERS,
            "The local order limit has been reached",
        )?;
        let peers: Vec<_> = recipients(&record.order)
            .into_iter()
            .filter(|p| p != owner)
            .collect();
        let retired: BTreeSet<_> = self
            .jobs
            .iter()
            .filter(|j| {
                j.order_id == id
                    && (!peers.contains(&j.recipient)
                        || (j.action == "location"
                            && (action == "location" || record.order.status.terminal())))
            })
            .map(|j| j.id.clone())
            .collect();
        require(
            self.blocked.len() + retired.len() <= 4096
                && self.jobs.len() - retired.len() + peers.len() <= MAX_JOBS,
            "The private delivery queue is full",
        )?;
        let mut jobs = Vec::new();
        let mut ephemeral = Vec::new();
        // A courier has no part in the money between the buyer and the seller.
        let party = |peer: &String| [&record.order.buyer, &record.order.seller].contains(&peer);
        for peer in peers
            .into_iter()
            .filter(|peer| action != "took-back" || party(peer))
        {
            let mut shared = event.clone();
            if peer != record.order.seller
                && peer != record.order.buyer
                && let Some(snapshot) = &mut shared.snapshot
            {
                snapshot.escrow = OrderEscrow::default();
                snapshot.recipient_handoff = None;
                snapshot.deliver_to = None;
            }
            let wire = serde_json::to_string(&shared).map_err(|_| "Invalid order update")?;
            require(wire.len() <= 24_000, "Order details are too large")?;
            let mut rumor = UnsignedEvent::from_json(json!({"kind":14,"pubkey":device,"created_at":now,"content":message_text(&event,&record.order),"tags":[["p",peer],[ORDER_TAG,wire_version(&shared),wire],["ms",(now*1000).to_string()]]}).to_string()).map_err(|_| "Invalid private order message")?;
            if action == "location" && !event.payload.is_null() {
                rumor.tags.push(
                    nostr::Tag::parse([
                        "expiration",
                        &now.saturating_add(LOCATION_TTL).to_string(),
                    ])
                    .map_err(|_| "Invalid location expiry")?,
                );
            }
            rumor.ensure_id();
            if action == "location" {
                ephemeral.push(Ephemeral {
                    id: rumor.id.ok_or("Missing location identity")?.to_hex(),
                    order_id: id.into(),
                    op_id: event.op_id.clone(),
                    expires_at: if event.payload.is_null() {
                        0
                    } else {
                        now.saturating_add(LOCATION_TTL)
                    },
                });
            }
            jobs.push(Job {
                id: rumor.id.ok_or("Missing order message identity")?.to_hex(),
                order_id: id.into(),
                recipient: peer,
                rumor,
                action: action.into(),
                handed: false,
            });
        }
        require(
            self.ephemeral.len() + ephemeral.len() <= 4096,
            "The private tracking queue is full",
        )?;
        self.ephemeral.extend(ephemeral);
        self.jobs.retain(|j| !retired.contains(&j.id));
        self.blocked.extend(retired);
        self.jobs.extend(jobs);
        self.records.insert(id.into(), record);
        Ok(())
    }
    pub fn archive(&mut self, id: &str, archived: bool) -> Result<()> {
        self.records.get_mut(id).ok_or("Order not found")?.archived = archived;
        Ok(())
    }
    pub fn receive(
        &mut self,
        rumor: &UnsignedEvent,
        sender: &str,
        device: &str,
        owner: &str,
        now: u64,
    ) -> Option<(String, bool)> {
        let event = decode(rumor)?;
        let previous = self.records.get(&event.id);
        let applied = apply_with_mint(
            previous,
            &event,
            sender,
            device,
            owner,
            now,
            self.developer_mint.as_deref(),
        );
        const MAX_PENDING: usize = 64;
        const MAX_PENDING_PER_PEER: usize = 8;
        const MAX_UNSOLICITED_REQUESTS: usize = 32;
        const MAX_UNSOLICITED_PER_PEER: usize = 4;
        let is_unsolicited = |r: &Record| {
            r.order.buyer != owner
                && r.order.status == OrderStatus::Requested
                && r.order.payment.is_none()
                && r.order.pickup_authorization.is_none()
                && r.order.route_id.is_empty()
                && r.order.shipment.stops.is_empty()
                && r.delivery_order_id.is_none()
                && r.source_order_id.is_none()
                && r.checked_handoffs.is_empty()
        };
        let Ok((record, changed)) = applied else {
            if previous.is_none()
                && !matches!(event.action.as_str(), "request" | "location")
                && event.at <= now.saturating_add(300)
                && now.saturating_sub(event.at) <= PENDING_TTL
                && hex(sender)
                && hex(device)
                && event.v == 1
                && uuid(&event.op_id)
                && (1..=1_000_000_000).contains(&event.seq)
            {
                let claimed =
                    snapshot_with_mint(event.snapshot.clone()?, self.developer_mint.as_deref())
                        .ok()?;
                if claimed.id == event.id
                    && ((sender == claimed.seller && owner == claimed.buyer)
                        || (sender == claimed.buyer
                            && owner == claimed.seller
                            && event.action == "status"
                            && event.payload["status"] == "cancelled"))
                {
                    self.pending
                        .retain(|p| now.saturating_sub(p.event.at) <= PENDING_TTL);
                    if !self.pending.iter().any(|p| p.event.op_id == event.op_id) {
                        while self.pending.iter().filter(|p| p.sender == sender).count()
                            >= MAX_PENDING_PER_PEER
                        {
                            if let Some(pos) = self.pending.iter().position(|p| p.sender == sender)
                            {
                                self.pending.remove(pos);
                            } else {
                                break;
                            }
                        }
                        while self.pending.len() >= MAX_PENDING {
                            self.pending.remove(0);
                        }
                        self.pending.push(Pending {
                            event,
                            sender: sender.into(),
                            device: device.into(),
                        });
                    }
                }
            }
            return None;
        };
        if !changed {
            return None;
        }
        if previous.is_none() {
            if is_unsolicited(&record) {
                while self
                    .records
                    .values()
                    .filter(|r| is_unsolicited(r) && r.order.buyer == record.order.buyer)
                    .count()
                    >= MAX_UNSOLICITED_PER_PEER
                {
                    if let Some(drop_id) = self
                        .records
                        .iter()
                        .filter(|(_, r)| is_unsolicited(r) && r.order.buyer == record.order.buyer)
                        .min_by_key(|(_, r)| r.order.created_at)
                        .map(|(k, _)| k.clone())
                    {
                        self.records.remove(&drop_id);
                    } else {
                        break;
                    }
                }
                while self.records.values().filter(|r| is_unsolicited(r)).count()
                    >= MAX_UNSOLICITED_REQUESTS
                {
                    if let Some(drop_id) = self
                        .records
                        .iter()
                        .filter(|(_, r)| is_unsolicited(r))
                        .min_by_key(|(_, r)| r.order.created_at)
                        .map(|(k, _)| k.clone())
                    {
                        self.records.remove(&drop_id);
                    } else {
                        break;
                    }
                }
            }
            if self.records.len() >= MAX_ORDERS {
                let drop_id = self
                    .records
                    .iter()
                    .filter(|(_, r)| is_unsolicited(r))
                    .min_by_key(|(_, r)| r.order.created_at)
                    .map(|(k, _)| k.clone())?;
                self.records.remove(&drop_id);
            }
        }
        self.keep(event.id.clone(), record, owner, now);
        Some((event.id, event.action == "location"))
    }
    /// Stores an order after the steps that came in before it.
    fn keep(&mut self, id: String, mut record: Record, owner: &str, now: u64) {
        self.pending
            .retain(|p| now.saturating_sub(p.event.at) <= PENDING_TTL);
        let mut pending: Vec<_> = self
            .pending
            .iter()
            .filter(|p| p.event.id == id)
            .cloned()
            .collect();
        pending.sort_by(|a, b| {
            a.event
                .at
                .cmp(&b.event.at)
                .then(a.event.seq.cmp(&b.event.seq))
                .then(a.event.op_id.cmp(&b.event.op_id))
        });
        for item in pending {
            if let Ok((next, _)) = apply_with_mint(
                Some(&record),
                &item.event,
                &item.sender,
                &item.device,
                owner,
                now,
                self.developer_mint.as_deref(),
            ) {
                record = next;
            }
        }
        self.pending.retain(|p| p.event.id != id);
        if record.order.status.terminal() {
            let retired = self
                .jobs
                .iter()
                .filter(|job| job.order_id == id && job.action == "location")
                .map(|job| job.id.clone())
                .collect::<Vec<_>>();
            self.blocked.extend(retired);
            self.jobs
                .retain(|job| job.order_id != id || job.action != "location");
        }
        self.records.insert(id, record);
    }
    pub(crate) fn can_publish(&self, id: &str) -> bool {
        self.can_publish_at(id, crate::listing::now())
    }
    pub(crate) fn oldest_created_at(&self) -> Option<u64> {
        self.records.values().map(|r| r.order.created_at).min()
    }
    #[cfg(test)]
    pub(crate) fn backdate_for_test(&mut self, seconds: u64) {
        for record in self.records.values_mut() {
            record.order.created_at = record.order.created_at.saturating_sub(seconds);
            record.order.updated_at = record.order.updated_at.saturating_sub(seconds);
        }
    }
    pub(crate) fn next_expiry(&self, at: u64) -> Option<u64> {
        self.records
            .values()
            .flat_map(|r| {
                [
                    r.order
                        .shipment
                        .location
                        .as_ref()
                        .map(|p| p.at.saturating_add(LOCATION_TTL)),
                    r.pickup_receipt
                        .as_ref()
                        .and_then(pickup_receipt::Saved::expires_at),
                ]
            })
            .flatten()
            .chain(self.ephemeral.iter().map(|item| item.expires_at))
            .filter(|&t| t > at)
            .min()
    }
    fn can_publish_at(&self, id: &str, now: u64) -> bool {
        if self.blocked.contains(id) {
            return false;
        }
        let Some(item) = self.ephemeral.iter().find(|item| item.id == id) else {
            return true;
        };
        let Some(record) = self.records.get(&item.order_id) else {
            return false;
        };
        !record.order.status.terminal()
            && self
                .ephemeral
                .iter()
                .rev()
                .find(|other| other.order_id == item.order_id)
                .is_some_and(|latest| latest.op_id == item.op_id)
            && (item.expires_at == 0 || now < item.expires_at)
    }
    pub(crate) fn prune(&mut self, now: u64) {
        let retired = self
            .jobs
            .iter()
            .filter(|job| job.action == "location" && !self.can_publish_at(&job.id, now))
            .map(|job| job.id.clone())
            .collect::<BTreeSet<_>>();
        self.jobs.retain(|job| !retired.contains(&job.id));
        self.pending
            .retain(|p| now.saturating_sub(p.event.at) <= 7 * 86_400);
    }
    pub(crate) fn sent(&mut self, id: &str, recipient: &str) {
        self.jobs.retain(|j| j.id != id || j.recipient != recipient);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn order_items_pin_the_listing_revision_by_event_id() {
        let item: OrderItem = serde_json::from_value(serde_json::json!({"id":"a:b","title":"Mittens","price":"1","currency":"SATS","quantity":1,"eventId":"ab".repeat(32)})).unwrap();
        assert_eq!(item.event_id.as_deref(), Some("ab".repeat(32).as_str()));
        assert_eq!(
            serde_json::to_value(&item).unwrap()["eventId"],
            "ab".repeat(32)
        );
        let legacy: OrderItem = serde_json::from_value(serde_json::json!({"id":"a:b","title":"Mittens","price":"1","currency":"SATS","quantity":1})).unwrap();
        assert!(
            legacy.event_id.is_none()
                && serde_json::to_value(&legacy)
                    .unwrap()
                    .get("eventId")
                    .is_none()
        );
    }
    fn listing(seller: &str) -> crate::model::Listing {
        serde_json::from_value(json!({"id":format!("{seller}:lamp"),"author":seller,"title":"Lamp","description":"","side":"offer","price":"12","currency":"EUR","location":"","category":"goods","image_url":null,"created_at":1000,"expires_at":null,"status":"active","saved":false,"mine":false,"delivery":"sent","relevance":null})).unwrap()
    }
    fn take(book: &OrderBook, action: &str, recipient: &str) -> UnsignedEvent {
        book.jobs
            .iter()
            .rev()
            .find(|j| j.action == action && j.recipient == recipient)
            .unwrap()
            .rumor
            .clone()
    }
    fn receive(book: &mut OrderBook, event: &UnsignedEvent, sender: &str, owner: &str) -> bool {
        book.receive(event, sender, sender, owner, 1000).is_some()
    }
    #[test]
    fn recipient_scans_work_offline_are_local_and_cannot_be_reused() {
        use nostr::{Keys, SecretKey};
        let vector: Value =
            serde_json::from_str(include_str!("../../../shared/handoff-vector.json")).unwrap();
        let device = Keys::new(SecretKey::from_slice(&[7; 32]).unwrap());
        let buyer = device.public_key().to_hex();
        let seller = Keys::generate().public_key().to_hex();
        let wrong_device = Keys::generate();
        let handoff = RecipientHandoff {
            id: vector["id"].as_str().unwrap().into(),
            key: vector["key"].as_str().unwrap().into(),
        };
        let pass = vector["pass"].as_str().unwrap();
        let at = vector["createdAt"].as_u64().unwrap();
        let mut shopper = OrderBook::default();
        let mut merchant = OrderBook::default();
        let mut place = |handoff| {
            let id = shopper
                .request_basket(
                    &[(listing(&seller), 1)],
                    "",
                    Some(Fulfillment::Pickup),
                    None,
                    Some(handoff),
                    &buyer,
                    &buyer,
                    1000,
                )
                .unwrap();
            assert!(receive(
                &mut merchant,
                &take(&shopper, "request", &seller),
                &buyer,
                &seller
            ));
            assert!(
                merchant
                    .verify_handoff(&id, &seller, HandoffKind::Pickup, pass, at)
                    .is_err()
            );
            merchant
                .update(&id, json!({"status":"accepted"}), &seller, &seller, 1000)
                .unwrap();
            assert!(receive(
                &mut shopper,
                &take(&merchant, "status", &buyer),
                &seller,
                &buyer
            ));
            id
        };
        let first = place(handoff.clone());
        let replay = place(handoff.clone()); // Another request deliberately reuses the verification scope.
        let unrelated = place(RecipientHandoff::create(&device).unwrap());
        let kind = HandoffKind::Pickup;
        let fresh = shopper
            .show_handoff(&first, &buyer, kind, &device, None, at)
            .unwrap();
        assert!(
            !fresh.contains(&buyer) && !fresh.contains(&seller) && !fresh.contains(&handoff.key)
        );
        assert!(
            shopper
                .show_handoff(&first, &buyer, kind, &wrong_device, None, at)
                .is_err()
        );
        let offered = |keys| {
            let mut views = shopper.views(&buyer, &buyer, at);
            let cache = std::cell::RefCell::new(std::collections::HashMap::new());
            shopper.own_codes(&mut views, &buyer, keys, None, &cache);
            let view = views.into_iter().find(|v| v.order.id == first).unwrap();
            (view.handoffs.len(), view.code_hint)
        };
        assert_eq!(offered(&device), (1, None));
        let (codes, hint) = offered(&wrong_device);
        assert_eq!(codes, 0, "a code this device cannot make is not offered");
        assert_eq!(
            hint.as_deref(),
            Some("Your code is on the device you ordered with.")
        );
        assert!(
            merchant
                .verify_handoff(&first, &buyer, kind, pass, at)
                .is_err()
        );
        assert!(
            merchant
                .verify_handoff(&first, &seller, HandoffKind::Dropoff, pass, at)
                .is_err()
        );
        assert!(
            merchant
                .verify_handoff(&unrelated, &seller, kind, pass, at)
                .is_err()
        );
        assert!(
            merchant
                .verify_handoff(&first, &seller, kind, pass, at + 121)
                .is_err()
        );
        assert!(
            merchant
                .verify_handoff(&first, &seller, kind, pass, at - 16)
                .is_err()
        );
        assert!(
            merchant
                .verify_handoff(
                    &first,
                    &seller,
                    kind,
                    &pass.replace("ca4d7bb2", "ca4d7bb3"),
                    at
                )
                .is_err()
        );
        assert!(
            merchant
                .verify_handoff(
                    &first,
                    &seller,
                    kind,
                    &pass.replace(":1700000000:", ":1700000000:extra:"),
                    at
                )
                .is_err()
        );
        let jobs = merchant.jobs.len();
        merchant
            .verify_handoff(&first, &seller, kind, pass, at)
            .unwrap();
        assert_eq!(merchant.jobs.len(), jobs);
        let persisted = serde_json::to_string(&merchant).unwrap();
        assert!(!persisted.contains(pass));
        let mut reopened: OrderBook = serde_json::from_str(&persisted).unwrap();
        assert!(
            reopened
                .verify_handoff(&first, &seller, kind, &fresh, at)
                .is_err()
        );
        assert!(
            reopened
                .verify_handoff(&replay, &seller, kind, &fresh, at)
                .is_err()
        );
        assert_eq!(
            reopened.records[&first].handoff_views(&seller)[0].action,
            HandoffAction::Checked
        );
        assert_eq!(reopened.records[&first].order.status, OrderStatus::Accepted);
        assert!(reopened.records[&first].order.payment.is_none());
        reopened
            .update(&first, json!({"status":"delivered"}), &seller, &seller, at)
            .unwrap();
        assert_eq!(
            reopened.records[&first].handoff_views(&seller)[0].action,
            HandoffAction::Checked
        );
        assert!(
            reopened
                .verify_handoff(&first, &seller, kind, pass, at)
                .is_err()
        );
    }

    #[test]
    fn merchant_booked_courier_scans_anonymous_recipient_and_shows_separate_pickup_pass() {
        use nostr::Keys;
        let customer = Keys::generate();
        let provider = Keys::generate();
        let buyer = customer.public_key().to_hex();
        let seller = Keys::generate().public_key().to_hex();
        let courier = provider.public_key().to_hex();
        let mut shopper = OrderBook::default();
        let mut merchant = OrderBook::default();
        let mut driver = OrderBook::default();
        let recipient = RecipientHandoff::create(&customer).unwrap();
        let id = shopper
            .request_basket(
                &[(listing(&seller), 2)],
                "private item details",
                Some(Fulfillment::MerchantDelivery),
                None,
                Some(recipient.clone()),
                &buyer,
                &buyer,
                1000,
            )
            .unwrap();
        assert!(receive(
            &mut merchant,
            &take(&shopper, "request", &seller),
            &buyer,
            &seller
        ));
        merchant
            .update(&id, json!({"status":"accepted"}), &seller, &seller, 1000)
            .unwrap();
        assert!(receive(
            &mut shopper,
            &take(&merchant, "status", &buyer),
            &seller,
            &buyer
        ));
        let mut service = listing(&courier);
        service.tags = vec!["parcel".into()];
        let place = DeliveryPlace {
            label: "counter".into(),
            address: "test place".into(),
            coordinates: None,
        };
        let job = merchant
            .book_delivery(
                &id,
                &service,
                place.clone(),
                Some(place),
                "What it is".into(),
                &seller,
                &seller,
                1000,
            )
            .unwrap();
        let request = take(&merchant, "request", &courier);
        assert!(
            !request.as_json().contains(&buyer)
                && !request.as_json().contains(&id)
                && !request.as_json().contains("private item details")
        );
        assert!(receive(&mut driver, &request, &seller, &courier));
        assert_eq!(driver.records[&job].order.note, "What it is");
        driver
            .update(&job, json!({"status":"accepted"}), &courier, &courier, 1000)
            .unwrap();
        let pickup = driver
            .show_handoff(
                &job,
                &courier,
                HandoffKind::Pickup,
                &provider,
                Some(&provider),
                1000,
            )
            .unwrap();
        let dropoff = shopper
            .show_handoff(&id, &buyer, HandoffKind::Dropoff, &customer, None, 1000)
            .unwrap();
        assert!(
            driver
                .verify_handoff(&job, &courier, HandoffKind::Dropoff, &pickup, 1000)
                .is_err()
        );
        assert!(
            merchant
                .verify_handoff(&id, &seller, HandoffKind::Dropoff, &dropoff, 1000)
                .is_err()
        );
        merchant
            .verify_handoff(&id, &seller, HandoffKind::Pickup, &pickup, 1000)
            .unwrap();
        let mut told = driver.clone();
        driver
            .verify_handoff(&job, &courier, HandoffKind::Dropoff, &dropoff, 1000)
            .unwrap();
        // Checking the courier's code at the counter also moves the courier's own page on.
        let accepted = take(&told, "status", &seller);
        let routed = take(&told, "route", &seller);
        for update in [&accepted, &routed] {
            assert!(receive(&mut merchant, update, &courier, &seller));
        }
        merchant.follow_deliveries(&seller, &seller, 1000).unwrap();
        let handed = take(&merchant, "status", &courier);
        assert!(receive(&mut told, &handed, &seller, &courier));
        told.follow_deliveries(&courier, &courier, 1000).unwrap();
        let moving = &told.records[&job].order;
        assert_eq!(moving.status, OrderStatus::InTransit);
        let stops = moving.shipment.stops.iter().map(|stop| &stop.status);
        assert!(stops.eq([&StopStatus::Completed, &StopStatus::Pending]));
        let queued = told.jobs.len();
        told.follow_deliveries(&courier, &courier, 1000).unwrap();
        assert_eq!(told.jobs.len(), queued);
        // What was checked is said once: the shop's order is on its way, the courier's job done.
        merchant.follow_deliveries(&seller, &seller, 1000).unwrap();
        driver.follow_deliveries(&courier, &courier, 1000).unwrap();
        assert_eq!(merchant.records[&id].order.status, OrderStatus::InTransit);
        let done = &driver.records[&job].order;
        assert_eq!(done.status, OrderStatus::Delivered);
        assert!(
            done.shipment
                .stops
                .iter()
                .all(|stop| stop.status == StopStatus::Completed)
        );
        let queued = driver.jobs.len();
        driver.follow_deliveries(&courier, &courier, 1000).unwrap();
        assert_eq!(driver.jobs.len(), queued);
    }

    #[test]
    fn escrow_checkout_is_idempotent_private_and_cannot_request_direct_payment() {
        let buyer = "a".repeat(64);
        let seller = "b".repeat(64);
        let provider = "c".repeat(64);
        let courier = "d".repeat(64);
        let link = OrderEscrow {
            escrow_trade_id: Some("4".repeat(64)),
            escrow_provider: Some(provider.clone()),
        };
        let mut goods = listing(&seller);
        let mut b = OrderBook::default();
        let mut m = OrderBook::default();
        let mut c = OrderBook::default();
        let request = |book: &mut OrderBook, listing: &crate::model::Listing, quantity, link| {
            book.request_with_escrow(
                listing,
                quantity,
                "Ring twice",
                None,
                link,
                None,
                None,
                None,
                &buyer,
                &buyer,
                1000,
            )
        };
        assert!(request(&mut b, &goods, 2, link.clone()).is_err());
        goods.escrow = Some(crate::escrow::Offer::Goods);
        let id = request(&mut b, &goods, 2, link.clone()).unwrap();
        let mut b: OrderBook = serde_json::from_value(json!(b)).unwrap();
        assert_eq!(id, request(&mut b, &goods, 2, link.clone()).unwrap());
        assert!(request(&mut b, &goods, 1, link.clone()).is_err());
        assert_eq!(b.jobs.len(), 1);
        let request = take(&b, "request", &seller);
        assert!(
            request
                .tags
                .iter()
                .any(|t| t.as_slice()[0] == ORDER_TAG && t.as_slice()[1] == "2")
        );
        assert!(receive(&mut m, &request, &buyer, &seller));
        assert_eq!(m.get(&id).unwrap().escrow, link);
        assert!(m.update(&id,json!({"payment":{"mint":"https://testnut.cashu.space","amount":"12","unit":"sat","status":"requested"}}),&seller,&seller,1000).is_err());
        assert!(b.buyer_payment_request(&id, &buyer).is_err());
        m.update(&id, json!({"status":"accepted"}), &seller, &seller, 1000)
            .unwrap();
        m.update(
            &id,
            json!({"shipment":{"stops":[{"id":"pickup","courierPubkey":courier}]}}),
            &seller,
            &seller,
            1000,
        )
        .unwrap();
        let routed = take(&m, "route", &courier);
        assert!(!routed.as_json().contains(&provider));
        assert!(!routed.as_json().contains("escrowTradeId"));
        assert!(receive(&mut c, &routed, &seller, &courier));
        assert!(receive(&mut b, &take(&m, "route", &buyer), &seller, &buyer));
        assert_eq!(b.get(&id).unwrap().escrow, link);
        let mut wrong = decode(&take(&m, "route", &buyer)).unwrap();
        wrong.seq += 1;
        wrong.snapshot.as_mut().unwrap().escrow.escrow_provider = Some("e".repeat(64));
        assert!(apply(b.records.get(&id), &wrong, &seller, &seller, &buyer, 1000).is_err());
    }
    #[test]
    fn stopping_location_after_completion_is_safe_and_role_scoped() {
        let buyer = "a".repeat(64);
        let seller = "b".repeat(64);
        let courier = "c".repeat(64);
        let mut b = OrderBook::default();
        let mut s = OrderBook::default();
        let mut c = OrderBook::default();
        let id = b
            .request(&listing(&seller), 1, "", &buyer, &buyer, 1000)
            .unwrap();
        assert!(receive(
            &mut s,
            &take(&b, "request", &seller),
            &buyer,
            &seller
        ));
        s.update(&id, json!({"status":"accepted"}), &seller, &seller, 1000)
            .unwrap();
        s.update(
            &id,
            json!({"shipment":{"stops":[{"id":"pickup","label":"Shop","courierPubkey":courier}]}}),
            &seller,
            &seller,
            1000,
        )
        .unwrap();
        assert!(receive(
            &mut c,
            &take(&s, "route", &courier),
            &seller,
            &courier
        ));
        s.update(&id, json!({"status":"delivered"}), &seller, &seller, 1000)
            .unwrap();
        assert!(receive(
            &mut c,
            &take(&s, "status", &courier),
            &seller,
            &courier
        ));
        c.update(&id, json!({"location":null}), &courier, &courier, 1000)
            .unwrap();
        s.update(&id, json!({"location":null}), &seller, &seller, 1000)
            .unwrap();
        assert!(
            c.update(
                &id,
                json!({"stopId":"pickup","status":"arrived"}),
                &courier,
                &courier,
                1000
            )
            .is_err()
        );
        assert!(
            c.update(
                &id,
                json!({"location":{"stopId":"pickup","coordinates":[25.,61.]}}),
                &courier,
                &courier,
                1000
            )
            .is_err()
        );
        assert!(
            s.update(&id, json!({"location":null}), &buyer, &buyer, 1000)
                .is_err()
        );
    }
    #[test]
    fn route_reordering_roles_device_clocks_and_fresh_positions() {
        let buyer = "a".repeat(64);
        let seller = "b".repeat(64);
        let courier = "c".repeat(64);
        let outsider = "d".repeat(64);
        let mut b = OrderBook::default();
        let mut s = OrderBook::default();
        let mut c = OrderBook::default();
        let id = b
            .request(&listing(&seller), 2, "Please call", &buyer, &buyer, 1000)
            .unwrap();
        let request = take(&b, "request", &seller);
        assert!(!receive(&mut s, &request, &outsider, &seller));
        assert!(receive(&mut s, &request, &buyer, &seller));
        s.update(&id, json!({"status":"accepted"}), &seller, &seller, 1000)
            .unwrap();
        let accepted = take(&s, "status", &buyer);
        s.update(&id,json!({"shipment":{"stops":[{"id":"pickup","label":"Shop","address":"Private address","coordinates":[24.,60.],"courierPubkey":courier}]}}),&seller,&seller,1000).unwrap();
        let route = take(&s, "route", &buyer);
        assert!(receive(&mut b, &route, &seller, &buyer));
        assert!(!receive(&mut b, &accepted, &seller, &buyer));
        assert_eq!(
            b.views(&buyer, &buyer, 1000)[0].order.status,
            OrderStatus::Accepted
        );
        assert!(!receive(
            &mut c,
            &take(&s, "route", &courier),
            &buyer,
            &courier
        ));
        assert!(receive(
            &mut c,
            &take(&s, "route", &courier),
            &seller,
            &courier
        ));
        assert!(
            c.update(&id, json!({"status":"delivered"}), &courier, &courier, 1000)
                .is_err()
        );
        c.update(
            &id,
            json!({"stopId":"pickup","status":"arrived"}),
            &courier,
            &courier,
            1000,
        )
        .unwrap();
        assert!(receive(&mut b, &take(&c, "stop", &buyer), &courier, &buyer));
        c.update(
            &id,
            json!({"location":{"stopId":"pickup","coordinates":[25.,61.]}}),
            &courier,
            &courier,
            1000,
        )
        .unwrap();
        let mut location = decode(&take(&c, "location", &buyer)).unwrap();
        location.op_id = Uuid::new_v4().to_string();
        location.seq += 1;
        location.action = "location".into();
        location.payload = json!({"stopId":"pickup","coordinates":[25.,61.]});
        let current = b.records.get(&id).unwrap();
        let (position, _) =
            apply(Some(current), &location, &courier, &courier, &buyer, 1000).unwrap();
        b.records.insert(id.clone(), position);
        assert!(b.views(&buyer, &buyer, 1119)[0].location_fresh);
        assert!(
            b.views(&buyer, &buyer, 1120)[0]
                .order
                .shipment
                .location
                .is_none()
        );
        assert!(
            !apply(
                b.records.get(&id),
                &Envelope {
                    seq: 3,
                    at: 880,
                    ..location.clone()
                },
                &courier,
                &courier,
                &buyer,
                1000
            )
            .unwrap()
            .1
        );
        let mut removed = route.clone();
        let mut changed = decode(&removed).unwrap();
        changed.seq = 3;
        changed.op_id = Uuid::new_v4().to_string();
        changed.payload["stops"][0]["courierPubkey"] = json!(outsider);
        changed.snapshot.as_mut().unwrap().shipment.stops[0].courier_pubkey =
            Some(outsider.clone());
        removed.tags = nostr::Tags::parse(vec![vec![
            ORDER_TAG.to_string(),
            "1".into(),
            serde_json::to_string(&changed).unwrap(),
        ]])
        .unwrap();
        assert!(receive(&mut b, &removed, &seller, &buyer));
        assert!(
            apply(
                b.records.get(&id),
                &Envelope { seq: 4, ..location },
                &courier,
                &courier,
                &buyer,
                1000
            )
            .is_err()
        );
    }
    #[test]
    fn dependent_status_waits_for_authentic_request_and_clocks_are_per_device() {
        let buyer = "a".repeat(64);
        let seller = "b".repeat(64);
        let sibling = "c".repeat(64);
        let mut b = OrderBook::default();
        let mut s = OrderBook::default();
        let mut sibling_book = OrderBook::default();
        let id = b
            .request(&listing(&seller), 1, "", &buyer, &buyer, 1000)
            .unwrap();
        let request = take(&b, "request", &seller);
        receive(&mut s, &request, &buyer, &seller);
        s.update(&id, json!({"status":"accepted"}), &seller, &seller, 1000)
            .unwrap();
        let accepted = take(&s, "status", &buyer);
        assert!(!receive(&mut sibling_book, &accepted, &seller, &buyer));
        assert!(sibling_book.views(&buyer, &buyer, 1000).is_empty());
        assert!(receive(&mut sibling_book, &request, &buyer, &buyer));
        assert_eq!(
            sibling_book.views(&buyer, &sibling, 1000)[0].order.status,
            OrderStatus::Accepted
        );
        sibling_book
            .update(&id, json!({"status":"cancelled"}), &buyer, &sibling, 1000)
            .unwrap();
        let cancel = take(&sibling_book, "status", &seller);
        assert_eq!(
            sibling_book.views(&buyer, &sibling, 1000)[0].cancelled_by,
            Some(buyer.clone())
        );
        assert!(
            s.receive(&cancel, &buyer, &sibling, &seller, 1000)
                .is_some()
        );
        assert_eq!(
            s.views(&seller, &seller, 1000)[0].order.status,
            OrderStatus::Cancelled
        );
        let serialized = serde_json::to_string(&sibling_book).unwrap();
        let restored: OrderBook = serde_json::from_str(&serialized).unwrap();
        assert_eq!(restored.views(&buyer, &buyer, 1000)[0].sync, "queued");
    }
    #[test]
    fn rides_and_couriers_are_found_by_the_words_people_type() {
        let tags = |list: &[&str]| list.iter().map(|tag| tag.to_string()).collect::<Vec<_>>();
        let found = |list: &[&str], query: &str| {
            crate::literal_search::matches_literal_search(&transport_words(&tags(list)), query)
        };
        assert!(found(&["courier", "passenger"], "ride"));
        assert!(found(&["courier", "passenger"], "taxi"));
        assert!(!found(&["courier", "passenger"], "delivery"));
        assert!(found(&["courier", "parcel"], "courier"));
        assert!(!found(&["courier", "parcel"], "ride"));
        assert!(!found(&["bicycle"], "ride"));
        assert_eq!(transport_search_tag("taxi"), Some("passenger"));
        assert_eq!(transport_search_tag("delivery"), Some("parcel"));
        assert_eq!(transport_search_tag("bicycle"), None);
    }

    #[test]
    fn delivery_costs_what_the_listing_says_and_only_when_the_seller_delivers() {
        let [buyer, seller] = ["1", "2"].map(|c| c.repeat(64));
        let mut a = OrderBook::default();
        let priced = |price: &str, id: &str| {
            let mut listing = listing(&seller);
            listing.id = format!("{seller}:{id}");
            listing.delivery_cost = Some(crate::delivery_cost::DeliveryCost {
                price: price.into(),
                currency: listing.currency.clone(),
            });
            listing
        };
        let mut ask = |lines: &[(crate::model::Listing, u16)], how| {
            let id = a
                .request_basket(lines, "", how, None, None, &buyer, &buyer, 1000)
                .unwrap();
            a.get(&id).unwrap().clone()
        };
        let delivered = Some(Fulfillment::MerchantDelivery);
        let order = ask(&[(priced("5", "one"), 3)], delivered);
        assert_eq!(order.delivery_cost.as_ref().unwrap().price, "5");
        let unit = order.items[0].price.as_str();
        let currency = order.items[0].currency.as_str();
        assert_eq!(
            order.lines().collect::<Vec<_>>(),
            [(unit, currency, 3), ("5", currency, 1)],
            "once for the order, however many there are"
        );
        assert_eq!(
            serde_json::to_value(&order).unwrap()["deliveryCost"]["price"],
            "5"
        );
        let several = [(priced("5", "one"), 1), (priced("12", "two"), 1)];
        assert_eq!(ask(&several, delivered).delivery_cost.unwrap().price, "12");
        for how in [
            Some(Fulfillment::Pickup),
            Some(Fulfillment::BuyerCourier),
            None,
        ] {
            assert_eq!(ask(&several, how).delivery_cost, None, "{how:?}");
        }
        assert_eq!(ask(&[(listing(&seller), 1)], delivered).delivery_cost, None);

        // A made-up cost, or one on an order nobody delivers, is refused.
        let mut wrong = order.clone();
        wrong.fulfillment = Some(Fulfillment::Pickup);
        assert!(snapshot_with_mint(wrong, None).is_err());
        let mut wrong = order.clone();
        wrong.delivery_cost.as_mut().unwrap().price = "-5".into();
        assert!(snapshot_with_mint(wrong, None).is_err());
        // Nobody changes it afterwards, and an older app that leaves it out changes nothing.
        let mut other = order.clone();
        other.delivery_cost.as_mut().unwrap().price = "50".into();
        assert!(!immutable(&order, &other));
        other.delivery_cost = None;
        assert!(immutable(&order, &other));
    }
    #[test]
    fn a_couriers_taps_carry_the_order_along_and_a_declined_job_frees_it() {
        let [buyer, seller, courier] = ["1", "2", "3"].map(|c| c.repeat(64));
        let (mut a, mut b, mut c) = <(OrderBook, OrderBook, OrderBook)>::default();
        let pass = |from: &mut OrderBook, to: &mut OrderBook, sender: &str, owner: &str| {
            for job in std::mem::take(&mut from.jobs) {
                if job.recipient == owner {
                    receive(to, &job.rumor, sender, owner);
                } else {
                    from.jobs.push(job);
                }
            }
        };
        let place = |address: &str| DeliveryPlace {
            label: String::new(),
            address: address.into(),
            coordinates: None,
        };
        let mut service = listing(&courier);
        service.tags = vec!["courier".into(), "parcel".into()];
        let ask = |book: &mut OrderBook, how, address: Option<DeliveryPlace>| {
            let lines = [(listing(&seller), 1)];
            book.request_basket(&lines, "", Some(how), address, None, &buyer, &buyer, 1000)
        };
        let home = Some(place("Home street 1"));
        assert!(ask(&mut a, Fulfillment::Pickup, home.clone()).is_err());
        let id = ask(&mut a, Fulfillment::MerchantDelivery, home.clone()).unwrap();
        pass(&mut a, &mut b, &buyer, &seller);
        assert_eq!(b.records[&id].order.deliver_to, home);
        let status = |status: &str| json!({ "status": status });
        b.update(&id, status("accepted"), &seller, &seller, 1000)
            .unwrap();
        let book = |b: &mut OrderBook| {
            let shop = Some(place("Shop counter"));
            b.book_delivery(
                &id,
                &service,
                // The buyer's address has no map point; the seller finds it to book the courier.
                DeliveryPlace {
                    coordinates: Some([24.95, 60.18]),
                    ..place("Home street 1")
                },
                shop,
                String::new(),
                &seller,
                &seller,
                1000,
            )
        };
        let declined = book(&mut b).unwrap();
        pass(&mut b, &mut c, &seller, &courier);
        c.update(&declined, status("cancelled"), &courier, &courier, 1000)
            .unwrap();
        pass(&mut c, &mut b, &courier, &seller);
        assert!(book(&mut b).is_err());
        b.follow_deliveries(&seller, &seller, 1000).unwrap();
        let job = book(&mut b).unwrap();
        pass(&mut b, &mut c, &seller, &courier);
        c.update(&job, status("accepted"), &courier, &courier, 1000)
            .unwrap();
        let stops = |c: &OrderBook| -> Vec<_> {
            let stops = &c.records[&job].order.shipment.stops;
            stops
                .iter()
                .map(|s| (s.label.clone(), s.address.clone(), s.status.clone()))
                .collect()
        };
        let stop = |label: &str, address: &str, status| (label.into(), address.into(), status);
        assert_eq!(
            stops(&c),
            [
                stop("Pickup", "Shop counter", StopStatus::Pending),
                stop("Destination", "Home street 1", StopStatus::Pending)
            ]
        );
        let here = json!({"location": {"stopId": "pickup", "coordinates": [24.93, 60.16]}});
        c.update(&job, here, &courier, &courier, 1000).unwrap();
        c.update(&job, status("in-transit"), &courier, &courier, 1000)
            .unwrap();
        assert_eq!(stops(&c)[0].2, StopStatus::Completed);
        pass(&mut c, &mut b, &courier, &seller);
        // Whoever sets off is still where they just were.
        for book in [&c, &b] {
            let shipment = &book.records[&job].order.shipment;
            let place = shipment.location.as_ref().unwrap();
            assert_eq!(
                (place.coordinates, &place.stop_id),
                ([24.93, 60.16], &shipment.stops[1].id)
            );
        }
        let stop = json!({ "location": null });
        c.update(&job, stop, &courier, &courier, 1000).unwrap();
        pass(&mut c, &mut b, &courier, &seller);
        b.follow_deliveries(&seller, &seller, 1000).unwrap();
        pass(&mut b, &mut a, &seller, &buyer);
        assert_eq!(a.records[&id].order.status, OrderStatus::InTransit);
        // Whoever waits at home follows the parcel until the courier stops sharing.
        let destination = c.records[&job].order.shipment.stops[1].id.clone();
        let mut share = |b: &mut OrderBook, a: &mut OrderBook, location: Value| {
            let patch = json!({ "location": location });
            c.update(&job, patch, &courier, &courier, 1000).unwrap();
            pass(&mut c, b, &courier, &seller);
            b.follow_deliveries(&seller, &seller, 1000).unwrap();
            assert!(b.jobs.iter().all(|job| job.recipient == buyer));
            pass(b, a, &seller, &buyer);
            b.follow_deliveries(&seller, &seller, 1000).unwrap();
            assert!(b.jobs.is_empty(), "each position is passed on once");
            let view = a.views(&buyer, &buyer, 1000).remove(0);
            view.live.map(|live| (live.title, live.map.location))
        };
        let here = json!({"stopId": destination, "coordinates": [24.94, 60.17]});
        let (title, seen) = share(&mut b, &mut a, here).unwrap();
        let seen = seen.unwrap();
        assert_eq!((seen.coordinates, seen.at), ([24.94, 60.17], 1000));
        assert_eq!(title.as_deref(), Some("About 6 min away"));
        assert_eq!(share(&mut b, &mut a, Value::Null), None);
        c.update(&job, status("delivered"), &courier, &courier, 1000)
            .unwrap();
        assert!(stops(&c).iter().all(|s| s.2 == StopStatus::Completed));
        pass(&mut c, &mut b, &courier, &seller);
        b.follow_deliveries(&seller, &seller, 1000).unwrap();
        pass(&mut b, &mut a, &seller, &buyer);
        assert_eq!(a.records[&id].order.status, OrderStatus::Delivered);
        b.follow_deliveries(&seller, &seller, 1000).unwrap();
        assert!(b.jobs.is_empty(), "repeating it sends nothing");

        // A cancelled order calls off its courier, unless they already have it.
        for (stages, ends) in [
            (&[][..], OrderStatus::Cancelled),
            (&["accepted"][..], OrderStatus::Cancelled),
            (&["accepted", "in-transit"][..], OrderStatus::InTransit),
        ] {
            let id = ask(&mut a, Fulfillment::MerchantDelivery, home.clone()).unwrap();
            pass(&mut a, &mut b, &buyer, &seller);
            b.update(&id, status("accepted"), &seller, &seller, 1000)
                .unwrap();
            let to = place("Home street 1");
            let shop = Some(place("Shop counter"));
            let job = b
                .book_delivery(
                    &id,
                    &service,
                    to,
                    shop,
                    String::new(),
                    &seller,
                    &seller,
                    1000,
                )
                .unwrap();
            pass(&mut b, &mut c, &seller, &courier);
            for stage in stages {
                c.update(&job, status(stage), &courier, &courier, 1000)
                    .unwrap();
            }
            pass(&mut c, &mut b, &courier, &seller);
            pass(&mut b, &mut a, &seller, &buyer);
            a.update(&id, status("cancelled"), &buyer, &buyer, 1000)
                .unwrap();
            pass(&mut a, &mut b, &buyer, &seller);
            b.follow_deliveries(&seller, &seller, 1000).unwrap();
            pass(&mut b, &mut c, &seller, &courier);
            assert_eq!(c.records[&job].order.status, ends);
            assert_eq!(b.records[&job].order.status, ends);
            b.follow_deliveries(&seller, &seller, 1000).unwrap();
            assert!(b.jobs.is_empty(), "the courier hears it once");
        }
    }
    #[test]
    fn a_courier_who_cancels_on_the_way_hands_the_order_back_to_be_sent_again() {
        const NOW: u64 = 1000;
        let people = ["1", "2", "3"].map(|c| c.repeat(64));
        let [buyer, seller, courier] = [0, 1, 2];
        fn pass(books: &mut [OrderBook; 3], people: &[String; 3], from: usize, to: usize) {
            for job in std::mem::take(&mut books[from].jobs) {
                if job.recipient == people[to] {
                    let (book, rumor) = (&mut books[to], &job.rumor);
                    book.receive(rumor, &people[from], &people[from], &people[to], NOW);
                } else {
                    books[from].jobs.push(job);
                }
            }
        }
        fn say(books: &mut [OrderBook; 3], people: &[String; 3], who: usize, id: &str, to: &str) {
            let (me, status) = (&people[who], json!({"status":to}));
            books[who].update(id, status, me, me, NOW).unwrap();
        }
        fn follow(books: &mut [OrderBook; 3], people: &[String; 3], who: usize) {
            let me = &people[who];
            books[who].follow_deliveries(me, me, NOW).unwrap();
        }
        let place = |address: &str| DeliveryPlace {
            label: String::new(),
            address: address.into(),
            coordinates: None,
        };
        let mut service = listing(&people[courier]);
        service.tags = vec!["courier".into(), "parcel".into()];
        let hire = |books: &mut [OrderBook; 3], id: &str, organizer: usize| {
            let (me, home) = (&people[organizer], place("Home street 1"));
            let shop = (organizer == seller).then(|| place("Shop counter"));
            let job = books[organizer]
                .book_delivery(id, &service, home, shop, String::new(), me, me, NOW)
                .unwrap();
            pass(books, &people, organizer, courier);
            pass(books, &people, organizer, buyer + seller - organizer);
            say(books, &people, courier, &job, "accepted");
            pass(books, &people, courier, organizer);
            follow(books, &people, organizer);
            job
        };
        let start = |how: Fulfillment| {
            let mut books = <[OrderBook; 3]>::default();
            let organizer = if how == Fulfillment::BuyerCourier {
                buyer
            } else {
                seller
            };
            let home = (organizer == seller).then(|| place("Home street 1"));
            let (lines, me) = ([(listing(&people[seller]), 1)], &people[buyer]);
            let id = books[buyer]
                .request_basket(&lines, "", Some(how), home, None, me, me, NOW)
                .unwrap();
            pass(&mut books, &people, buyer, seller);
            say(&mut books, &people, seller, &id, "accepted");
            if organizer == buyer {
                let stop = json!({"id":"counter","label":"Shop","address":"Shop counter","status":"pending"});
                let (me, route) = (&people[seller], json!({"shipment":{"stops":[stop]}}));
                books[seller].update(&id, route, me, me, NOW).unwrap();
            }
            pass(&mut books, &people, seller, buyer);
            let job = hire(&mut books, &id, organizer);
            (books, id, job, organizer)
        };
        let seen = |books: &[OrderBook; 3], who: usize, id: &str| {
            let record = &books[who].records[id];
            (record.order.status.clone(), record.stranded)
        };
        use OrderStatus::{Accepted, Cancelled, InTransit};
        for how in [Fulfillment::MerchantDelivery, Fulfillment::BuyerCourier] {
            let (mut books, id, job, organizer) = start(how);
            let books = &mut books;
            say(books, &people, seller, &id, "in-transit");
            pass(books, &people, seller, buyer);
            assert_eq!(seen(books, buyer, &id), (InTransit, false));
            say(books, &people, courier, &job, "cancelled");
            pass(books, &people, courier, organizer);
            follow(books, &people, organizer);
            pass(books, &people, organizer, buyer + seller - organizer);
            for who in [buyer, seller] {
                assert_eq!(seen(books, who, &id), (Accepted, true));
                let record = &books[who].records[&id];
                assert!(record.order.pickup_authorization.is_none());
                assert!(record.delivery_order_id.is_none());
            }
            // The next courier takes it on, and nobody asks about the parcel any more.
            hire(books, &id, organizer);
            for who in [buyer, seller] {
                assert_eq!(seen(books, who, &id), (Accepted, false));
            }
            say(books, &people, seller, &id, "in-transit");
            pass(books, &people, seller, buyer);
            assert_eq!(seen(books, buyer, &id), (InTransit, false));
        }
        // Whoever cancels then hears that it is still out there.
        let (mut books, id, job, _) = start(Fulfillment::MerchantDelivery);
        say(&mut books, &people, seller, &id, "in-transit");
        pass(&mut books, &people, seller, buyer);
        say(&mut books, &people, courier, &job, "cancelled");
        pass(&mut books, &people, courier, seller);
        follow(&mut books, &people, seller);
        pass(&mut books, &people, seller, buyer);
        say(&mut books, &people, buyer, &id, "cancelled");
        pass(&mut books, &people, buyer, seller);
        for who in [buyer, seller] {
            // Whoever arranged it still hears which courier to ask.
            assert_eq!(seen(&books, who, &id), (Cancelled, true));
            assert!(books[who].records[&id].left);
        }
        // The buyer's courier drops out before the seller's word that it left arrives:
        // that word was about them.
        let (mut books, id, job, _) = start(Fulfillment::BuyerCourier);
        say(&mut books, &people, seller, &id, "in-transit");
        say(&mut books, &people, courier, &job, "cancelled");
        pass(&mut books, &people, courier, buyer);
        follow(&mut books, &people, buyer);
        pass(&mut books, &people, seller, buyer);
        assert_eq!(seen(&books, buyer, &id).0, Accepted);
        pass(&mut books, &people, buyer, seller);
        assert_eq!(seen(&books, seller, &id), (Accepted, true));
        say(&mut books, &people, seller, &id, "in-transit");
        pass(&mut books, &people, seller, buyer);
        assert_eq!(seen(&books, buyer, &id), (InTransit, false));
        // A buyer who missed everything in between still ends up where the seller is.
        let (mut books, id, job, _) = start(Fulfillment::MerchantDelivery);
        say(&mut books, &people, seller, &id, "in-transit");
        pass(&mut books, &people, seller, buyer);
        say(&mut books, &people, courier, &job, "cancelled");
        pass(&mut books, &people, courier, seller);
        follow(&mut books, &people, seller);
        books[seller].jobs.clear();
        let (me, home) = (&people[seller], place("Home street 1"));
        books[seller]
            .book_delivery(
                &id,
                &service,
                home,
                Some(place("Shop counter")),
                String::new(),
                me,
                me,
                NOW,
            )
            .unwrap();
        books[seller].jobs.clear();
        say(&mut books, &people, seller, &id, "in-transit");
        pass(&mut books, &people, seller, buyer);
        assert_eq!(seen(&books, buyer, &id), (InTransit, false));
        let now = |who: usize| books[who].records[&id].order.pickup_authorization.clone();
        assert_eq!(now(buyer), now(seller));
        // The buyer sees who comes, although somebody else booked them.
        let hired = now(buyer).unwrap().courier_pubkey;
        assert!(!books[buyer].participants().contains(&hired));
        assert!(books[buyer].people().contains(&hired));
    }
    #[test]
    fn every_offered_mint_can_be_asked_for_a_payment() {
        for mint in crate::mints::offered() {
            let asked = payment(
                parse(json!({"mint":mint,"amount":"8","unit":"sat","status":"requested"})).unwrap(),
                None,
            );
            assert_eq!(asked.unwrap().mint, mint);
        }
    }
    #[test]
    fn only_the_whole_payment_from_the_same_mint_counts_as_paid() {
        let due = OrderPayment {
            mint: "https://mint.example".into(),
            amount: "100".into(),
            unit: "sat".into(),
            status: PaymentStatus::Requested,
            missing: Vec::new(),
        };
        let paid = |mint: &str, amount: &str, unit: &str| crate::messaging::CashuPayment {
            token: String::new(),
            amount: amount.into(),
            mint: mint.into(),
            unit: unit.into(),
            status: "unverified".into(),
            coins: Vec::new(),
        };
        assert!(due.is_met_by(&paid("https://mint.example", "100", "sat")));
        assert!(due.is_met_by(&paid("https://mint.example", "101", "sat")));
        assert!(!due.is_met_by(&paid("https://mint.example", "99", "sat")));
        assert!(!due.is_met_by(&paid("https://other.example", "100", "sat")));
        assert!(!due.is_met_by(&paid("https://mint.example", "100", "usd")));
        assert!(!due.is_met_by(&paid("https://mint.example", "", "sat")));
        // Sending money back may cost a little of it.
        assert!(due.is_returned_by(&paid("https://mint.example", "88", "sat")));
        assert!(!due.is_returned_by(&paid("https://mint.example", "87", "sat")));
        assert!(!due.is_returned_by(&paid("https://other.example", "100", "sat")));
        for (amount, least) in [
            (1, 1),
            (10, 1),
            (13, 1),
            (24, 12),
            (1_000, 980),
            (1_000_000, 999_800),
        ] {
            assert_eq!(least_refund(amount), least, "{amount}");
        }
    }
    #[test]
    fn a_delivered_order_can_still_be_paid_but_a_cancelled_one_cannot() {
        let (buyer, seller) = ("a".repeat(64), "b".repeat(64));
        let request = json!({"payment":{"mint":"https://testnut.cashu.space","amount":"8","unit":"sat","status":"requested"}});
        for (finished, payable) in [("delivered", true), ("cancelled", false)] {
            let mut book = OrderBook::default();
            let mut shop = OrderBook::default();
            let id = book
                .request(&listing(&seller), 1, "", &buyer, &buyer, 1000)
                .unwrap();
            receive(&mut shop, &take(&book, "request", &seller), &buyer, &seller);
            shop.update(&id, json!({"status":"accepted"}), &seller, &seller, 1001)
                .unwrap();
            receive(&mut book, &take(&shop, "status", &buyer), &seller, &buyer);
            shop.update(&id, request.clone(), &seller, &seller, 1002)
                .unwrap();
            receive(&mut book, &take(&shop, "payment", &buyer), &seller, &buyer);
            shop.update(&id, json!({"status":finished}), &seller, &seller, 1003)
                .unwrap();
            receive(&mut book, &take(&shop, "status", &buyer), &seller, &buyer);
            assert_eq!(
                book.buyer_payment_request(&id, &buyer).is_ok(),
                payable,
                "{finished}"
            );
        }
    }
    #[test]
    fn earlier_orders_offer_their_addresses_and_couriers_again() {
        let me = "1".repeat(64);
        let place = |address: &str| json!({"label":"x","address":address});
        let view = |buyer: &str, seller: &str, at: u64, status: &str, change: Value| -> OrderView {
            let mut full = json!({"id":"o","buyer":buyer,"seller":seller,"items":[],"createdAt":at,
                "updatedAt":at,"shipment":{"stops":[]},"status":status,"archived":false,"sync":"sent",
                "locationFresh":false});
            for (name, value) in change.as_object().unwrap() {
                full[name] = value.clone();
            }
            serde_json::from_value(full).unwrap()
        };
        let job = |collected_from: &str| {
            json!({"deliveryRequest":{"pickup":place("Shop"),"destination":place("Buyer"),
                "collection":{"merchant":collected_from,"reference":"r"}}})
        };
        let orders = [
            view(
                &me,
                "shop",
                1,
                "delivered",
                json!({"deliverTo":place("Old home")}),
            ),
            view(
                &me,
                "shop",
                2,
                "accepted",
                json!({"deliverTo":place("Home")}),
            ),
            view(&me, "cora", 3, "delivered", job(&me)),
            view(&me, "finn", 4, "cancelled", job("someone else")),
            view(
                &me,
                "drew",
                4,
                "delivered",
                json!({"deliveryRequest":{"pickup":place("Home"),"destination":place("Airport"),"passengers":2}}),
            ),
            view(
                "someone",
                &me,
                5,
                "accepted",
                json!({"deliverTo":place("Their home")}),
            ),
        ];
        let found = used(&orders, &me, 10);
        assert_eq!(found.delivery.unwrap().address, "Home");
        assert_eq!(found.pickup.unwrap().address, "Shop");
        assert_eq!(found.couriers, ["cora"]);
        assert_eq!(used(&orders, "nobody", 10), Used::default());
        // Finn cancelled by themself, or this person did: only the first is a reason to look further.
        assert!(found.dropped.is_empty() && found.trip.is_none());
        let left = |by: &str, at: u64| {
            let mut gone = json!({"cancelledBy":by,"note":"A parcel. Two suitcases"});
            gone["deliveryRequest"] =
                json!({"pickup":place("Station"),"destination":place("Hotel"),"passengers":3});
            view(&me, "finn", at, "cancelled", gone)
        };
        let after = |more: OrderView, now: u64| {
            let mut all = orders.to_vec();
            all.push(more);
            used(&all, &me, now)
        };
        let found = after(left("finn", 6), 10);
        assert_eq!(found.dropped, ["finn"]);
        let trip = found.trip.unwrap();
        assert_eq!(
            (trip.destination.address.as_str(), trip.passengers),
            ("Hotel", Some(3))
        );
        assert_eq!(found.note, "Two suitcases");
        // Whoever cancelled it themself may book again without typing it all.
        let mine = after(left(&me, 6), 10);
        assert!(mine.dropped.is_empty() && mine.trip.is_some());
        assert_eq!(after(left("finn", 6), 90_000).trip, None);
        // Somebody else has been booked since, so the trip is taken care of.
        let mut all = orders.to_vec();
        all.push(left("finn", 6));
        all.push(view(&me, "cora", 7, "requested", job("someone else")));
        let found = used(&all, &me, 10);
        assert_eq!((found.dropped, found.trip), (vec!["finn".into()], None));
        // They finished a trip after the one they dropped.
        all.push(view(&me, "finn", 8, "delivered", job("someone else")));
        assert!(used(&all, &me, 10).dropped.is_empty());
    }
    #[test]
    fn merchant_books_private_parcel_without_charging_buyer_or_sharing_the_product() {
        let buyer = "1".repeat(64);
        let seller = "2".repeat(64);
        let courier = "3".repeat(64);
        let mut shopper = OrderBook::default();
        let mut merchant = OrderBook::default();
        let mut driver = OrderBook::default();
        let mut service = listing(&courier);
        service.tags = vec!["courier".into(), "parcel".into()];
        let place = |label: &str| DeliveryPlace {
            label: label.into(),
            address: format!("{label} private address"),
            coordinates: None,
        };
        for method in [
            Fulfillment::Pickup,
            Fulfillment::BuyerCourier,
            Fulfillment::MerchantDelivery,
        ] {
            let id = shopper
                .request_basket(
                    &[(listing(&seller), 2)],
                    "private product note",
                    Some(method),
                    None,
                    None,
                    &buyer,
                    &buyer,
                    1000,
                )
                .unwrap();
            receive(
                &mut merchant,
                &take(&shopper, "request", &seller),
                &buyer,
                &seller,
            );
            merchant
                .update(&id, json!({"status":"accepted"}), &seller, &seller, 1000)
                .unwrap();
            receive(
                &mut shopper,
                &take(&merchant, "status", &buyer),
                &seller,
                &buyer,
            );
            let book = |agent: &mut OrderBook, actor: &str, service: &crate::model::Listing| {
                agent.book_delivery(
                    &id,
                    service,
                    place("Destination"),
                    Some(place("Pickup")),
                    String::new(),
                    actor,
                    actor,
                    1000,
                )
            };
            assert!(book(&mut shopper, &buyer, &service).is_err());
            if method != Fulfillment::MerchantDelivery {
                assert!(book(&mut merchant, &seller, &service).is_err());
                continue;
            }
            assert!(book(&mut merchant, &seller, &listing(&buyer)).is_err());
            let mut ride = service.clone();
            ride.tags = vec!["courier".into(), "passenger".into()];
            assert!(book(&mut merchant, &seller, &ride).is_err());
            let job = book(&mut merchant, &seller, &service).unwrap();
            assert!(book(&mut merchant, &seller, &service).is_err());
            assert_eq!(merchant.records[&job].order.buyer, seller);
            assert_eq!(merchant.records[&id].delivery_order_id.as_ref(), Some(&job));
            let request = take(&merchant, "request", &courier);
            assert!(
                !request.as_json().contains("private product note")
                    && !request.as_json().contains(&buyer)
                    && !request.as_json().contains(&id)
            );
            assert!(receive(&mut driver, &request, &seller, &courier));
            let private_route = driver.records[&job]
                .order
                .delivery_request
                .as_ref()
                .unwrap();
            assert_eq!(private_route.destination, place("Destination"));
            let authorization = take(&merchant, "pickup", &buyer);
            assert!(
                !authorization
                    .as_json()
                    .contains("Destination private address")
            );
            assert!(receive(&mut shopper, &authorization, &seller, &buyer));
            assert_eq!(
                shopper.records[&id]
                    .order
                    .pickup_authorization
                    .as_ref()
                    .unwrap()
                    .reference,
                private_route.collection.as_ref().unwrap().reference
            );
            assert!(
                shopper
                    .update(
                        &id,
                        json!({"pickupAuthorization":null}),
                        &buyer,
                        &buyer,
                        1000
                    )
                    .is_err()
            );
            assert!(!driver.records.contains_key(&id));
        }
    }

    #[test]
    fn separate_checkout_keeps_product_private_and_links_only_local_records() {
        let buyer = "a".repeat(64);
        let merchant = "b".repeat(64);
        let courier = "c".repeat(64);
        let mut b = OrderBook::default();
        let mut m = OrderBook::default();
        let mut c = OrderBook::default();
        let product = b
            .request(
                &listing(&merchant),
                1,
                "Private parcel contents",
                &buyer,
                &buyer,
                1000,
            )
            .unwrap();
        receive(&mut m, &take(&b, "request", &merchant), &buyer, &merchant);
        m.update(&product,json!({"payment":{"mint":"https://testnut.cashu.space/","amount":"0016","unit":"sat","status":"requested"}}),&merchant,&merchant,1000).unwrap();
        m.update(&product,json!({"payment":{"mint":"https://testnut.cashu.space","amount":"16","unit":"sat","status":"received"}}),&merchant,&merchant,1000).unwrap();
        m.update(
            &product,
            json!({"status":"accepted"}),
            &merchant,
            &merchant,
            1000,
        )
        .unwrap();
        m.update(&product,json!({"shipment":{"stops":[{"id":"shop","label":"Shop","address":"Private merchant pickup","coordinates":[24.0,60.0]}]}}),&merchant,&merchant,1000).unwrap();
        // Later seller snapshots must recover its payment even if earlier operations arrived late.
        receive(&mut b, &take(&m, "route", &buyer), &merchant, &buyer);
        assert_eq!(
            b.records[&product].order.payment.as_ref().unwrap().status,
            PaymentStatus::Received
        );
        let destination = DeliveryPlace {
            label: "Home".into(),
            address: "Private destination".into(),
            coordinates: Some([25.0, 61.0]),
        };
        let mut service = listing(&courier);
        service.tags = vec!["parcel".into()];
        let delivery = b
            .request_delivery(
                &product,
                &service,
                destination.clone(),
                &buyer,
                &buyer,
                1000,
            )
            .unwrap();
        assert_eq!(
            b.records[&product].delivery_order_id.as_deref(),
            Some(delivery.as_str())
        );
        assert_eq!(
            b.records[&delivery].source_order_id.as_deref(),
            Some(product.as_str())
        );
        assert!(
            b.jobs
                .iter()
                .filter(|job| job.order_id == product)
                .all(|job| job.recipient == merchant)
        );
        let request = take(&b, "request", &courier);
        let wire = request.as_json();
        assert!(!wire.contains("Private parcel contents"));
        assert!(!wire.contains(&product));
        assert!(!wire.contains("sourceOrderId"));
        assert!(receive(&mut c, &request, &buyer, &courier));
        assert_eq!(c.records.len(), 1);
        assert!(c.records[&delivery].source_order_id.is_none());
        let auth = take(&b, "pickup", &merchant);
        assert!(!auth.as_json().contains("Private destination"));
        // The buyer's other device gets both messages, and finds out what the courier is for.
        let mut other = OrderBook::default();
        let asked = take(&b, "request", &merchant);
        assert!(receive(&mut other, &asked, &buyer, &buyer));
        let known = take(&m, "route", &buyer);
        assert!(receive(&mut other, &known, &merchant, &buyer));
        for sent in [&auth, &request] {
            assert!(receive(&mut other, sent, &buyer, &buyer));
        }
        assert!(other.records[&product].delivery_order_id.is_none());
        other
            .follow_deliveries(&buyer, &"d".repeat(64), 1000)
            .unwrap();
        assert_eq!(
            other.records[&product].delivery_order_id.as_ref(),
            Some(&delivery)
        );
        assert_eq!(
            other.records[&delivery].source_order_id.as_ref(),
            Some(&product)
        );
        assert!(receive(&mut m, &auth, &buyer, &merchant));
        assert!(m.records[&product].delivery_order_id.is_none());
        assert_eq!(
            m.records[&product]
                .order
                .pickup_authorization
                .as_ref()
                .unwrap()
                .courier_pubkey,
            courier
        );
        assert!(
            b.request_delivery(&product, &service, destination, &buyer, &buyer, 1000)
                .is_err()
        );
        let restored: OrderBook =
            serde_json::from_str(&serde_json::to_string(&b).unwrap()).unwrap();
        assert_eq!(restored.records[&delivery].source_order_id, Some(product));
    }
    #[test]
    fn a_ride_says_how_many_people_are_going() {
        let buyer = "a".repeat(64);
        let driver = "b".repeat(64);
        let place = |address: &str| DeliveryPlace {
            label: "x".into(),
            address: address.into(),
            coordinates: None,
        };
        let trip = |passengers| DeliveryRequest {
            pickup: place("Station"),
            destination: place("Hotel"),
            collection: None,
            passengers,
        };
        let mut rider = OrderBook::default();
        let mut car = OrderBook::default();
        let mut book = |passengers| {
            rider.request_with_delivery(
                &listing(&driver),
                1,
                "",
                Some(trip(passengers)),
                &buyer,
                &buyer,
                1000,
            )
        };
        assert!(book(Some(0)).is_err() && book(Some(100)).is_err());
        let id = book(Some(3)).unwrap();
        let asked = take(&rider, "request", &driver);
        let event = decode(&asked).unwrap();
        assert!(message_text(&event, &rider.records[&id].order).contains(", 3 people"));
        receive(&mut car, &asked, &buyer, &driver);
        let seen = &car.records[&id].order;
        assert_eq!(seen.delivery_request.as_ref().unwrap().passengers, Some(3));
        // One price for the whole trip.
        assert_eq!(seen.items[0].quantity, 1);
        // An older app answers without the number, and it is not lost here.
        car.update(&id, json!({"status":"accepted"}), &driver, &driver, 1000)
            .unwrap();
        let mut answer = decode(&take(&car, "status", &buyer)).unwrap();
        let count = |event: &mut Envelope, passengers| {
            event
                .snapshot
                .as_mut()
                .unwrap()
                .delivery_request
                .as_mut()
                .unwrap()
                .passengers = passengers;
        };
        count(&mut answer, Some(5));
        assert!(
            apply(
                rider.records.get(&id),
                &answer,
                &driver,
                &driver,
                &buyer,
                1000
            )
            .is_err()
        );
        count(&mut answer, None);
        let (record, _) = apply(
            rider.records.get(&id),
            &answer,
            &driver,
            &driver,
            &buyer,
            1000,
        )
        .unwrap();
        assert_eq!(record.order.status, OrderStatus::Accepted);
        assert_eq!(record.order.delivery_request.unwrap().passengers, Some(3));
    }
    #[test]
    fn payment_ownership_irreversibility_immutable_delivery_and_explicit_local_policy() {
        let buyer = "a".repeat(64);
        let seller = "b".repeat(64);
        let mut b = OrderBook::default();
        let mut s = OrderBook::default();
        let context = DeliveryRequest {
            pickup: DeliveryPlace {
                label: "Shop".into(),
                address: "Pickup".into(),
                coordinates: None,
            },
            destination: DeliveryPlace {
                label: "Home".into(),
                address: "Destination".into(),
                coordinates: None,
            },
            collection: None,
            passengers: None,
        };
        let id = b
            .request_with_delivery(
                &listing(&seller),
                1,
                "",
                Some(context.clone()),
                &buyer,
                &buyer,
                1000,
            )
            .unwrap();
        receive(&mut s, &take(&b, "request", &seller), &buyer, &seller);
        let requested = json!({"payment":{"mint":"https://testnut.cashu.space","amount":"8","unit":"sat","status":"requested"}});
        assert!(
            b.update(&id, requested.clone(), &buyer, &buyer, 1000)
                .is_err()
        );
        s.update(&id, requested, &seller, &seller, 1000).unwrap();
        s.update(&id, json!({"status":"accepted"}), &seller, &seller, 1000)
            .unwrap();
        assert_eq!(
            s.records[&id].order.payment.as_ref().unwrap().status,
            PaymentStatus::Requested
        );
        let mut changed = decode(&take(&s, "status", &buyer)).unwrap();
        changed
            .snapshot
            .as_mut()
            .unwrap()
            .delivery_request
            .as_mut()
            .unwrap()
            .destination
            .address = "Changed".into();
        assert!(apply(b.records.get(&id), &changed, &seller, &seller, &buyer, 1000).is_err());
        s.update(&id,json!({"payment":{"mint":"https://testnut.cashu.space","amount":"8","unit":"sat","status":"received"}}),&seller,&seller,1000).unwrap();
        assert!(s.update(&id,json!({"payment":{"mint":"https://testnut.cashu.space","amount":"8","unit":"sat","status":"requested"}}),&seller,&seller,1000).is_err());
        assert!(s.update(&id,json!({"payment":{"mint":"https://testnut.cashu.space","amount":"9","unit":"sat","status":"received"}}),&seller,&seller,1000).is_err());
        let local = json!({"payment":{"mint":"http://127.0.0.1:3338","amount":"8","unit":"sat","status":"requested"}});
        let other = b
            .request(&listing(&seller), 1, "", &buyer, &buyer, 1000)
            .unwrap();
        receive(&mut s, &take(&b, "request", &seller), &buyer, &seller);
        assert!(
            s.update(&other, local.clone(), &seller, &seller, 1000)
                .is_err()
        );
        s.set_developer_mint(Some("http://127.0.0.1:3338")).unwrap();
        s.update(&other, local, &seller, &seller, 1000).unwrap();
        assert!(
            s.set_developer_mint(Some("http://192.168.1.1:3338"))
                .is_err()
        );
    }
    #[test]
    fn live_coordinates_coalesce_expire_stop_and_never_retain_prior_plaintext() {
        let buyer = "a".repeat(64);
        let seller = "b".repeat(64);
        let mut b = OrderBook::default();
        let mut s = OrderBook::default();
        let id = b
            .request(&listing(&seller), 1, "", &buyer, &buyer, 1000)
            .unwrap();
        receive(&mut s, &take(&b, "request", &seller), &buyer, &seller);
        s.update(&id, json!({"status":"accepted"}), &seller, &seller, 1000)
            .unwrap();
        s.update(
            &id,
            json!({"shipment":{"stops":[{"id":"pickup","label":"Shop"}]}}),
            &seller,
            &seller,
            1000,
        )
        .unwrap();
        s.update(
            &id,
            json!({"location":{"stopId":"pickup","coordinates":[111.12345,22.54321]}}),
            &seller,
            &seller,
            1000,
        )
        .unwrap();
        let old = take(&s, "location", &buyer);
        assert!(s.can_publish_at(&old.id.unwrap().to_hex(), 1000));
        s.update(
            &id,
            json!({"location":{"stopId":"pickup","coordinates":[112.12345,23.54321]}}),
            &seller,
            &seller,
            1001,
        )
        .unwrap();
        let latest = take(&s, "location", &buyer);
        assert!(!s.can_publish_at(&old.id.unwrap().to_hex(), 1001));
        assert!(s.can_publish_at(&latest.id.unwrap().to_hex(), 1120));
        assert!(!s.can_publish_at(&latest.id.unwrap().to_hex(), 1121));
        assert_eq!(
            s.jobs.iter().filter(|job| job.action == "location").count(),
            1
        );
        assert!(!serde_json::to_string(&s).unwrap().contains("111.12345"));
        assert_eq!(latest.tags.expiration().unwrap().as_secs(), 1121);
        s.update(&id, json!({"location":null}), &seller, &seller, 1002)
            .unwrap();
        assert!(!s.can_publish_at(&latest.id.unwrap().to_hex(), 1002));
        assert!(!serde_json::to_string(&s).unwrap().contains("112.12345"));
        assert!(s.records[&id].order.shipment.location.is_none());
        let mut restored: OrderBook =
            serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
        assert!(!restored.can_publish_at(&old.id.unwrap().to_hex(), 1002));
        restored.prune(1200);
    }
    #[test]
    fn bound_payloads_and_conservative_identity() {
        let buyer = "a".repeat(64);
        let seller = "b".repeat(64);
        let mut b = OrderBook::default();
        assert!(
            b.request(&listing(&seller), 0, "", &buyer, &buyer, 1000)
                .is_err()
        );
        assert!(
            b.request(
                &listing(&seller),
                1,
                &"x".repeat(2001),
                &buyer,
                &buyer,
                1000
            )
            .is_err()
        );
        assert!(
            b.request(&listing(&buyer), 1, "", &buyer, &buyer, 1000)
                .is_err()
        );
        let id = b
            .request(&listing(&seller), 1, "", &buyer, &buyer, 1000)
            .unwrap();
        assert!(
            b.update(&id, json!({"shipment":{"stops":[]}}), &buyer, &buyer, 1000)
                .is_err()
        );
        assert!(
            wire_shipment(Shipment {
                stops: (0..13)
                    .map(|i| ShipmentStop {
                        id: i.to_string(),
                        label: String::new(),
                        address: String::new(),
                        status: StopStatus::Pending,
                        coordinates: None,
                        courier_pubkey: None
                    })
                    .collect(),
                ..Shipment::default()
            })
            .is_err()
        );
    }
}

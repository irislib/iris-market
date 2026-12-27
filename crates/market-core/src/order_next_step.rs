//! What happens next in an order, for one person in it. The web app uses the
//! same texts and test cases from `shared/order-next-step`.
use crate::messaging::{Message, MoneyFound};
use crate::orders::{Fulfillment, Order, OrderStatus, OrderView, PaymentStatus, PickupReceiptRole};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct NextStep {
    #[serde(default)]
    pub key: String,
    /// This person acts next; otherwise they wait for someone else.
    pub yours: bool,
    pub title: String,
    pub detail: String,
    /// A protected payment's own card already says this.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub protected: bool,
    /// Shown next to a protected payment too, whose card doesn't say it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub apart: bool,
    /// It says why money that this person tried to move is gone, so nothing else has to.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub gone: bool,
}

/// Something this person can do with the order now. The apps show the button and carry it out.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Action {
    pub id: String,
    pub label: String,
    /// The one thing to do now, when it is this person's turn.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub primary: bool,
    /// Not part of what happens next: shown at the end of the page.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub other: bool,
}

/// Something is wrong with a protected payment.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Trouble {
    /// Someone asked for help, and this person has not said what happened yet.
    Tell,
    /// Someone asked for help, and this person has told their side.
    Wait,
    /// The buyer asked the seller for the money back.
    Return,
    /// The seller or the escrow provider gave the money back, and the buyer has not collected it yet.
    Returning,
    /// The money went back to the buyer.
    Refunded,
    /// The escrow provider decided that the seller gets the money.
    Decided,
}

/// Where money sent straight to the seller is now, as far as this device knows.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Money {
    /// The buyer's payment is in the messages, and nobody has collected it.
    Sent,
    /// The same, but the code to take it back is on another of the buyer's devices.
    Elsewhere,
    /// Collected, though the order does not say so yet. The seller knows that they have it, the buyer only that somebody does.
    Taken,
    /// The same for the buyer, and the seller says it never came: they ask for it again.
    Again,
    /// The buyer took it back before the seller collected it.
    Back,
    /// The seller found nothing left in the buyer's payment code.
    Gone,
    /// The buyer sent the same code for another order, and the seller collected it there.
    OtherOrder,
    /// The order was cancelled, and the seller sent the money back.
    Returning,
    /// The buyer has collected what the seller sent back.
    Returned,
    /// The seller sent it back, but this device of the buyer's has nothing to collect.
    ReturnedElsewhere,
}

/// The escrow provider of a protected payment has not accepted yet, or said no.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Helper {
    Awaited,
    Declined,
}

/// Whether an order says what it costs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Cost {
    /// A line has no price, so the two people still have to agree on one.
    Open,
    Free,
}
impl Cost {
    pub fn of(order: &Order) -> Option<Self> {
        let prices: Vec<Option<f64>> = order
            .lines()
            .map(|(price, _, _)| {
                let plain = price.trim().chars().all(|c| c.is_ascii_digit() || c == '.');
                price.trim().parse().ok().filter(|_| plain)
            })
            .collect();
        if prices.contains(&None) {
            return Some(Self::Open);
        }
        (!prices.is_empty() && prices.iter().all(|price| *price == Some(0.0))).then_some(Self::Free)
    }
}

/// A payment that was started on this device and has not reached the other person.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Unsent {
    /// The one that is due now, cut off.
    Due,
    /// The one that is due now, on its way at this moment.
    Moving,
    /// Another one: the order was cancelled first, or a different amount was asked for.
    Other,
}

/// What the order itself does not say, known only on this device.
/// Money that went out twice. One of the payments can still be taken back, unless both were collected.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Twice {
    Paid,
    /// One of them is gone, and nobody has said why.
    PaidOne,
    PaidBoth,
    Returned,
    ReturnedOne,
    ReturnedBoth,
}

impl Twice {
    /// This person sent it twice, and can still take one payment back.
    fn is_open_for(self, buyer: bool) -> bool {
        match self {
            Twice::Paid | Twice::PaidOne => buyer,
            Twice::Returned | Twice::ReturnedOne => !buyer,
            Twice::PaidBoth | Twice::ReturnedBoth => false,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Facts {
    pub unsent: Option<Unsent>,
    /// Two devices paid for it, or sent the money back, at the same moment.
    pub twice: Option<Twice>,
    /// A payment for this order used money that had gone to another one.
    pub reused: bool,
    /// The buyer who cancelled it has ordered the same again, such as with another escrow provider.
    pub replaced: bool,
    pub trouble: Option<Trouble>,
    /// The seller gave protected money back though nobody had asked for it: they cancelled.
    pub given_back: bool,
    /// The escrow provider decided that the money goes back.
    pub decided_back: bool,
    /// What a protected payment still waits for from its escrow provider.
    pub helper: Option<Helper>,
    /// The buyer's money for a protected order is locked.
    pub locked: bool,
    /// Paying and releasing happen on another of this person's devices.
    pub elsewhere: bool,
    /// The buyer says it is locked, but this seller's device has not checked it yet.
    pub checking: bool,
    /// The buyer has released the protected money.
    pub released: bool,
    /// A direct payment, which the seller confirms in the order.
    pub money: Option<Money>,
    /// The seller asks for more than the order comes to.
    pub asks_more: bool,
    /// Nobody has said what it costs, or it costs nothing.
    pub cost: Option<Cost>,
    /// People are going. The booking says how many; older apps leave it out, so a listing that
    /// takes only people says it too.
    pub ride: bool,
    pub courier_booked: bool,
    /// The sale that this delivery was booked for is cancelled, or its money went back.
    pub sale_over: bool,
    /// Where the money is that this person paid a courier who cancelled.
    pub courier_money: Option<CourierMoney>,
    /// Status of the courier's own job, known only to the person who booked them.
    pub courier: Option<OrderStatus>,
    /// The last courier asked could not take it, and nobody else has been asked since.
    pub courier_declined: bool,
    /// It had left with a courier who then cancelled, and nobody else has it since.
    pub stranded: bool,
    /// Somebody else in the order cancelled it or turned it down.
    pub cancelled_by_other: bool,
    /// The seller said no before accepting it.
    pub declined: bool,
    /// It was on its way when it was cancelled.
    pub left: bool,
    /// Somebody else than the buyer said that it has arrived.
    pub reported: bool,
    /// The collector says they have the order. An expired acknowledgment does not count.
    pub acknowledged: bool,
    pub confirmed: bool,
}

static STEPS: LazyLock<BTreeMap<String, NextStep>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../data/order-next-step.json")).expect("shared order steps")
});

pub fn key(order: &Order, role: &str, facts: Facts) -> Option<&'static str> {
    let out = goods_out(order, role, &facts).is_some();
    let goods = order.delivery_request.is_none();
    // Lists show the title, so it says that something is still out there.
    match plain_key(order, role, facts) {
        Some("cancelled") if out => Some("cancelled-out"),
        Some("cancelled-other") if out => Some("cancelled-other-out"),
        Some("refunded-seller") if out && goods => Some("refunded-seller-out"),
        Some("refunded-buyer") if out && goods => Some("refunded-buyer-out"),
        Some("refunded-other") if out && goods => Some("refunded-other-out"),
        key => key,
    }
}

fn plain_key(order: &Order, role: &str, facts: Facts) -> Option<&'static str> {
    let asks_more = facts.asks_more;
    let by_other = facts.cancelled_by_other;
    let goods = order.delivery_request.is_none();
    // The note about the courier who dropped out says where to look for it.
    let left = facts.left && role == "seller" && goods && dropped(order, role, &facts).is_none();
    let unasked = if order.escrow.escrow_trade_id.is_some() {
        facts.given_back
    } else {
        by_other
    };
    let courier_told = facts.courier_booked && facts.courier == Some(OrderStatus::Cancelled);
    let replaced = facts.replaced && role == "seller" && goods;
    // A courier who took the job may hold the parcel already.
    let stops = !order.shipment.stops.is_empty();
    let carried = role == "seller" && parcel(order, &facts) && !facts.left && stops;
    let pickup = order.fulfillment == Some(Fulfillment::Pickup);
    let nowhere = pickup && order.status == OrderStatus::Accepted && !stops;
    match usual_key(order, role, facts) {
        Some("pay") if asks_more => Some("pay-more"),
        Some("check-arrival") if pickup => Some("check-collected"),
        // Nobody pays without a word about where to go, and the seller can say so while the money
        // is not there yet.
        Some("pay") if nowhere => Some("pay-no-place"),
        Some("protected-pay") if nowhere => Some("protected-pay-no-place"),
        Some("pickup-go") if nowhere => Some("wait-pickup-place"),
        Some("wait-payment" | "protected-check") if nowhere => Some("pickup-place"),
        // Before anybody asked for money, too: people also pay in cash at the counter.
        Some("ask-payment") if nowhere => Some("pickup-place-ask"),
        Some("wait-payment-request") if nowhere => Some("wait-request-no-place"),
        // Whoever booked a courier hears that nobody comes for nothing.
        Some("cancelled") if courier_told => Some("cancelled-courier"),
        Some("cancelled-other") if courier_told => Some("cancelled-other-courier"),
        Some("returning-seller") if left || goods && order.status == OrderStatus::InTransit => {
            Some("returning-left")
        }
        // The buyer hears that it was not them, and that nobody is on the way.
        Some("refunded-buyer") if unasked => Some(if order.delivery_request.is_some() {
            "refunded-other-job"
        } else {
            "refunded-other"
        }),
        // The seller hears who cancelled, and that the goods are still out there.
        Some("cancelled-other") if left => Some("cancelled-left"),
        Some("cancelled-other") if replaced => Some("cancelled-replaced"),
        Some("cancelled-return") if left => Some("cancelled-return-left"),
        Some("cancelled-return") if by_other => Some("cancelled-return-other"),
        Some("cancelled-uncollected") if left => Some("cancelled-uncollected-left"),
        Some("cancelled-uncollected") if by_other => Some("cancelled-uncollected-other"),
        Some("cancelled") if carried => Some("cancelled-job"),
        Some("cancelled-other") if carried => Some("cancelled-other-job"),
        key => key,
    }
}

/// A courier's job, not a ride.
fn parcel(order: &Order, facts: &Facts) -> bool {
    let job = order.delivery_request.as_ref();
    job.is_some_and(|job| job.passengers.is_none()) && !facts.ride
}

/// A courier who was booked for this person's own sale collects the parcel from them.
fn from_here(order: &Order) -> bool {
    let about = (order.delivery_request.as_ref()).and_then(|job| job.collection.as_ref());
    about.is_some_and(|about| about.merchant == order.buyer)
}

/// A courier the buyer of something booked to bring it.
fn job_for_purchase(order: &Order) -> bool {
    let about = (order.delivery_request.as_ref()).and_then(|job| job.collection.as_ref());
    about.is_some_and(|about| about.merchant != order.buyer)
}

/// It is over, and the courier dropped out on the way. Nobody set off with it since.
fn dropped(order: &Order, role: &str, facts: &Facts) -> Option<&'static str> {
    let back = matches!(facts.trouble, Some(Trouble::Returning | Trouble::Refunded));
    let over =
        order.status == OrderStatus::Cancelled || back && order.status == OrderStatus::Accepted;
    if !facts.stranded || !over || order.delivery_request.is_some() {
        return None;
    }
    match (role, order.fulfillment) {
        ("seller", Some(Fulfillment::MerchantDelivery)) => Some("goods-out-seller-dropped"),
        ("buyer", Some(Fulfillment::BuyerCourier)) => Some("goods-out-buyer-dropped"),
        _ => None,
    }
}

/// It is over, but somebody set off with the goods.
fn goods_out(order: &Order, role: &str, facts: &Facts) -> Option<&'static str> {
    let back = matches!(facts.trouble, Some(Trouble::Returning | Trouble::Refunded));
    let job = order.delivery_request.is_some();
    // Whoever booked a courier hears where the goods are, and can tell them what to do.
    let courier = match &facts.courier {
        _ if role != "seller" || job || !facts.courier_booked => None,
        Some(OrderStatus::Delivered) => Some("goods-out-seller-arrived"),
        Some(OrderStatus::Accepted | OrderStatus::InTransit) => Some("goods-out-seller-courier"),
        _ => None,
    };
    if let Some(note) = dropped(order, role, facts) {
        return Some(note);
    }
    let over = match order.status {
        OrderStatus::Cancelled => facts.left,
        OrderStatus::InTransit => back,
        OrderStatus::Delivered => back && courier == Some("goods-out-seller-arrived"),
        _ => false,
    };
    // The seller's own steps for goods that left say it already.
    let said = |key: &str| key.ends_with("-left");
    if !over || job && !parcel(order, facts) {
        return None;
    }
    // Whoever decided about the money may have said who keeps the goods, too.
    if facts.decided_back && !job && courier != Some("goods-out-seller-courier") {
        return matches!(role, "buyer" | "seller").then_some("goods-out-decided");
    }
    if courier.is_some() {
        return courier;
    }
    if plain_key(order, role, facts.clone()).is_some_and(said) {
        return None;
    }
    match (role, job) {
        ("buyer", true) => Some("parcel-out-buyer"),
        ("buyer", false) => Some("goods-out-buyer"),
        ("seller", true) => Some("parcel-out-seller"),
        ("seller", false) => Some("goods-out-seller"),
        _ => None,
    }
}

/// Whoever booked the courier hears that there is nothing to deliver any more.
fn sale_over(order: &Order, role: &str, facts: &Facts) -> Option<&'static str> {
    if role != "buyer" || !facts.sale_over || order.delivery_request.is_none() {
        return None;
    }
    match order.status {
        OrderStatus::Requested | OrderStatus::Accepted => Some("job-sale-over"),
        OrderStatus::InTransit => Some("job-sale-over-out"),
        _ => None,
    }
}

/// Whoever booked a courier reads on the order too when that courier waits for money, or cancelled and still has some.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CourierMoney {
    /// The courier waits for it.
    Asked,
    /// The courier has it.
    Owed,
    /// The courier never collected it.
    TakeBack,
    /// The courier sent it back, and it waits to be collected.
    SentBack,
    /// It went out twice, and one payment can be taken back.
    Twice,
    /// On its way to the courier.
    Sent,
    /// The courier said that they have it, and brings the order.
    Paid,
}
impl CourierMoney {
    /// Nothing is left to do about it.
    pub fn settled(self) -> bool {
        matches!(self, Self::Sent | Self::Paid)
    }
}
pub fn courier_money(
    job: &Order,
    money: Option<Money>,
    unsent: Option<Unsent>,
    twice: Option<Twice>,
) -> Option<CourierMoney> {
    let facts = Facts {
        money,
        unsent,
        ..Facts::default()
    };
    let paid = (job.payment.as_ref()).is_some_and(|due| due.status == PaymentStatus::Received);
    let found = match usual_key(job, "buyer", facts)? {
        "pay" | "pay-again" => Some(CourierMoney::Asked),
        "cancelled-owed" | "cancelled-unclear" => Some(CourierMoney::Owed),
        "cancelled-take-back" | "cancelled-unsent" => Some(CourierMoney::TakeBack),
        "cancelled-collect" => Some(CourierMoney::SentBack),
        "wait-collect" | "wait-confirm" => Some(CourierMoney::Sent),
        _ if paid && job.status != OrderStatus::Cancelled => Some(CourierMoney::Paid),
        _ => None,
    };
    let extra = twice.is_some_and(|twice| twice.is_open_for(true));
    found.map(|money| {
        if extra && money.settled() {
            CourierMoney::Twice
        } else {
            money
        }
    })
}
impl Facts {
    /// The money that still says something about the order. An earlier payment that the buyer took back says nothing
    /// about a later one that was cut off and still waits.
    pub(crate) fn unsettled(&self, order: &Order, buyer: bool) -> Option<Money> {
        let waits = buyer && order.status == OrderStatus::Cancelled && self.unsent.is_some();
        self.money.filter(|money| !(waits && *money == Money::Back))
    }
}
/// What the order says about a payment that was started here and never reached the other person.
fn unsent_note(step: &str, facts: &Facts) -> Option<&'static str> {
    let unsent = facts.unsent.filter(|_| step != "cancelled-unsent")?;
    let pays = step == "pay" || step.starts_with("pay-");
    match unsent {
        Unsent::Other => Some("unsent"),
        Unsent::Due if pays => Some("pay-finish"),
        Unsent::Moving if pays => Some("pay-moving"),
        Unsent::Due if step.starts_with("cancelled-return") => Some("return-finish"),
        Unsent::Moving if step.starts_with("cancelled-return") => Some("return-moving"),
        _ => None,
    }
}
/// What the order says when money went out twice, or was money that another order had already, and that a trip goes on
/// once its money is collected.
fn twice_note(order: &Order, role: &str, step: &str, facts: &Facts) -> Option<&'static str> {
    let buyer = role == "buyer";
    if !buyer && role != "seller" {
        return None;
    }
    let pays = matches!(step, "pay" | "pay-no-place" | "pay-more") && facts.unsent.is_none();
    Some(match (facts.twice, buyer) {
        (Some(Twice::Paid), true) => "paid-twice",
        (Some(Twice::PaidOne), true) => "paid-twice-one",
        (Some(Twice::Paid | Twice::PaidOne), false) => "paid-twice-seller",
        (Some(Twice::PaidBoth), true) => "paid-twice-gone",
        (Some(Twice::PaidBoth), false) => "paid-twice-kept",
        (Some(Twice::Returned | Twice::ReturnedOne), true) => "returned-twice",
        (Some(Twice::ReturnedOne), false) => "returned-twice-one",
        (Some(Twice::Returned), false) => "returned-twice-seller",
        (Some(Twice::ReturnedBoth), true) => "returned-twice-kept",
        (Some(Twice::ReturnedBoth), false) => "returned-twice-gone",
        (None, true) if facts.reused && pays => "paid-other",
        (None, false)
            if step == "collect-payment"
                && order.delivery_request.is_some()
                && order.status == OrderStatus::Accepted =>
        {
            "job-money-first"
        }
        (None, _) => return None,
    })
}
/// What the order says about a courier's money, or one who cancelled, unless its step says it already.
fn courier_gone(order: &Order, role: &str, step: &str, facts: &Facts) -> Option<&'static str> {
    let back = matches!(facts.trouble, Some(Trouble::Returning | Trouble::Refunded));
    let goes_on = !back && matches!(order.status, OrderStatus::Accepted | OrderStatus::InTransit);
    if let Some(money) = facts.courier_money.filter(|m| !m.settled() || goes_on) {
        return Some(match money {
            CourierMoney::Sent => "courier-sent",
            CourierMoney::Paid => "courier-paid",
            CourierMoney::Asked => "courier-asks",
            CourierMoney::Owed => "courier-owes",
            CourierMoney::TakeBack => "courier-take-back",
            CourierMoney::SentBack => "courier-sent-back",
            CourierMoney::Twice => "courier-twice",
        });
    }
    let books = match order.fulfillment {
        Some(Fulfillment::MerchantDelivery) => "seller",
        Some(Fulfillment::BuyerCourier) => "buyer",
        _ => return None,
    };
    let told = matches!(
        step,
        "rebook-courier" | "courier-left" | "courier-left-buyer"
    );
    if role != books || told || back || order.status != OrderStatus::Accepted {
        return None;
    }
    if facts.stranded {
        return Some("courier-dropped");
    }
    (facts.courier_declined && !facts.courier_booked).then_some("courier-gone")
}

fn usual_key(order: &Order, role: &str, facts: Facts) -> Option<&'static str> {
    use OrderStatus::{Accepted, Cancelled, Delivered, InTransit, Requested};
    let buyer = role == "buyer";
    let pick = |own: &'static str, other: &'static str| if buyer { own } else { other };
    let escrow = order.escrow.escrow_trade_id.is_some();
    let stops = !order.shipment.stops.is_empty();
    let courier = facts.courier_booked || order.pickup_authorization.is_some();
    // Money is locked only after the seller accepted, even when that news has not reached this device.
    // Somebody who asks for the money has taken the order too.
    let taken = if escrow {
        facts.locked
    } else {
        buyer && order.payment.is_some()
    };
    let status = if order.status == Requested && taken {
        &Accepted
    } else {
        &order.status
    };
    if *status == Cancelled {
        if !escrow
            && (buyer || role == "seller")
            && let Some(key) = cancelled_money(order, buyer, facts.unsettled(order, buyer), courier)
                .or((buyer && facts.unsent.is_some()).then_some("cancelled-unsent"))
        {
            return Some(key);
        }
        // Money that goes back closes a protected order too, and nobody cancelled that. Money that
        // is still locked when somebody cancels is what has to be settled.
        if facts.trouble.is_none() || !(buyer || role == "seller") {
            return Some(if facts.cancelled_by_other && !(escrow && facts.locked) {
                if buyer && facts.declined {
                    "declined"
                } else {
                    "cancelled-other"
                }
            } else {
                "cancelled"
            });
        }
    }
    if !buyer && role != "seller" {
        return match status {
            Accepted => Some("job-pickup"),
            InTransit => Some("job-deliver"),
            _ => None,
        };
    }
    if let Some(trouble) = facts.trouble {
        return Some(match trouble {
            Trouble::Tell => "trouble-tell",
            Trouble::Wait => "trouble-wait",
            Trouble::Return => pick("return-wait", "return-decide"),
            Trouble::Returning => pick("returning-buyer", "returning-seller"),
            Trouble::Refunded => pick("refunded-buyer", "refunded-seller"),
            // Whoever got the money still owes the order.
            Trouble::Decided if matches!(status, Accepted | InTransit) => {
                pick("goes-on-buyer", "goes-on-seller")
            }
            Trouble::Decided => pick("decided-buyer", "decided-seller"),
        });
    }
    // Whether it was paid is only known where it was ordered, so never say that no money has moved.
    if escrow && buyer && facts.elsewhere && !facts.locked {
        return Some("other-device");
    }
    // Without a provider nothing can be locked, whatever the seller says.
    if escrow && !facts.locked && matches!(status, Requested | Accepted) {
        match facts.helper {
            Some(Helper::Declined) => {
                return Some(pick("protected-declined", "protected-declined-wait"));
            }
            Some(Helper::Awaited) if *status == Accepted => return Some("protected-wait"),
            _ => {}
        }
    }
    let job = order.delivery_request.is_some();
    let payment = order.payment.as_ref().map(|p| &p.status);
    let requested = payment == Some(&PaymentStatus::Requested);
    let cost = facts.cost.filter(|_| !escrow && payment.is_none());
    let (free, open) = (cost == Some(Cost::Free), cost == Some(Cost::Open));
    let collect = match facts.money.filter(|_| requested && !escrow) {
        Some(Money::Sent | Money::Elsewhere) => Some(pick("wait-collect", "collect-payment")),
        Some(Money::Taken) => Some(pick("wait-confirm", "confirm-money")),
        Some(Money::Again) if buyer => Some("pay-again"),
        Some(Money::Gone) if !buyer => Some("payment-gone"),
        Some(Money::OtherOrder) if !buyer => Some("payment-other-order"),
        _ => None,
    };
    // The goods have arrived, but protected money waits until the buyer has checked them.
    let unreleased = escrow && facts.locked && !facts.released;
    if *status == Delivered && unreleased {
        return Some(if job {
            pick("job-release", "job-wait-release")
        } else {
            pick("check-arrival", "wait-release")
        });
    }
    if *status == Delivered {
        // Nobody asked the buyer yet, and nothing holds the money any more.
        let check = buyer && facts.reported && !escrow && !facts.acknowledged && !facts.confirmed;
        // Finished is not the same as paid: a courier is often paid at the end.
        return Some(if !escrow && requested {
            collect.unwrap_or_else(|| pick("pay", "wait-late-payment"))
        } else if !escrow && payment.is_none() && !free {
            if check && order.fulfillment == Some(Fulfillment::Pickup) {
                "done-check-pickup-unpaid"
            } else if check {
                "done-check-unpaid"
            } else {
                pick("wait-late-request", "ask-late-payment")
            }
        } else if check && order.fulfillment == Some(Fulfillment::Pickup) {
            "done-check-pickup"
        } else if check {
            "done-check"
        } else if job && !buyer && !free && (!escrow || facts.released) {
            "job-paid"
        } else {
            pick("done-buyer", "done-seller")
        });
    }
    if let Some(request) = &order.delivery_request {
        return Some(if *status == Requested {
            pick(
                "job-wait-accept",
                match (escrow, open) {
                    (true, _) => "job-decide-protected",
                    (_, true) => "job-decide-open",
                    _ => "job-decide",
                },
            )
        } else if escrow && !facts.locked {
            // Nobody sets off before the money is locked.
            pick("job-lock", "job-check-lock")
        } else if escrow && facts.checking && !buyer {
            "job-verify"
        } else if let Some(collect) = collect {
            collect
        } else if open && *status == Accepted && (buyer || stops) {
            // Whoever sets off without a price could ask for anything afterwards.
            pick("job-wait-price", "job-ask-price")
        } else if buyer {
            match (requested, status) {
                (true, _) => "pay",
                (_, Accepted) if parcel(order, &facts) && from_here(order) => {
                    "job-wait-collect-here"
                }
                (_, Accepted) if parcel(order, &facts) => "job-wait-collect",
                (_, Accepted) => "job-wait-pickup",
                _ => "job-moving",
            }
        } else if *status == InTransit {
            "job-deliver"
        } else if !stops {
            "job-route"
        } else {
            // Asked for already, so whoever sets off knows that it hasn't come.
            match (request.collection.is_some(), parcel(order, &facts)) {
                (true, _) if requested => "job-collect-unpaid",
                (true, _) => "job-collect",
                (_, true) if requested => "job-parcel-unpaid",
                (_, true) => "job-parcel",
                _ if requested => "job-pickup-unpaid",
                _ => "job-pickup",
            }
        });
    }
    let how = order.fulfillment;
    let pickup = how == Some(Fulfillment::Pickup);
    let own_courier = how == Some(Fulfillment::BuyerCourier);
    Some(if *status == Requested {
        pick(
            "wait-accept",
            match (pickup || own_courier, escrow) {
                _ if free => "decide-free",
                (false, false) => "decide",
                (false, true) => "decide-protected",
                (true, false) => "decide-pickup",
                (true, true) => "decide-pickup-protected",
            },
        )
    } else if !buyer && facts.acknowledged && !facts.confirmed {
        "confirm-handover"
    } else if buyer && pickup && (facts.acknowledged || facts.confirmed) {
        "wait-handover"
    } else if buyer && own_courier && facts.courier == Some(Delivered) && (unreleased || !escrow) {
        if escrow {
            "check-arrival"
        } else {
            "confirm-arrival"
        }
    } else if *status == InTransit {
        // Codes exist only for a delivery agreed at checkout that somebody of theirs brings, not for a parcel service.
        let plain = how.is_none() || order.shipment.tracking_url.is_some();
        match (buyer, plain) {
            (true, true) => "receive-plain",
            (true, _) => "receive",
            _ if courier || own_courier => "wait-delivery",
            (_, true) => "deliver-plain",
            _ => "deliver",
        }
    } else if facts.stranded {
        if own_courier {
            pick("courier-left-buyer", "wait-courier-left-seller")
        } else {
            pick("wait-courier-left", "courier-left")
        }
    } else if escrow && !facts.locked {
        pick("protected-pay", "protected-check")
    } else if escrow && facts.checking && !buyer {
        "protected-verify"
    } else if let Some(collect) = collect {
        collect
    } else if requested {
        pick("pay", "wait-payment")
    } else if courier && facts.courier == Some(Requested) {
        "wait-courier-accept"
    } else if courier {
        // Only the person who booked the courier hears whether they accepted.
        if !buyer {
            // Nobody has asked the buyer for the money yet.
            if order.payment.is_some() || facts.locked || free {
                "hand-to-courier"
            } else {
                "hand-to-courier-unpaid"
            }
        } else if facts.courier_booked || facts.courier.is_some() {
            "wait-courier"
        } else {
            "wait-courier-asked"
        }
    } else if own_courier && !stops {
        pick("wait-pickup-address", "add-pickup-address")
    } else if payment.is_none() && !facts.locked && !free {
        pick("wait-payment-request", "ask-payment")
    } else if own_courier {
        if buyer && facts.courier_declined {
            "rebook-courier"
        } else {
            pick("book-courier", "wait-courier-booking")
        }
    } else if pickup {
        match (buyer, stops) {
            (true, _) => "pickup-go",
            (_, true) => "wait-pickup",
            _ => "pickup-ready",
        }
    } else if !buyer && how != Some(Fulfillment::MerchantDelivery) {
        "send-agreed"
    } else if !buyer && facts.courier_declined {
        "rebook-courier"
    } else {
        pick(if free { "wait-send-free" } else { "wait-send" }, "send")
    })
}

/// Where a direct payment is, and which messages say so.
pub struct DirectMoney {
    pub money: Money,
    /// The message with the money this person can collect or take back now.
    pub message: Option<String>,
    /// What was sent, when that is not the amount asked for: a refund after fees, or an earlier amount.
    pub refunded: Option<String>,
}
impl From<Money> for DirectMoney {
    fn from(money: Money) -> Self {
        Self {
            money,
            message: None,
            refunded: None,
        }
    }
}

/// Where a direct payment is now, and the message whose money this person can still move.
pub fn direct_money(order: &Order, buyer: bool, messages: &[Message]) -> Option<DirectMoney> {
    let due = order.payment.as_ref()?;
    if order.escrow.escrow_trade_id.is_some() {
        return None;
    }
    let about = |message: &&Message| {
        !message.update
            && !message.other_order
            && message
                .context
                .as_ref()
                .is_some_and(|context| context.order_id.as_ref() == Some(&order.id))
    };
    // Newest first, from the person who sent it.
    let sent = |mine: bool| {
        messages
            .iter()
            .rev()
            .filter(about)
            .filter(move |message| message.mine == mine)
    };
    let whole = |message: &&Message| {
        message
            .cashu
            .as_ref()
            .is_some_and(|paid| due.is_met_by(paid))
    };
    if order.status == OrderStatus::Cancelled {
        let refund = |message: &&Message| {
            message
                .cashu
                .as_ref()
                .is_some_and(|paid| due.is_returned_by(paid))
        };
        let refunded = |message: &Message| {
            // What reached the wallet counts, not what the code was worth before fees.
            let came = message.came.map(|came| came.to_string());
            came.or_else(|| message.cashu.as_ref().map(|paid| paid.amount.clone()))
        };
        let mut elsewhere = false;
        // Whoever has the money back already is done, also when the seller sent it twice.
        let here = (sent(!buyer).filter(|_| buyer))
            .filter(refund)
            .find(|message| message.money == Some(MoneyFound::Kept));
        for message in sent(!buyer).filter(|message| here.is_none_or(|here| here.id == message.id))
        {
            // Whoever took it back never returned it.
            if message.took_back {
                continue;
            }
            if message.is_payment_copy() {
                // Another device of this person sent the refund, or got it.
                if !buyer {
                    return Some(Money::Returning.into());
                }
                elsewhere = true;
                continue;
            }
            if !refund(&message) {
                continue;
            }
            match (message.money, buyer) {
                (None, _) => {
                    let still = |other: &&Message| other.money.is_none() && !other.took_back;
                    let waiting = sent(!buyer).filter(refund).filter(still);
                    let message = to_collect(waiting).filter(|_| buyer).unwrap_or(message);
                    return Some(DirectMoney {
                        message: buyer.then(|| message.id.clone()),
                        refunded: refunded(message),
                        money: Money::Returning,
                    });
                }
                (Some(MoneyFound::Kept), true) | (Some(MoneyFound::Gone), false) => {
                    return Some(DirectMoney {
                        refunded: refunded(message),
                        ..Money::Returned.into()
                    });
                }
                // Another device of the buyer's collected it, unless the seller took it back.
                (Some(MoneyFound::Gone), true) => elsewhere = true,
                // The seller took it back, so it was never returned.
                (Some(MoneyFound::Kept), false) => {}
            }
        }
        if elsewhere {
            return Some(Money::ReturnedElsewhere.into());
        }
    }
    // The seller has said that this never reached them, so it pays nothing. The buyer may know better: they took it back.
    let open = order.status != OrderStatus::Cancelled;
    let lost = |message: &Message| {
        message.money != Some(MoneyFound::Kept) && due.missing.contains(&message.id)
    };
    // Whatever the buyer sent waits to be collected, also when the seller asks for another amount now.
    let waiting = |message: &&Message| {
        message.money.is_none()
            && !lost(message)
            && message.cashu.is_some()
            && (buyer || whole(message))
    };
    // Once the seller has said that it arrived, another code is not this order's payment.
    let received = due.status == crate::orders::PaymentStatus::Received;
    let mut still = sent(buyer).filter(waiting).filter(|_| !received);
    let waiting = if buyer {
        still.next()
    } else {
        to_collect(still)
    };
    if let Some(message) = waiting {
        let amount = message.cashu.as_ref().map(|paid| &paid.amount);
        return Some(DirectMoney {
            message: Some(message.id.clone()),
            refunded: amount.filter(|amount| **amount != due.amount).cloned(),
            ..Money::Sent.into()
        });
    }
    let newest = (sent(true).filter(|_| buyer && open))
        .find(|message| message.cashu.is_some() || message.is_payment_copy());
    if newest.is_some_and(lost) {
        return Some(Money::Again.into());
    }
    let mut gone = None;
    for message in sent(buyer).filter(whole) {
        if !open && !buyer && message.took_back {
            continue;
        }
        if lost(message) {
            match (open, buyer) {
                (false, true) => return Some(Money::Taken.into()),
                (true, _) => continue,
                _ => {}
            }
        }
        match (message.money, buyer) {
            (Some(MoneyFound::Kept), true) => {
                // An open order can still be paid, so there the price stays the amount.
                let came = message
                    .came
                    .filter(|_| order.status == OrderStatus::Cancelled);
                return Some(DirectMoney {
                    refunded: came.map(|came| came.to_string()),
                    ..Money::Back.into()
                });
            }
            // What was taken back before says nothing about a newer payment that the seller confirmed.
            (Some(MoneyFound::Gone) | None, true) | (Some(MoneyFound::Kept), false) => {
                return Some(Money::Taken.into());
            }
            // There is nothing in it for the seller.
            (Some(MoneyFound::Gone), false) => gone = gone.or(message.cashu.as_ref()),
            _ => {}
        }
    }
    if let Some(code) = gone.filter(|_| !received) {
        let elsewhere = messages.iter().any(|message| {
            let about = message.context.as_ref();
            let other = about.and_then(|context| context.order_id.as_ref());
            !message.mine
                && message.money == Some(MoneyFound::Kept)
                && other.is_some_and(|id| *id != order.id)
                && (message.cashu.as_ref()).is_some_and(|paid| paid.same_money(code))
        });
        return Some(
            if elsewhere {
                Money::OtherOrder
            } else {
                Money::Gone
            }
            .into(),
        );
    }
    // Another device of this person got the message without the code in it.
    let copy = sent(true).find(|message| buyer && message.is_payment_copy())?;
    Some(
        if copy.took_back {
            Money::Back
        } else if lost(copy) {
            Money::Taken
        } else {
            Money::Elsewhere
        }
        .into(),
    )
}

/// Two orders for the same things belong together when the second came this soon after the first ended, in seconds.
const RIGHT_AWAY: u64 = 600;

/// Orders that their buyer cancelled and sent again right away, such as with another escrow provider.
pub fn replaced<'a>(orders: impl Iterator<Item = &'a Order> + Clone) -> BTreeSet<String> {
    let cancelled = |order: &&Order| order.status == OrderStatus::Cancelled;
    let same = |old: &Order, new: &Order| {
        let things = |order: &Order| -> BTreeSet<String> {
            order.items.iter().map(|item| item.id.clone()).collect()
        };
        old.id != new.id
            && old.buyer == new.buyer
            && old.seller == new.seller
            && new.created_at >= old.created_at
            && new.created_at.abs_diff(old.updated_at) <= RIGHT_AWAY
            && !old.items.is_empty()
            && things(old) == things(new)
    };
    (orders.clone().filter(cancelled))
        .filter(|old| {
            let mut later = orders.clone().filter(|order| !cancelled(order));
            later.any(|new| same(old, new))
        })
        .map(|order| order.id.clone())
        .collect()
}

/// Whether the money a seller got for this order is what another order was paid with. `received` are the orders whose
/// money came.
pub fn paid_another(order: &Order, messages: &[Message], received: &BTreeSet<String>) -> bool {
    let about = |message: &&Message, of: &dyn Fn(&String) -> bool| {
        let id = message
            .context
            .as_ref()
            .and_then(|about| about.order_id.as_ref());
        !message.mine && id.is_some_and(of)
    };
    let here = messages.iter().filter(|m| about(m, &|id| *id == order.id));
    here.filter_map(|message| message.cashu.as_ref())
        .any(|code| {
            let there = messages
                .iter()
                .filter(|m| about(m, &|id| *id != order.id && received.contains(id)));
            there
                .filter_map(|message| message.cashu.as_ref())
                .any(|paid| paid.same_money(code))
        })
}

/// Two devices that send at the same moment don't know of each other yet, in seconds.
const AT_ONCE: u64 = 120;

/// Of payments that went out at once, whoever collects takes the oldest and whoever takes one back the newest, so both
/// can move at the same time. The messages come newest first.
fn to_collect<'a>(waiting: impl Iterator<Item = &'a Message>) -> Option<&'a Message> {
    let mut waiting = waiting.peekable();
    let newest = waiting.peek()?.created_at;
    waiting
        .filter(|message| newest.saturating_sub(message.created_at) <= AT_ONCE)
        .last()
}

/// Money that went out more than once for an order.
#[derive(Default)]
pub struct SentTwice<'a> {
    /// Nobody has collected these yet. Newest first, so that both devices offer to take back the same one.
    pub open: Vec<&'a Message>,
    /// None is left to take back.
    pub both: bool,
    /// Another one is gone, and nobody has said why.
    pub one: bool,
}

/// What the buyer paid more than once, or with `back` what the seller sent back more than once.
pub fn sent_twice<'a>(
    order: &Order,
    buyer: bool,
    messages: &'a [Message],
    back: bool,
) -> SentTwice<'a> {
    let Some(due) = order.payment.as_ref() else {
        return SentTwice::default();
    };
    let mine = buyer != back;
    let received = due.status == PaymentStatus::Received;
    let cancelled = order.status == OrderStatus::Cancelled;
    if back != cancelled && (back || !received) || order.escrow.escrow_trade_id.is_some() {
        return SentTwice::default();
    }
    let mut paid: Vec<&Message> = Vec::new();
    for message in messages {
        let about = message.context.as_ref();
        let here = message.mine == mine
            && !message.update
            && !message.other_order
            && message.delivery != "failed"
            && about.is_some_and(|context| context.order_id.as_ref() == Some(&order.id))
            && !due.missing.contains(&message.id);
        // This person took it back, or the other one did.
        let undone = message.took_back
            || match message.money {
                Some(MoneyFound::Kept) => mine,
                Some(MoneyFound::Gone) => !mine && !back,
                None => false,
            };
        // Another device's payment can come here without the code in it.
        let counts = message.is_payment_copy()
            || message.cashu.as_ref().is_some_and(|code| {
                let whole = if back {
                    due.is_returned_by(code)
                } else {
                    due.is_met_by(code)
                };
                let same = |known: &&Message| {
                    (known.cashu.as_ref()).is_some_and(|known| known.same_money(code))
                };
                whole && !paid.iter().any(same)
            });
        if here && !undone && counts {
            paid.push(message);
        }
    }
    let untouched = |message: &Message| message.money.is_none() && message.cashu.is_some();
    let near = |one: &Message, other: &Message| {
        one.id != other.id && one.created_at.abs_diff(other.created_at) <= AT_ONCE
    };
    let mut open: Vec<_> = (paid.iter().rev().copied())
        .filter(|message| untouched(message))
        .collect();
    let Some(&first) = open.first() else {
        let found = |money| paid.iter().filter(move |m| m.money == Some(money));
        let both = if mine {
            let mut gone = found(MoneyFound::Gone);
            gone.any(|one| found(MoneyFound::Gone).any(|other| near(one, other)))
        } else {
            found(MoneyFound::Kept).count() > 1
        };
        return SentTwice {
            open,
            both,
            one: false,
        };
    };
    // One that is gone may have been taken back on another device before this one went out.
    let counts = |message: &&&Message| {
        message.id != first.id
            && (untouched(message)
                || near(message, first)
                || if mine {
                    received && !back
                } else {
                    message.money == Some(MoneyFound::Kept)
                })
    };
    if !paid.iter().any(|message| counts(&message)) {
        open.clear();
    }
    // The seller confirmed the one that is gone.
    let gone = paid.iter().any(|m| m.money == Some(MoneyFound::Gone));
    SentTwice {
        one: mine && gone && !open.is_empty() && (back || !received),
        open,
        both: false,
    }
}

/// What an order says about money that went out twice, and the payments that can still be taken back.
pub fn twice<'a>(
    order: &Order,
    buyer: bool,
    messages: &'a [Message],
) -> Option<(Twice, Vec<&'a Message>)> {
    [true, false].into_iter().find_map(|back| {
        let found = sent_twice(order, buyer, messages, back);
        let kind = match (back, found.both, found.one) {
            (true, true, _) => Twice::ReturnedBoth,
            (false, true, _) => Twice::PaidBoth,
            (true, _, true) => Twice::ReturnedOne,
            (false, _, true) => Twice::PaidOne,
            (true, ..) => Twice::Returned,
            (false, ..) => Twice::Paid,
        };
        (found.both || !found.open.is_empty()).then_some((kind, found.open))
    })
}

/// Cancelling does not move money, so whoever has it is told what to do with it.
fn cancelled_money(
    order: &Order,
    buyer: bool,
    money: Option<Money>,
    courier: bool,
) -> Option<&'static str> {
    let received =
        matches!(&order.payment, Some(payment) if payment.status == PaymentStatus::Received);
    let pick = |own: &'static str, other: &'static str| Some(if buyer { own } else { other });
    match money {
        Some(Money::Returning) => pick("cancelled-collect", "refund-sent"),
        Some(Money::ReturnedElsewhere) => pick("cancelled-back-elsewhere", "refund-sent"),
        Some(Money::Returned) => pick("refunded-buyer", "refunded-seller"),
        Some(Money::Back) if buyer => Some("refunded-buyer"),
        _ if received => pick("cancelled-owed", "cancelled-return"),
        Some(Money::Taken) => pick("cancelled-unclear", "cancelled-return"),
        Some(Money::Gone) if !buyer && order.delivery_request.is_none() && !courier => {
            Some("cancelled-gone")
        }
        Some(Money::Elsewhere) => pick("cancelled-elsewhere", "cancelled-uncollected"),
        Some(Money::Sent) => pick("cancelled-take-back", "cancelled-uncollected"),
        _ => None,
    }
}

/// What cancelling means for money that was already sent, or for a parcel somebody carries.
fn cancel_key(order: &Order, buyer: bool, facts: &Facts) -> Option<&'static str> {
    if order.status.terminal() {
        return None;
    }
    let money = facts.money;
    let escrow = order.escrow.escrow_trade_id.is_some();
    let moving = order.status == OrderStatus::InTransit;
    let accepted = order.status == OrderStatus::Accepted;
    let paid = !escrow
        && order.payment.as_ref().is_some_and(|payment| {
            payment.status == PaymentStatus::Received || money == Some(Money::Taken) && !buyer
        });
    // What somebody carries comes first: money can be sent back from anywhere.
    if moving && parcel(order, facts) {
        return Some(match (buyer, paid) {
            (true, true) => "cancel-job-moving-paid",
            (true, false) => "cancel-job-moving",
            (false, true) => "cancel-job-holding-paid",
            (false, false) => "cancel-job-holding",
        });
    }
    // A payment that was cut off may still go through.
    if buyer && escrow && accepted && !facts.locked && facts.helper.is_none() {
        return Some("cancel-unlocked");
    }
    if order.payment.is_some() && !escrow {
        match (buyer, money) {
            (true, _) if paid => return Some("cancel-paid-buyer"),
            (false, _) if paid => return Some("cancel-paid-seller"),
            (true, Some(Money::Taken | Money::Again)) => return Some("cancel-unclear-buyer"),
            (true, Some(Money::Sent | Money::Elsewhere)) => {
                return Some("cancel-uncollected-buyer");
            }
            (false, Some(Money::Sent | Money::Elsewhere)) => {
                return Some("cancel-uncollected-seller");
            }
            (true, _) if facts.unsent.is_some() => return Some("cancel-unsent-buyer"),
            _ => {}
        }
    }
    if moving && order.delivery_request.is_some() {
        return Some("cancel-trip");
    }
    if moving {
        return Some("cancel-left");
    }
    (accepted && !buyer && parcel(order, facts)).then_some("cancel-job")
}

/// The question before cancelling an order that was paid, or that somebody carries.
pub fn cancel_question(order: &Order, role: &str, facts: &Facts, other: &str) -> Option<NextStep> {
    let buyer = role == "buyer";
    (buyer || role == "seller").then_some(())?;
    words(cancel_key(order, buyer, facts)?, other)
}

fn finish_key(order: &Order, buyer: bool, facts: &Facts) -> Option<&'static str> {
    order.delivery_request.as_ref().filter(|_| buyer)?;
    match order.status {
        OrderStatus::Accepted if parcel(order, facts) => Some("finish-early"),
        OrderStatus::Accepted => Some("finish-early-trip"),
        OrderStatus::InTransit if !parcel(order, facts) => Some("finish-trip"),
        // Whoever booked a courier for something they bought is where it arrives.
        OrderStatus::InTransit if job_for_purchase(order) => None,
        OrderStatus::InTransit => Some("finish-sent"),
        _ => None,
    }
}

/// Whoever booked a courier or a driver can finish the job when the other person never does. One wrong press would end
/// it for everyone, so they are asked, unless the parcel is on its way to them.
pub fn finish_question(order: &Order, role: &str, facts: &Facts, other: &str) -> Option<NextStep> {
    words(finish_key(order, role == "buyer", facts)?, other)
}

fn archive_key(order: &Order, step: &str) -> Option<&'static str> {
    if step.starts_with("cancelled-return") {
        return Some("archive-owing");
    }
    match step {
        "cancelled-owed" | "cancelled-unclear" => Some("archive-owed"),
        // The service's fee can take all of a single sat, which would keep the order here for good.
        "cancelled-take-back" => (order.payment.as_ref())
            .is_some_and(|payment| payment.amount == "1")
            .then_some("archive-tiny"),
        _ => None,
    }
}

/// The question before putting away an order while somebody still has the other person's money.
pub fn archive_question(order: &Order, step: Option<&NextStep>, other: &str) -> Option<NextStep> {
    words(archive_key(order, &step?.key)?, other)
}

/// The heading above the amount of a direct payment.
pub fn payment_title(order: &Order, role: &str, facts: &Facts) -> Option<&'static str> {
    let money = facts.unsettled(order, role == "buyer");
    let payment = order.payment.as_ref()?;
    if order.escrow.escrow_trade_id.is_some() {
        return None;
    }
    let (buyer, cancelled) = (role == "buyer", order.status == OrderStatus::Cancelled);
    Some(match money {
        Some(Money::Back | Money::Returned) if cancelled => "Money back",
        Some(Money::Returning) if cancelled => "Sent back",
        // How much came back is known only where it was collected.
        Some(Money::ReturnedElsewhere) if cancelled => "Paid",
        _ if payment.status == PaymentStatus::Received && buyer => "Paid",
        Some(Money::Taken) if buyer => "Collected, not confirmed",
        _ if payment.status == PaymentStatus::Received || money == Some(Money::Taken) => {
            "Payment received"
        }
        Some(Money::Sent | Money::Elsewhere) if buyer => "Sent, not collected yet",
        Some(Money::Sent | Money::Elsewhere) => "Not collected yet",
        _ if cancelled && buyer && facts.unsent.is_some() => "Never arrived",
        _ if cancelled => "Not paid",
        _ => "Payment requested",
    })
}

pub fn next_step(order: &Order, role: &str, facts: Facts, other: &str) -> Option<NextStep> {
    let note = goods_out(order, role, &facts);
    let over = sale_over(order, role, &facts).and_then(|key| words(key, other));
    let key = key(order, role, facts.clone())?;
    let courier = courier_gone(order, role, key, &facts).and_then(|key| words(key, other));
    let mut step = words(key, other)?;
    if let Some(over) = over {
        step.detail = format!("{} {}", over.detail, step.detail);
    }
    if let Some(note) = note {
        let NextStep { detail, .. } = words(note, other)?;
        step.detail = match step.key.as_str() {
            "cancelled-out" | "cancelled-other-out" => detail,
            _ => format!("{} {detail}", step.detail),
        };
        (step.protected, step.apart) = (false, true);
    }
    if let Some(courier) = courier {
        step.detail = format!("{} {}", step.detail, courier.detail);
    }
    if let Some(unsent) = unsent_note(key, &facts).and_then(|key| words(key, other)) {
        if unsent.title.is_empty() {
            step.detail = format!("{} {}", step.detail, unsent.detail);
        } else {
            (step.yours, step.title, step.detail) = (unsent.yours, unsent.title, unsent.detail);
        }
    }
    if let Some(twice) = twice_note(order, role, key, &facts).and_then(|key| words(key, other)) {
        step.detail = format!("{} {}", step.detail, twice.detail);
        step.gone |= twice.gone;
    }
    Some(step)
}

fn words(key: &str, other: &str) -> Option<NextStep> {
    let step = STEPS.get(key)?;
    Some(NextStep {
        key: key.into(),
        yours: step.yours,
        title: step.title.replace("{other}", other),
        detail: step.detail.replace("{other}", other),
        protected: step.protected,
        apart: step.apart,
        gone: matches!(
            key,
            "payment-gone"
                | "payment-other-order"
                | "wait-confirm"
                | "pay-again"
                | "cancelled-unclear"
                | "paid-twice-one"
                | "returned-twice-one"
        ),
    })
}

/// Money somebody can still take back is collected before anything is handed over.
pub fn uncollected(order: &Order, step: Option<&NextStep>) -> bool {
    order.status == OrderStatus::Accepted && step.is_some_and(|step| step.key == "collect-payment")
}

/// The same buttons, in the same order, as the web app's order page.
pub fn actions(view: &OrderView, facts: &Facts, held: bool) -> Vec<Action> {
    use OrderStatus::{Accepted, InTransit, Requested};
    let order = &view.order;
    let role = view.role.as_deref().unwrap_or_default();
    let (buyer, seller) = (role == "buyer", role == "seller");
    let mut list: Vec<Action> = vec![];
    if !buyer && !seller {
        return list;
    }
    let step = view.next_step.as_ref().map_or("", |step| &step.key);
    let pays = matches!(step, "pay" | "pay-again" | "pay-more" | "pay-no-place");
    let out = goods_out(order, role, facts);
    let (is_out, carried) = (
        out.is_some(),
        matches!(
            out,
            Some(
                "goods-out-seller-courier" | "goods-out-seller-dropped" | "goods-out-buyer-dropped"
            )
        ),
    );
    let escrow = order.escrow.escrow_trade_id.is_some();
    let stops = &order.shipment.stops;
    let done = order.status.terminal();
    let moving = matches!(order.status, Accepted | InTransit);
    let accepted = order.status == Accepted;
    let pickup = order.fulfillment == Some(Fulfillment::Pickup);
    let own_courier = order.fulfillment == Some(Fulfillment::BuyerCourier);
    let courier = view.delivery_order_id.is_some() || order.pickup_authorization.is_some();
    let payment = order.payment.as_ref().map(|p| &p.status);
    let driving = order.delivery_request.is_some()
        && seller
        && moving
        && matches!(stops.as_slice(), [a, b] if a.id == "pickup" && b.id == "destination");
    let organizer = match order.fulfillment {
        Some(Fulfillment::MerchantDelivery) => seller,
        Some(Fulfillment::Pickup) => false,
        _ => buyer,
    };
    let collects = !held
        // The shop's scan said already that a courier has it.
        && (accepted || moving && order.delivery_request.is_none())
        && !escrow
        && view.pickup_receipt_role == Some(PickupReceiptRole::Collector)
        && view.pickup_receipt.is_none();
    // Confirming the handover finishes an order that is collected.
    let confirming = pickup
        && view.pickup_receipt_role == Some(PickupReceiptRole::Merchant)
        && facts.acknowledged
        && !facts.confirmed;
    let has_it = buyer && pickup && view.pickup_receipt.is_some();
    let mut add = |id: &str, label: &str, primary: bool, other: bool| {
        list.push(Action {
            id: id.into(),
            label: label.into(),
            primary,
            other,
        });
    };
    if !held && moving {
        match view.pickup_receipt_role {
            Some(PickupReceiptRole::Merchant) if facts.acknowledged && !facts.confirmed => {
                add("confirm-handover", "Confirm handover", true, false);
            }
            // Releasing protected money already says the buyer has the order. Whoever still has to pay does that first.
            // Without a price the courier asks for one first.
            _ if collects && !pays => {
                // Right after paying it is not where "Pay" was: a second tap would say that the goods are here.
                let paid_now = step == "wait-collect";
                let now = step != "job-ask-price" && !paid_now;
                add("collected", "I’ve picked it up", now, paid_now)
            }
            _ => {}
        }
    }
    if !held
        && organizer
        && accepted
        && order.delivery_request.is_none()
        && !courier
        && order.shipment.tracking_url.is_none()
        && (seller || !stops.is_empty())
        && !stops.iter().any(|stop| stop.courier_pubkey.is_some())
    {
        let again = matches!(step, "rebook-courier" | "courier-left");
        add(
            "book-courier",
            "Book a courier",
            own_courier || again,
            false,
        );
    }
    if view.delivery_order_id.is_some() {
        add("open-delivery", "View delivery", false, true);
    }
    if let Some(money) = facts.courier_money.filter(|money| !money.settled()) {
        // Money that is there to be had takes one press; the rest is on that delivery's own page.
        let (id, label) = match money {
            CourierMoney::Asked => ("open-owed", "Pay the courier"),
            CourierMoney::Owed => ("open-owed", "Get your money from the courier"),
            CourierMoney::Twice => ("open-owed", "Take one payment back"),
            CourierMoney::TakeBack => ("take-back-owed", "Take back what you paid the courier"),
            _ => ("collect-owed", "Collect the courier’s refund"),
        };
        // Once the order is over, this is all that is left to do.
        let left = money == CourierMoney::TakeBack && order.status == OrderStatus::Cancelled;
        add(id, label, money == CourierMoney::Asked || left, false);
    }
    if view.source_order_id.is_some() {
        add("open-source", "View product order", false, true);
    }
    if !escrow && seller && !matches!(order.status, Requested | OrderStatus::Cancelled) {
        if payment.is_none() {
            let now = matches!(step, "ask-payment" | "ask-late-payment" | "job-ask-price");
            // Something free is paid for only when the two of them think again.
            let free = facts.cost == Some(Cost::Free);
            add("request-payment", "Request payment", now, free);
            // Paid in cash or elsewhere: puts the finished job away.
            if step == "ask-late-payment" {
                add("already-paid", "Already paid", false, false);
            }
        } else if payment == Some(&PaymentStatus::Requested) {
            if facts.money == Some(Money::Sent) {
                add("collect", "Collect payment", true, false);
                // Only for money that reached another wallet: apps offer it once collecting has failed.
                add(
                    "confirm-collected",
                    "I already have this money",
                    false,
                    true,
                );
            } else {
                let now = step == "confirm-money";
                // Money that did not come is not confirmed by mistake.
                let twice = matches!(facts.money, Some(Money::OtherOrder | Money::Gone));
                if twice {
                    add("ask-again", "Ask to pay again", true, false);
                }
                // Money that this wallet took in needs no second question.
                let id = if facts.money == Some(Money::Taken) {
                    "confirm-here"
                } else {
                    "confirm-payment"
                };
                add(id, "Confirm payment received", now, twice);
                // A mistyped amount can be put right until the money arrives.
                if !now {
                    add("change-payment", "Change the amount", false, true);
                }
            }
        }
    }
    if !escrow
        && buyer
        && payment == Some(&PaymentStatus::Requested)
        && matches!(facts.money, None | Some(Money::Back | Money::Again))
        && order.status != OrderStatus::Cancelled
        && facts.unsent != Some(Unsent::Moving)
    {
        let cut_off = facts.unsent == Some(Unsent::Due);
        let label = if cut_off { "Finish paying" } else { "Pay" };
        add("pay", label, !facts.asks_more, false);
    }
    // Money that never went anywhere is one press away.
    if !view.unsent.is_empty() {
        let now = step == "cancelled-unsent";
        add("bring-back", "Take your money back", now, false);
    }
    // Money sent straight to somebody stays the sender's until it is collected.
    // Nobody has to take money back that is on its way, unless it went out twice: then the step asks for it.
    let cancelled = order.status == OrderStatus::Cancelled;
    let twice = facts.twice.is_some_and(|twice| twice.is_open_for(buyer));
    if step == "cancelled-take-back"
        || (step == "wait-collect" && facts.money == Some(Money::Sent))
        || twice
    {
        add(
            "take-back",
            "Take the money back",
            cancelled,
            !cancelled && !twice,
        );
    }
    match step {
        "cancelled-collect" => add("collect", "Collect the money", true, false),
        "cancelled-return" | "cancelled-return-other" | "cancelled-return-left" => {
            match facts.unsent {
                Some(Unsent::Moving) => {}
                Some(Unsent::Due) => add("send-back", "Finish sending it back", true, false),
                _ => add("send-back", "Send the money back", true, false),
            }
        }
        "cancelled-owed"
        | "cancelled-unclear"
        | "cancelled-back-elsewhere"
        | "wait-confirm"
        | "pay-again"
        | "declined"
        | "done-check"
        | "done-check-unpaid"
        | "done-check-pickup"
        | "done-check-pickup-unpaid"
        | "job-wait-price"
        | "pay-no-place"
        | "protected-pay-no-place"
        | "wait-pickup-place"
        | "wait-request-no-place"
        | "goes-on-buyer"
            if buyer && !is_out =>
        {
            add("message", "Message", false, false);
        }
        "pay-more" => add("message", "Message", true, false),
        "cancelled-job"
        | "cancelled-other-job"
        | "cancelled-gone"
        | "payment-gone"
        | "payment-other-order" => add("message", "Message", false, false),
        _ => {}
    }
    if is_out {
        // Money is one press away; how the parcel comes back takes words.
        let money = matches!(
            step,
            "cancelled-take-back"
                | "cancelled-unsent"
                | "cancelled-collect"
                | "cancelled-return"
                | "cancelled-return-other"
                | "cancelled-return-left"
        );
        if carried {
            add("message-courier", "Message courier", !money, false);
        }
        add("message", "Message", !money && !carried, false);
    }
    match step {
        // A courier for an order is booked again on that order.
        "refunded-other-job" | "cancelled-other" | "cancelled-other-out" | "declined"
            if buyer && order.delivery_request.is_some() && view.source_order_id.is_none() =>
        {
            add("find-other", "Find someone else", !is_out, false);
        }
        // Whoever was left standing need not wait until their money is back.
        "cancelled-owed"
        | "cancelled-unclear"
        | "cancelled-collect"
        | "cancelled-take-back"
        | "cancelled-unsent"
        | "cancelled-elsewhere"
        | "cancelled-back-elsewhere"
            if facts.cancelled_by_other
                && buyer
                && order.delivery_request.is_some()
                && view.source_order_id.is_none() =>
        {
            add("find-other", "Find someone else", false, false);
        }
        // Their own reason may be gone soon, such as a provider who never answered. After a good trip people want
        // the same driver again.
        _ if (matches!(step, "cancelled" | "refunded-buyer") || step.starts_with("done-"))
            && buyer
            && order.delivery_request.is_some()
            && view.source_order_id.is_none() =>
        {
            let same = step.starts_with("done-");
            let id = if same { "book-again" } else { "find-other" };
            add(id, "Book again", false, false);
        }
        "courier-left" | "courier-left-buyer" => {
            add("message-courier", "Message courier", false, false);
        }
        _ if courier_gone(order, role, step, facts) == Some("courier-dropped") => {
            add("message-courier", "Message courier", false, false);
        }
        _ => {}
    }
    if !escrow && seller && order.status == Requested {
        add("accept", "Accept order", true, false);
    }
    if seller && moving && stops.is_empty() && (pickup || own_courier) {
        // Asked for once it is the next thing to do; until then it is only possible.
        let now = matches!(
            step,
            "pickup-ready"
                | "pickup-place"
                | "pickup-place-ask"
                | "add-pickup-address"
                | "goes-on-seller"
        );
        add("pickup-address", "Add pickup address", now, !now);
    }
    if !held && accepted && seller && !pickup {
        if !driving {
            let later = matches!(
                step,
                "add-pickup-address"
                    | "wait-courier-booking"
                    | "wait-courier-accept"
                    | "confirm-handover"
                    | "payment-gone"
                    | "payment-other-order"
            );
            add(
                "send",
                "Mark on the way",
                !later && matches!(step, "" | "send" | "send-agreed"),
                later,
            );
        } else if view.pickup_receipt_role != Some(PickupReceiptRole::Collector) {
            let label = if parcel(order, facts) {
                "I’ve picked it up"
            } else {
                "Start the trip"
            };
            add("send", label, step != "job-ask-price", false);
        }
    }
    // Whoever collects says so once: the button for that comes first, and this one after it.
    let collecting = pickup && buyer && collects && !pays;
    // Releasing the money says that it arrived, unless somebody else decided about the money.
    let releases = escrow && buyer && facts.trouble != Some(Trouble::Decided);
    if !held && moving && !releases && !(driving && accepted) && !collecting && !confirming {
        // A trip is finished; only a parcel is delivered. "Arrived" could be the courier at the door.
        let job = order.delivery_request.as_ref();
        let label = match (pickup, buyer, job.is_some()) {
            (true, ..) => "Mark picked up",
            (.., true) if !parcel(order, facts) => "Finish the trip",
            (_, true, false) => "Mark received",
            _ => "Mark delivered",
        };
        // Before anything has moved this is only a way out, such as when the other person never updates the order.
        // Whoever collects pays first.
        let unpaid = matches!(step, "payment-gone" | "payment-other-order");
        let asks = finish_key(order, buyer, facts).is_some();
        let shown =
            !asks && order.status == InTransit || pickup && !(buyer && pays) && !has_it && !unpaid;
        add(
            "finish",
            label,
            shown && !pickup && (buyer || driving) && !pays,
            !shown,
        );
    }
    // Whoever said they have the goods sorts out the rest with the seller.
    if !done && !has_it && !facts.locked && !facts.elsewhere {
        let decline = order.status == Requested && seller;
        let job = order.delivery_request.as_ref().filter(|_| seller);
        add(
            "cancel",
            match job {
                _ if decline => "Decline request",
                Some(_) if order.status == InTransit && parcel(order, facts) => {
                    "I can’t deliver this"
                }
                Some(_) if order.status == InTransit => "I can’t finish this trip",
                _ => "Cancel order",
            },
            false,
            !(decline && !escrow),
        );
    }
    // Money that waits comes before setting off: until it is collected, the sender can take it back.
    if list.iter().any(|action| action.id == "collect") {
        for action in &mut list {
            action.primary = action.id == "collect";
        }
    }
    list.sort_by_key(|action| (action.other, !action.primary));
    list
}

/// The agreed price is asked for with one press once it is known in sats, together with accepting the order.
/// Apps ask at their usual payment service and write the amount on the button.
pub fn offer_ask(view: &mut OrderView) {
    if view.ask_sats.is_none() {
        return;
    }
    // Where to pick it up comes first, and then the price is still one press away.
    let step = view.next_step.as_ref().map_or("", |step| &step.key);
    let later = matches!(step, "pickup-place-ask" | "hand-to-courier-unpaid");
    let Some(at) = view.actions.iter().position(|action| {
        (action.primary || later) && matches!(action.id.as_str(), "accept" | "request-payment")
    }) else {
        return;
    };
    let action = &mut view.actions[at];
    let (accepts, primary) = (action.id == "accept", action.primary);
    action.primary = false;
    action.label = if accepts {
        "Accept only"
    } else {
        "Ask for another amount"
    }
    .into();
    view.actions.insert(
        at,
        Action {
            id: if accepts { "accept-ask" } else { "ask" }.into(),
            label: if accepts {
                "Accept and ask for payment"
            } else {
                "Ask for payment"
            }
            .into(),
            primary,
            other: false,
        },
    );
}

/// A seller whose listing is still up can take it down from the sale, first of all once that is done.
pub fn offer_take_down(view: &mut OrderView) {
    use OrderStatus::{Accepted, Delivered, InTransit};
    let sale = view.role.as_deref() == Some("seller") && view.order.delivery_request.is_none();
    if sale && matches!(view.order.status, Accepted | InTransit | Delivered) {
        view.actions.push(Action {
            id: "close-listing".into(),
            label: "Take the listing down".into(),
            primary: false,
            other: view.order.status != Delivered,
        });
        view.actions.sort_by_key(|action| action.other);
    }
}

/// The scan finishes the handover, so an unpaid order says so first.
pub fn unpaid_scan(view: &OrderView) -> Option<&'static str> {
    let step = view.next_step.as_ref()?;
    let scans = view.pickup_receipt_role == Some(PickupReceiptRole::Merchant);
    let unpaid = matches!(
        &*step.key,
        "wait-payment"
            | "pickup-place"
            | "ask-payment"
            | "pickup-place-ask"
            | "payment-gone"
            | "payment-other-order"
    );
    (scans && unpaid)
        .then_some("Not paid yet. Scan only if you agreed on another way to pay, such as cash.")
}

/// What the shop does with the code. Its next step says so while the courier is coming, and not while it is about money.
pub fn compare_code(view: &OrderView) -> Option<&'static str> {
    let step = view.next_step.as_ref()?;
    let shown = view.pickup_code.is_some() && view.role.as_deref() == Some("buyer");
    (shown && step.key != "job-wait-collect-here")
        .then_some("Check that they show the same pickup code when they collect it.")
}

/// What both people at the counter read aloud when a courier collects, once somebody is coming for it.
pub fn pickup_code(view: &OrderView, held: bool, courier: Option<&OrderStatus>) -> Option<String> {
    let order = &view.order;
    let coming = !matches!(
        courier,
        Some(OrderStatus::Requested | OrderStatus::Cancelled)
    );
    if held
        || !coming
        || order.status != OrderStatus::Accepted
        || !match view.role.as_deref() {
            Some("seller") => true,
            // The courier's job, seen by the shop that booked them.
            Some("buyer") => from_here(order),
            _ => false,
        }
    {
        return None;
    }
    let reference = order
        .delivery_request
        .as_ref()
        .and_then(|request| request.collection.as_ref())
        .map(|collection| &collection.reference)
        .or(order
            .pickup_authorization
            .as_ref()
            .map(|value| &value.reference))?;
    let code: String = reference
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(8)
        .collect();
    (!code.is_empty()).then(|| code.to_ascii_uppercase())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn shared_cases_and_texts_match_the_web_app() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../../shared/order-next-step/vectors.json"))
                .unwrap();
        assert!(cases.len() > 50);
        let mut seen = std::collections::BTreeSet::new();
        for case in &cases {
            let given = &case["order"];
            let mut full = json!({"id":"o","buyer":"b","seller":"s","items":[],"createdAt":1,
                "updatedAt":1,"shipment":{"stops":[]}});
            for (name, value) in given.as_object().unwrap() {
                match name.as_str() {
                    "payment" => {
                        full["payment"] =
                            json!({"mint":"","amount":"1","unit":"sat","status":value["status"]});
                    }
                    "pickupAuthorization" => {
                        full["pickupAuthorization"] =
                            json!({"courierPubkey":"c","reference":value["reference"]});
                    }
                    "deliveryRequest" => {
                        full["deliveryRequest"] = value.clone();
                        for place in ["pickup", "destination"] {
                            full["deliveryRequest"][place]["label"] = json!("");
                        }
                    }
                    "status" | "fulfillment" | "escrowTradeId" | "shipment" => {
                        full[name] = value.clone();
                    }
                    _ => {}
                }
            }
            let order: Order = serde_json::from_value(full).unwrap();
            let facts = Facts {
                unsent: serde_json::from_value(given["unsent"].clone()).unwrap(),
                twice: serde_json::from_value(given["twice"].clone()).unwrap(),
                reused: given["reused"] == true,
                replaced: given["replaced"] == true,
                trouble: serde_json::from_value(given["trouble"].clone()).unwrap(),
                given_back: given["givenBack"] == true,
                decided_back: given["decidedBack"] == true,
                helper: serde_json::from_value(given["helper"].clone()).unwrap(),
                locked: given["locked"] == true,
                elsewhere: given["elsewhere"] == true,
                courier_declined: given["courierDeclined"] == true,
                stranded: given["stranded"] == true,
                cancelled_by_other: given["cancelledByOther"] == true,
                asks_more: given["asksMore"] == true,
                declined: given["declined"] == true,
                left: given["left"] == true,
                reported: given["reported"] == true,
                checking: given["checking"] == true,
                released: given["released"] == true,
                money: serde_json::from_value(given["money"].clone()).unwrap(),
                cost: serde_json::from_value(given["cost"].clone()).unwrap(),
                ride: given["ride"] == true,
                courier_booked: given.get("deliveryOrderId").is_some(),
                sale_over: given["saleOver"] == true,
                courier_money: given.get("courierMoney").map(|money| {
                    match money.as_str().unwrap() {
                        "asked" => CourierMoney::Asked,
                        "owed" => CourierMoney::Owed,
                        "take-back" => CourierMoney::TakeBack,
                        "sent-back" => CourierMoney::SentBack,
                        "twice" => CourierMoney::Twice,
                        "sent" => CourierMoney::Sent,
                        "paid" => CourierMoney::Paid,
                        other => panic!("{other}"),
                    }
                }),
                courier: given
                    .get("courierStatus")
                    .map(|status| serde_json::from_value(status.clone()).unwrap()),
                acknowledged: given.get("pickupReceipt").is_some(),
                confirmed: given["pickupReceipt"]["state"] == "confirmed",
            };
            let role = case["role"].as_str().unwrap();
            let found = key(&order, role, facts.clone());
            assert_eq!(found, case["key"].as_str(), "{}", case["name"]);
            seen.extend(found);
            let note = goods_out(&order, role, &facts)
                .or(sale_over(&order, role, &facts))
                .or(found.and_then(|key| courier_gone(&order, role, key, &facts)))
                .or(found.and_then(|key| unsent_note(key, &facts)))
                .or(found.and_then(|key| twice_note(&order, role, key, &facts)));
            assert_eq!(note, case["note"].as_str(), "{}", case["name"]);
            seen.extend(note);
            if let Some(question) = case["cancel"].as_str() {
                let asked = cancel_key(&order, role == "buyer", &facts);
                assert_eq!(asked, Some(question), "{}", case["name"]);
                seen.extend(asked);
            }
            if let Some(question) = case.get("finish") {
                let asked = finish_key(&order, role == "buyer", &facts);
                assert_eq!(asked, question.as_str(), "{}", case["name"]);
                seen.extend(asked);
            }
            if let Some(question) = case["archive"].as_str() {
                let asked = found.and_then(|key| archive_key(&order, key));
                assert_eq!(asked, Some(question), "{}", case["name"]);
                seen.extend(asked);
            }
            if let Some(title) = case["paymentTitle"].as_str() {
                assert_eq!(
                    payment_title(&order, role, &facts),
                    Some(title),
                    "{}",
                    case["name"]
                );
            }
        }
        assert_eq!(STEPS.len(), seen.len(), "every text is reachable");
    }

    #[test]
    fn an_order_without_a_price_is_told_from_a_free_one() {
        let cost = |prices: &[&str], delivery: Option<&str>| {
            let items: Vec<Value> = prices
                .iter()
                .map(|price| json!({"id":"i","title":"","price":price,"currency":"EUR","quantity":1}))
                .collect();
            let mut full = json!({"id":"o","buyer":"b","seller":"s","items":items,"createdAt":1,
                "updatedAt":1,"status":"accepted","shipment":{"stops":[]}});
            if let Some(price) = delivery {
                full["deliveryCost"] = json!({"price":price,"currency":"EUR"});
            }
            Cost::of(&serde_json::from_value(full).unwrap())
        };
        assert_eq!(cost(&[""], None), Some(Cost::Open));
        assert_eq!(cost(&["5", "ask me"], None), Some(Cost::Open));
        assert_eq!(cost(&["1e3"], None), Some(Cost::Open));
        assert_eq!(cost(&["5"], None), None);
        assert_eq!(cost(&["0", "0.00"], None), Some(Cost::Free));
        assert_eq!(cost(&["0"], Some("4")), None);
        assert_eq!(cost(&["0"], Some("0")), Some(Cost::Free));
        assert_eq!(cost(&[], None), None);
    }

    #[test]
    fn a_sale_offers_to_take_its_listing_down_first_of_all_once_it_is_done() {
        let offered = |role: &str, status: &str| {
            let mut view: OrderView =
                serde_json::from_value(json!({"id":"o","buyer":"b","seller":"s",
                "items":[],"createdAt":1,"updatedAt":1,"shipment":{"stops":[]},"status":status,
                "archived":false,"role":role,"sync":"sent","locationFresh":false}))
                .unwrap();
            offer_take_down(&mut view);
            view.actions.first().map(|action| action.other)
        };
        assert_eq!(offered("seller", "delivered"), Some(false));
        assert_eq!(offered("seller", "accepted"), Some(true));
        assert_eq!(offered("seller", "requested"), None);
        assert_eq!(offered("seller", "cancelled"), None);
        assert_eq!(offered("buyer", "delivered"), None);
    }

    #[test]
    fn after_the_seller_has_the_money_another_code_changes_nothing() {
        let order = |status: &str| -> Order {
            serde_json::from_value(
                json!({"id":"o","buyer":"b","seller":"s","items":[],"createdAt":1,
                "updatedAt":1,"shipment":{"stops":[]},"status":"delivered",
                "payment":{"mint":"m","amount":"24","unit":"sat","status":status}}),
            )
            .unwrap()
        };
        let message = |id: &str, amount: &str, money: Option<&str>| -> Message {
            serde_json::from_value(json!({"id":id,"text":"","mine":true,"created_at":1,"delivery":"sent",
                "context":{"thread_id":"t","order_id":"o"},"money":money,
                "cashu":{"token":id,"amount":amount,"mint":"m","unit":"sat","status":"unverified"}}))
            .unwrap()
        };
        let sent = [
            message("paid", "24", Some("gone")),
            message("extra", "451", None),
        ];
        let found = |status| direct_money(&order(status), true, &sent).unwrap();
        assert_eq!(found("received").money, Money::Taken);
        assert_eq!(found("received").refunded, None);
        assert_eq!(found("requested").message.as_deref(), Some("extra"));
        // Paid again after taking it back: the seller has the money, also once the order is cancelled.
        let again = [
            message("first", "24", Some("kept")),
            message("again", "24", None),
        ];
        let mut order = order("received");
        assert_eq!(
            direct_money(&order, true, &again).unwrap().money,
            Money::Taken
        );
        order.status = OrderStatus::Cancelled;
        let found = direct_money(&order, true, &again).unwrap();
        assert_eq!((found.money, found.refunded), (Money::Taken, None));
        assert_eq!(
            cancelled_money(&order, true, Some(found.money), false),
            Some("cancelled-owed")
        );
    }

    #[test]
    fn of_two_payments_the_older_is_collected_and_the_newer_taken_back() {
        let order = |status: &str, due: &str| -> Order {
            serde_json::from_value(
                json!({"id":"o","buyer":"b","seller":"s","items":[],"createdAt":1,
                "updatedAt":1,"shipment":{"stops":[]},"status":status,
                "payment":{"mint":"m","amount":"24","unit":"sat","status":due}}),
            )
            .unwrap()
        };
        let message = |id: &str, at: u64, mine: bool, money: Option<&str>| -> Message {
            serde_json::from_value(
                json!({"id":id,"text":"","mine":mine,"created_at":at,"delivery":"sent",
                "context":{"thread_id":"t","order_id":"o"},"money":money,
                "cashu":{"token":id,"amount":"24","mint":"m","unit":"sat","status":"unverified"}}),
            )
            .unwrap()
        };
        for (status, buyer) in [("accepted", false), ("cancelled", true)] {
            let order = order(status, if buyer { "received" } else { "requested" });
            let collects = |messages: &[Message]| {
                let found = direct_money(&order, buyer, messages).unwrap();
                found.message.unwrap()
            };
            let two = [message("a", 10, false, None), message("b", 12, false, None)];
            assert_eq!(collects(&two), "a");
            let late = [
                message("a", 10, false, None),
                message("b", 900, false, None),
            ];
            assert_eq!(collects(&late), "b", "sent again long after");
            let gone = [
                message("a", 10, false, Some("gone")),
                message("b", 12, false, None),
            ];
            assert_eq!(collects(&gone), "b");
            let sent = [message("a", 10, true, None), message("b", 12, true, None)];
            let (_, open) = twice(&order, !buyer, &sent).unwrap();
            assert_eq!(open[0].id, "b", "both can move at the same time");
        }
    }

    #[test]
    fn one_of_two_payments_is_taken_back_where_the_step_asks_for_it() {
        let shown = |twice: Option<Twice>, money: Money, due: &str| {
            let mut view: OrderView = serde_json::from_value(json!({"id":"o","buyer":"b","seller":"s","items":[],
                "createdAt":1,"updatedAt":1,"shipment":{"stops":[]},"status":"accepted","fulfillment":"merchant-delivery",
                "payment":{"mint":"m","amount":"24","unit":"sat","status":due},
                "archived":false,"role":"buyer","sync":"sent","locationFresh":false}))
            .unwrap();
            let facts = Facts {
                twice,
                money: Some(money),
                ..Facts::default()
            };
            view.next_step = next_step(&view.order, "buyer", facts.clone(), "Sam");
            let actions = actions(&view, &facts, false);
            let back = actions.into_iter().find(|a| a.id == "take-back");
            back.map(|action| action.other)
        };
        assert_eq!(shown(None, Money::Sent, "requested"), Some(true));
        assert_eq!(
            shown(Some(Twice::Paid), Money::Sent, "requested"),
            Some(false)
        );
        assert_eq!(
            shown(Some(Twice::Paid), Money::Taken, "received"),
            Some(false)
        );
        assert_eq!(shown(None, Money::Taken, "received"), None);
    }

    #[test]
    fn an_order_that_was_sent_again_is_told_from_one_that_ended() {
        let order = |id: &str, item: &str, status: &str, from: u64, until: u64| -> Order {
            serde_json::from_value(
                json!({"id":id,"buyer":"b","seller":"s","createdAt":from,"updatedAt":until,
                "items":[{"id":item,"title":"Vase","price":"1","currency":"EUR","quantity":1}],
                "shipment":{"stops":[]},"status":status}),
            )
            .unwrap()
        };
        let old = order("old", "vase", "cancelled", 1000, 1100);
        let is = |others: &[Order]| {
            let all = std::iter::once(&old).chain(others);
            replaced(all).contains("old")
        };
        assert!(!is(&[]));
        assert!(is(&[order("new", "vase", "requested", 1099, 1099)]));
        assert!(is(&[order("new", "vase", "accepted", 1105, 9000)]));
        assert!(!is(&[order("new", "lamp", "requested", 1105, 1105)]));
        assert!(!is(&[order("new", "vase", "cancelled", 1105, 1105)]));
        assert!(!is(&[order("new", "vase", "requested", 5000, 5000)]));
        assert!(!is(&[order("before", "vase", "delivered", 900, 1100)]));
    }

    #[test]
    fn scanning_for_an_unpaid_order_says_so_first() {
        let of = |payment: &str, receipt: Option<&str>| {
            let payment = match payment {
                "" => Value::Null,
                status => json!({"mint":"m","amount":"24","unit":"sat","status":status}),
            };
            let mut view: OrderView = serde_json::from_value(json!({"id":"o","buyer":"b","seller":"s","items":[],
                "createdAt":1,"updatedAt":1,"status":"accepted","fulfillment":"pickup",
                "shipment":{"stops":[{"id":"pickup","label":"Pickup","address":"A","status":"pending"}]},
                "payment":payment,
                "archived":false,"role":"seller","sync":"sent","locationFresh":false,"pickupReceiptRole":receipt}))
            .unwrap();
            view.next_step = next_step(&view.order, "seller", Facts::default(), "Bea");
            unpaid_scan(&view).is_some()
        };
        assert!(of("requested", Some("merchant")));
        assert!(of("", Some("merchant")), "nobody has asked for money yet");
        assert!(!of("received", Some("merchant")));
        assert!(!of("requested", None), "there is nothing to scan");
    }

    #[test]
    fn a_known_price_is_asked_for_with_one_press() {
        let of = |status: &str, sats: Option<u64>| {
            let mut view: OrderView = serde_json::from_value(json!({"id":"o","buyer":"b","seller":"s","items":[],
                "createdAt":1,"updatedAt":1,"shipment":{"stops":[]},"status":status,"fulfillment":"merchant-delivery",
                "archived":false,"role":"seller","sync":"sent","locationFresh":false}))
            .unwrap();
            view.next_step = next_step(&view.order, "seller", Facts::default(), "Bea");
            view.actions = actions(&view, &Facts::default(), false);
            view.ask_sats = sats;
            offer_ask(&mut view);
            let shown = view.actions.into_iter().filter(|a| !a.other);
            shown.map(|a| (a.id, a.primary)).take(2).collect::<Vec<_>>()
        };
        let list = |ids: [(&str, bool); 2]| ids.map(|(id, primary)| (id.to_string(), primary));
        assert_eq!(
            of("requested", Some(9)),
            list([("accept-ask", true), ("accept", false)])
        );
        assert_eq!(
            of("requested", None),
            list([("accept", true), ("cancel", false)])
        );
        assert_eq!(
            of("accepted", Some(9)),
            list([("ask", true), ("request-payment", false)])
        );
        assert_eq!(
            of("accepted", None)[0],
            ("request-payment".to_string(), true)
        );
        // On its way, asking is possible but not the next thing to do.
        assert_ne!(of("in-transit", Some(9))[0].0, "ask");
    }

    #[test]
    fn a_pickup_without_a_place_asks_for_that_first_and_the_price_stays_one_press_away() {
        let mut view: OrderView = serde_json::from_value(json!({"id":"o","buyer":"b","seller":"s","items":[],
            "createdAt":1,"updatedAt":1,"shipment":{"stops":[]},"status":"accepted","fulfillment":"pickup",
            "archived":false,"role":"seller","sync":"sent","locationFresh":false}))
        .unwrap();
        view.next_step = next_step(&view.order, "seller", Facts::default(), "Bea");
        view.actions = actions(&view, &Facts::default(), false);
        view.ask_sats = Some(9);
        offer_ask(&mut view);
        let shown = view.actions.iter().filter(|a| !a.other);
        let shown: Vec<_> = shown.map(|a| (a.id.as_str(), a.primary)).take(3).collect();
        assert_eq!(
            shown,
            [
                ("pickup-address", true),
                ("ask", false),
                ("request-payment", false)
            ]
        );
    }

    #[test]
    fn the_shop_reads_what_the_pickup_code_is_for_also_while_the_step_is_about_money() {
        let of = |merchant: &str, change: Value| {
            let mut full = json!({"id":"o","buyer":"b","seller":"c","items":[],"createdAt":1,"updatedAt":1,
                "shipment":{"stops":[]},"status":"accepted","archived":false,"role":"buyer","sync":"sent",
                "locationFresh":false,"deliveryRequest":{"pickup":{"id":"p","label":"Shop","address":"A","status":"pending"},"destination":{"id":"d","label":"Home","address":"B","status":"pending"},
                "collection":{"merchant":merchant,"reference":"ab12cd34-0056"}}});
            for (name, value) in change.as_object().unwrap() {
                full[name] = value.clone();
            }
            let mut view: OrderView = serde_json::from_value(full).unwrap();
            view.next_step = next_step(&view.order, "buyer", Facts::default(), "Cora");
            view.pickup_code = pickup_code(&view, false, None);
            (view.pickup_code.is_some(), compare_code(&view).is_some())
        };
        let owed = json!({"payment":{"mint":"m","amount":"1","unit":"sat","status":"requested"}});
        assert_eq!(of("b", json!({})), (true, false), "the step says it");
        assert_eq!(of("b", owed.clone()), (true, true));
        assert_eq!(of("m", owed), (false, false), "somebody else's shop");
    }

    #[test]
    fn every_turn_offers_one_clear_action_and_nothing_before_the_money_is_locked() {
        let view = |role: &str, change: Value, facts: &Facts, held: bool| {
            let mut full = json!({"id":"o","buyer":"b","seller":"s","items":[],"createdAt":1,"updatedAt":1,
                "shipment":{"stops":[]},"status":"accepted","fulfillment":"merchant-delivery",
                "archived":false,"role":role,"sync":"sent","locationFresh":false});
            for (name, value) in change.as_object().unwrap() {
                full[name] = value.clone();
            }
            let mut view: OrderView = serde_json::from_value(full).unwrap();
            view.next_step = next_step(&view.order, role, facts.clone(), "Sam");
            let held = held || uncollected(&view.order, view.next_step.as_ref());
            let courier = facts.courier.clone();
            let list = actions(&view, facts, held);
            let now = |primary| {
                list.iter()
                    .filter(|a| !a.other && a.primary == primary)
                    .map(|a| a.id.clone())
                    .collect::<Vec<_>>()
            };
            (
                now(true),
                now(false),
                pickup_code(&view, held, courier.as_ref()),
            )
        };
        let none = Facts::default();
        let paid = |status: &str| json!({"mint":"m","amount":"1","unit":"sat","status":status});
        let of = |role, change| view(role, change, &none, false);
        assert_eq!(of("seller", json!({"status":"requested"})).0, ["accept"]);
        assert_eq!(of("seller", json!({"status":"requested"})).1, ["cancel"]);
        assert!(of("buyer", json!({"status":"requested"})).0.is_empty());
        assert_eq!(of("seller", json!({})).0, ["request-payment"]);
        assert_eq!(of("buyer", json!({"payment":paid("requested")})).0, ["pay"]);
        // A payment that was cut off is finished or brought back, and one on its way is left alone.
        let cut = |unsent, status: &str| {
            let left = json!([{"requestId":"r","orderId":"o","mint":"m","amount":"1"}]);
            let facts = Facts {
                unsent: Some(unsent),
                ..Facts::default()
            };
            let mut change = json!({"status":status,"payment":paid("requested")});
            if unsent == Unsent::Other {
                change["unsent"] = left;
            }
            let (first, rest, _) = view("buyer", change, &facts, false);
            (first, rest.contains(&"bring-back".to_owned()))
        };
        assert_eq!(cut(Unsent::Due, "accepted"), (vec!["pay".into()], false));
        assert_eq!(cut(Unsent::Moving, "accepted"), (vec![], false));
        assert_eq!(cut(Unsent::Other, "accepted"), (vec!["pay".into()], true));
        assert_eq!(
            cut(Unsent::Other, "cancelled"),
            (vec!["bring-back".into()], false)
        );
        let sent = Facts {
            money: Some(Money::Sent),
            ..Facts::default()
        };
        assert_eq!(
            view("seller", json!({"payment":paid("requested")}), &sent, false).0,
            ["collect"]
        );
        let counter = json!({"fulfillment":"pickup","pickup":{"label":"","address":"Shop"},"payment":paid("requested")});
        let hands_over = |facts: &Facts| {
            let (first, rest, _) = view("seller", counter.clone(), facts, false);
            first.iter().chain(&rest).any(|id| id == "finish")
        };
        assert!(hands_over(&none), "paid in cash at the counter");
        assert!(!hands_over(&sent), "the buyer could still take it back");
        // Waiting money is collected, never waved through, and comes before setting off.
        let offered = |role, change, facts: &Facts| {
            let mut full = json!({"id":"o","buyer":"b","seller":"s","items":[],"createdAt":1,"updatedAt":1,
                "shipment":{"stops":[]},"status":"accepted","fulfillment":"merchant-delivery",
                "archived":false,"role":role,"sync":"sent","locationFresh":false});
            for (name, value) in Value::as_object(&change).unwrap() {
                full[name] = value.clone();
            }
            let view: OrderView = serde_json::from_value(full).unwrap();
            actions(&view, facts, false)
        };
        let ids = |role, change, facts: &Facts| {
            offered(role, change, facts)
                .into_iter()
                .map(|a| (a.id, a.primary, a.other))
                .collect::<Vec<_>>()
        };
        let waiting = ids("seller", json!({"payment":paid("requested")}), &sent);
        assert_eq!(waiting.iter().filter(|a| a.1).count(), 1);
        assert!(!waiting.iter().any(|a| a.0 == "confirm-payment"));
        assert!(waiting.contains(&("confirm-collected".into(), false, true)));
        let cash = ids("seller", json!({"payment":paid("requested")}), &none);
        assert!(cash.contains(&("confirm-payment".into(), false, false)));
        let taken = Facts {
            money: Some(Money::Taken),
            ..Facts::default()
        };
        let here = ids("seller", json!({"payment":paid("requested")}), &taken);
        assert!(here.iter().any(|a| a.0 == "confirm-here"));
        assert!(!here.iter().any(|a| a.0 == "confirm-payment"));
        assert!(
            view("buyer", json!({"payment":paid("requested")}), &sent, false)
                .0
                .is_empty()
        );
        // After a courier dropped out the next one is a press away, and so is whoever may have the parcel.
        let gone = Facts {
            stranded: true,
            ..Facts::default()
        };
        let (first, rest, _) = view("seller", json!({"payment":paid("received")}), &gone, false);
        assert_eq!(first, ["book-courier"]);
        assert_eq!(rest, ["message-courier", "send"]);
        let buyer = view("buyer", json!({"payment":paid("received")}), &gone, false);
        assert!(buyer.0.is_empty() && buyer.1.is_empty());
        // Also while somebody complains, and first of all when the sale is over.
        let complaint = Facts {
            trouble: Some(Trouble::Wait),
            ..gone.clone()
        };
        let (.., rest, _) = view("seller", json!({"escrowTradeId":"t"}), &complaint, false);
        assert!(rest.contains(&"message-courier".to_string()));
        let over = Facts {
            left: true,
            ..gone.clone()
        };
        let cancelled = json!({"status":"cancelled"});
        assert_eq!(
            view("seller", cancelled, &over, false).0,
            ["message-courier"]
        );
        // The money went back while the courier drives: they are the first to hear about it.
        let back = |courier| Facts {
            trouble: Some(Trouble::Refunded),
            courier_booked: true,
            courier: Some(courier),
            ..Facts::default()
        };
        let driving = json!({"status":"in-transit","escrowTradeId":"t"});
        let (first, rest, _) = view("seller", driving, &back(OrderStatus::InTransit), false);
        assert_eq!(first, ["message-courier"]);
        assert!(rest.contains(&"message".to_string()));
        let brought = json!({"status":"delivered","escrowTradeId":"t"});
        let (first, ..) = view("seller", brought, &back(OrderStatus::Delivered), false);
        assert_eq!(first, ["message"]);
        // The provider gave the seller the money before anything was handed over: both see how to go on.
        let decided = Facts {
            trouble: Some(Trouble::Decided),
            locked: true,
            released: true,
            ..Facts::default()
        };
        let goes_on = json!({"escrowTradeId":"t","fulfillment":"pickup"});
        assert_eq!(
            view("seller", goes_on.clone(), &decided, false).0[0],
            "pickup-address"
        );
        let (_, rest, _) = view("buyer", goes_on, &decided, false);
        assert!(rest.contains(&"message".to_string()));
        // Nobody sets off before there is a price, unless they agreed on it elsewhere.
        let unpriced = Facts {
            cost: Some(Cost::Open),
            ..Facts::default()
        };
        let job = json!({"deliveryRequest":{"pickup":{"label":"","address":"A"},"destination":{"label":"","address":"B"}},
            "shipment":{"stops":[{"id":"pickup","label":"","status":"pending"},{"id":"destination","label":"","status":"pending"}]}});
        let (first, rest, _) = view("seller", job.clone(), &unpriced, false);
        assert_eq!(first, ["request-payment"]);
        assert_eq!(rest, ["send"]);
        assert_eq!(view("seller", job.clone(), &none, false).0, ["send"]);
        assert_eq!(view("buyer", job, &unpriced, false).1, ["message"]);
        // A sale that was handed over is not over before it is paid, unless it was free.
        let sold = json!({"status":"delivered"});
        let (first, rest, _) = view("seller", sold.clone(), &none, false);
        assert_eq!(
            (first, rest),
            (vec!["request-payment".into()], vec!["already-paid".into()])
        );
        let gift = Facts {
            cost: Some(Cost::Free),
            ..Facts::default()
        };
        let (first, rest, _) = view("seller", sold, &gift, false);
        assert!(first.is_empty() && rest.is_empty());
        // Whoever drove for a customer cancelled: another one is a press away.
        let told = Facts {
            cancelled_by_other: true,
            ..Facts::default()
        };
        let ride = json!({"status":"cancelled","deliveryRequest":
            {"pickup":{"label":"","address":"A"},"destination":{"label":"","address":"B"}}});
        let first = |role, change: &Value| view(role, change.clone(), &told, false).0;
        assert_eq!(first("buyer", &ride), ["find-other"]);
        assert!(first("seller", &ride).is_empty());
        let mut paid_ride = ride.clone();
        paid_ride["payment"] = paid("received");
        let (first_steps, rest, _) = view("buyer", paid_ride.clone(), &told, false);
        assert!(!first_steps.contains(&"find-other".to_string()));
        assert!(rest.contains(&"find-other".to_string()));
        // Whoever cancelled the trip themself hears about the money first, and may book again.
        let (first_steps, rest, _) = view("buyer", ride.clone(), &none, false);
        assert!(first_steps.is_empty() && rest.contains(&"find-other".to_string()));
        let (.., rest, _) = view("buyer", paid_ride.clone(), &none, false);
        assert!(!rest.contains(&"find-other".to_string()));
        // After a good trip people want another one.
        let mut arrived = paid_ride.clone();
        arrived["status"] = json!("delivered");
        let (first_steps, rest, _) = view("buyer", arrived.clone(), &none, false);
        assert!(first_steps.is_empty() && rest.contains(&"book-again".to_string()));
        let (.., rest, _) = view("seller", arrived, &none, false);
        assert!(!rest.contains(&"book-again".to_string()));
        let mut booked = ride;
        booked["sourceOrderId"] = json!("order");
        assert!(first("buyer", &booked).is_empty());
        let ready = of("seller", json!({"payment":paid("received")}));
        assert_eq!(
            (ready.0, ready.1),
            (vec!["send".into()], vec!["book-courier".into()])
        );
        assert_eq!(
            of(
                "seller",
                json!({"fulfillment":"pickup","payment":paid("received")})
            )
            .0,
            ["pickup-address"]
        );
        // A buyer who collects says so once, and can finish the order themselves after that.
        let counter = json!({"fulfillment":"pickup","pickupReceiptRole":"collector","payment":paid("received")});
        let mut told = counter.clone();
        told["pickupReceipt"] = json!({"state":"claimed","collectedAt":5});
        let named = |list: Vec<(String, bool, bool)>| {
            list.into_iter()
                .map(|a| a.0)
                .filter(|id| id == "collected" || id == "finish")
                .collect::<Vec<_>>()
        };
        assert_eq!(named(ids("buyer", counter, &none)), ["collected"]);
        // The seller confirms next. Only when that never comes does the buyer finish it, further down the page.
        assert!(ids("buyer", told.clone(), &none).contains(&("finish".into(), false, true)));
        told["pickupReceiptRole"] = json!("merchant");
        let handed = Facts {
            acknowledged: true,
            ..Facts::default()
        };
        let counter = ids("seller", told, &handed);
        assert!(counter.contains(&("confirm-handover".into(), true, false)));
        assert!(!counter.iter().any(|a| a.0 == "finish"));
        assert_eq!(of("buyer", json!({"status":"in-transit"})).0, ["finish"]);
        assert_eq!(
            of(
                "seller",
                json!({"status":"in-transit","payment":paid("received")})
            )
            .0,
            Vec::<String>::new()
        );
        // Protected: nothing is handed over before the money is locked, and only the seller marks it sent.
        let escrow = json!({"escrowTradeId":"t","escrowProvider":"p"});
        let waiting = view("seller", escrow.clone(), &none, true);
        assert!(waiting.0.is_empty() && waiting.1.is_empty());
        let locked = Facts {
            locked: true,
            ..Facts::default()
        };
        assert_eq!(view("seller", escrow.clone(), &locked, false).0, ["send"]);
        let buyer = view("buyer", escrow, &locked, false);
        assert!(buyer.0.is_empty() && buyer.1.is_empty());
        // A courier's own job: collect, then finish, with the code both people compare.
        let stop = |id: &str| json!({"id":id,"label":"","address":"A","status":"pending"});
        let job = json!({"fulfillment":null,"shipment":{"stops":[stop("pickup"),stop("destination")]},"payment":paid("received"),
            "deliveryRequest":{"pickup":{"label":"","address":"A"},"destination":{"label":"","address":"B"},
                "collection":{"merchant":"m","reference":"ab-12cd34ef"}}});
        let mut collecting = job.clone();
        collecting["pickupReceiptRole"] = json!("collector");
        assert_eq!(of("seller", collecting.clone()).0, ["collected"]);
        assert_eq!(of("seller", collecting).2.as_deref(), Some("AB12CD34"));
        let mut ride = job.clone();
        ride["deliveryRequest"]
            .as_object_mut()
            .unwrap()
            .remove("collection");
        assert_eq!(of("seller", ride).0, ["send"]);
        let mut trip = job;
        trip["status"] = json!("in-transit");
        // Whoever carries it can give up, and whoever booked them can look for somebody else.
        let cancel = |role: &'static str| {
            let all = offered(role, trip.clone(), &none);
            all.into_iter().find(|a| a.id == "cancel").unwrap().label
        };
        assert_eq!(cancel("seller"), "I can’t deliver this");
        assert_eq!(cancel("buyer"), "Cancel order");
        // One wrong press by whoever booked them would end it for everyone, so it is asked about and never comes first.
        let finish = |mut value: Value, status: &str, merchant: Option<&str>| {
            value["status"] = json!(status);
            match merchant {
                Some(id) => value["deliveryRequest"]["collection"]["merchant"] = json!(id),
                None => {
                    value["deliveryRequest"]
                        .as_object_mut()
                        .unwrap()
                        .remove("collection");
                }
            }
            let all = offered("buyer", value, &none).into_iter();
            all.filter(|a| a.id == "finish")
                .map(|a| (a.label, a.primary, a.other))
                .collect::<Vec<_>>()
        };
        let last = vec![("Mark delivered".to_string(), false, true)];
        for shop in [Some("b"), Some("m"), None] {
            assert_eq!(finish(trip.clone(), "accepted", shop), last, "{shop:?}");
        }
        assert_eq!(finish(trip.clone(), "in-transit", Some("b")), last);
        let first = vec![("Mark delivered".to_string(), true, false)];
        assert_eq!(finish(trip.clone(), "in-transit", Some("m")), first);
        assert_eq!(finish(trip.clone(), "in-transit", None), last);
        // The shop's scan of the courier's code says that they have it.
        let mut scanned = trip.clone();
        scanned["pickupReceiptRole"] = json!("collector");
        assert_eq!(of("seller", scanned).0, ["finish"]);
        assert_eq!(of("seller", trip).0, ["finish"]);
        // The merchant confirms a fresh acknowledgment.
        let handed = Facts {
            acknowledged: true,
            courier_booked: true,
            ..Facts::default()
        };
        let counter = json!({"payment":paid("received"),"pickupReceiptRole":"merchant","deliveryOrderId":"d",
            "pickupAuthorization":{"courierPubkey":"c","reference":"ab12cd34"},
            "pickupReceipt":{"state":"awaiting-confirmation","collectedAt":1}});
        let counter = view("seller", counter, &handed, false);
        assert_eq!(counter.0, ["confirm-handover"]);
        assert_eq!(counter.2.as_deref(), Some("AB12CD34"));
    }
}

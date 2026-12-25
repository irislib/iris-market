//! What happens next in an order, for one person in it. The web app uses the
//! same texts and test cases from `shared/order-next-step`.
use crate::orders::{Fulfillment, Order, OrderStatus, OrderView, PaymentStatus, PickupReceiptRole};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::LazyLock};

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
    /// The money went back to the buyer.
    Refunded,
}

/// What the order itself does not say, known only on this device.
#[derive(Clone, Debug, Default)]
pub struct Facts {
    pub trouble: Option<Trouble>,
    /// The buyer's money for a protected order is locked.
    pub locked: bool,
    /// Paying and releasing happen on another of this person's devices.
    pub elsewhere: bool,
    /// The buyer says it is locked, but this seller's device has not checked it yet.
    pub checking: bool,
    /// The buyer has released the protected money.
    pub released: bool,
    /// The buyer's payment is in the messages and the seller has not confirmed it yet.
    pub payment_sent: bool,
    pub courier_booked: bool,
    /// Status of the courier's own job, known only to the person who booked them.
    pub courier: Option<OrderStatus>,
    /// The last courier asked could not take it, and nobody else has been asked since.
    pub courier_declined: bool,
    /// Somebody else in the order cancelled it or turned it down.
    pub cancelled_by_other: bool,
    /// The collector says they have the order. An expired acknowledgment does not count.
    pub acknowledged: bool,
    pub confirmed: bool,
}

static STEPS: LazyLock<BTreeMap<String, NextStep>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../data/order-next-step.json")).expect("shared order steps")
});

pub fn key(order: &Order, role: &str, facts: Facts) -> Option<&'static str> {
    use OrderStatus::{Accepted, Cancelled, Delivered, InTransit, Requested};
    let buyer = role == "buyer";
    let pick = |own: &'static str, other: &'static str| if buyer { own } else { other };
    let escrow = order.escrow.escrow_trade_id.is_some();
    let stops = !order.shipment.stops.is_empty();
    let courier = facts.courier_booked || order.pickup_authorization.is_some();
    // Money is locked only after the seller accepted, even when that news has not reached this device.
    let status = if order.status == Requested && escrow && facts.locked {
        &Accepted
    } else {
        &order.status
    };
    if *status == Cancelled {
        // Money that goes back closes a protected order too, and nobody cancelled that.
        return Some(if facts.cancelled_by_other && !(escrow && facts.locked) {
            "cancelled-other"
        } else {
            "cancelled"
        });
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
            Trouble::Refunded => pick("refunded-buyer", "refunded-seller"),
        });
    }
    // Whether it was paid is only known where it was ordered, so never say that no money has moved.
    if escrow && buyer && facts.elsewhere && !facts.locked {
        return Some("other-device");
    }
    let job = order.delivery_request.is_some();
    let payment = order.payment.as_ref().map(|p| &p.status);
    let requested = payment == Some(&PaymentStatus::Requested);
    let sent = requested && facts.payment_sent;
    let collect = pick("wait-collect", "collect-payment");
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
        // Finished is not the same as paid: a courier is often paid at the end.
        return Some(if !escrow && requested {
            if sent {
                collect
            } else {
                pick("pay", "wait-late-payment")
            }
        } else if job && !escrow && payment.is_none() {
            pick("wait-late-request", "ask-late-payment")
        } else if job && !buyer && (!escrow || facts.released) {
            "job-paid"
        } else {
            pick("done-buyer", "done-seller")
        });
    }
    if let Some(request) = &order.delivery_request {
        return Some(if *status == Requested {
            pick(
                "job-wait-accept",
                if escrow {
                    "job-decide-protected"
                } else {
                    "job-decide"
                },
            )
        } else if escrow && !facts.locked {
            // Nobody sets off before the money is locked.
            pick("job-lock", "job-check-lock")
        } else if escrow && facts.checking && !buyer {
            "job-verify"
        } else if sent {
            collect
        } else if buyer {
            match (requested, status) {
                (true, _) => "pay",
                (_, Accepted) if request.collection.is_some() => "job-wait-collect",
                (_, Accepted) => "job-wait-pickup",
                _ => "job-moving",
            }
        } else if *status == InTransit {
            "job-deliver"
        } else if !stops {
            "job-route"
        } else if request.collection.is_some() {
            "job-collect"
        } else {
            "job-pickup"
        });
    }
    let how = order.fulfillment;
    let pickup = how == Some(Fulfillment::Pickup);
    let own_courier = how == Some(Fulfillment::BuyerCourier);
    Some(if *status == Requested {
        pick("wait-accept", "decide")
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
        if buyer {
            "receive"
        } else if courier || own_courier {
            "wait-delivery"
        } else {
            "deliver"
        }
    } else if escrow && !facts.locked {
        pick("protected-pay", "protected-check")
    } else if escrow && facts.checking && !buyer {
        "protected-verify"
    } else if sent {
        collect
    } else if requested {
        pick("pay", "wait-payment")
    } else if courier && facts.courier == Some(Requested) {
        "wait-courier-accept"
    } else if courier {
        // Only the person who booked the courier hears whether they accepted.
        if !buyer {
            "hand-to-courier"
        } else if facts.courier_booked || facts.courier.is_some() {
            "wait-courier"
        } else {
            "wait-courier-asked"
        }
    } else if own_courier && !stops {
        pick("wait-pickup-address", "add-pickup-address")
    } else if payment.is_none() && !facts.locked {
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
    } else if !buyer && facts.courier_declined {
        "rebook-courier"
    } else {
        pick("wait-send", "send")
    })
}

pub fn next_step(order: &Order, role: &str, facts: Facts, other: &str) -> Option<NextStep> {
    let key = key(order, role, facts)?;
    let step = STEPS.get(key)?;
    Some(NextStep {
        key: key.into(),
        yours: step.yours,
        title: step.title.replace("{other}", other),
        detail: step.detail.replace("{other}", other),
        protected: step.protected,
    })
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
            // Releasing protected money already says the buyer has the order.
            Some(PickupReceiptRole::Collector) if view.pickup_receipt.is_none() && !escrow => {
                add("collected", "I’ve collected it", true, false);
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
        add("book-courier", "Book a courier", own_courier, false);
    }
    if view.delivery_order_id.is_some() {
        add("open-delivery", "View delivery", false, true);
    }
    if view.source_order_id.is_some() {
        add("open-source", "View product order", false, true);
    }
    if !escrow && seller && !matches!(order.status, Requested | OrderStatus::Cancelled) {
        if payment.is_none() {
            let now = matches!(step, "ask-payment" | "ask-late-payment");
            add("request-payment", "Request payment", now, false);
            // Paid in cash or elsewhere: puts the finished job away.
            if step == "ask-late-payment" {
                add("already-paid", "Already paid", false, false);
            }
        } else if payment == Some(&PaymentStatus::Requested) {
            if facts.payment_sent {
                add("collect", "Collect payment", true, false);
                // Only for money that reached another wallet: apps offer it once collecting has failed.
                add(
                    "confirm-collected",
                    "I already have this money",
                    false,
                    true,
                );
            } else {
                add("confirm-payment", "Confirm payment received", false, false);
            }
        }
    }
    if !escrow
        && buyer
        && payment == Some(&PaymentStatus::Requested)
        && !facts.payment_sent
        && order.status != OrderStatus::Cancelled
    {
        add("pay", "Pay", true, false);
    }
    if !escrow && seller && order.status == Requested {
        add("accept", "Accept order", true, false);
    }
    if seller && moving && stops.is_empty() && (pickup || own_courier) {
        // Asked for once it is the next thing to do; until then it is only possible.
        let now = matches!(step, "pickup-ready" | "add-pickup-address");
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
            );
            add(
                "send",
                "Mark on the way",
                !later && matches!(step, "" | "send"),
                later,
            );
        } else if view.pickup_receipt_role != Some(PickupReceiptRole::Collector) {
            add("send", "Start the trip", true, false);
        }
    }
    if !held && moving && !(escrow && buyer) && !(driving && accepted) {
        // A driver finishes a trip; only a parcel is delivered.
        let job = order.delivery_request.as_ref();
        let label = match (pickup, buyer, job.map(|job| job.collection.is_some())) {
            (true, ..) => "Mark collected",
            (_, true, Some(_)) => "Confirm arrival",
            (_, true, None) => "Mark received",
            (_, _, Some(false)) => "Finish the trip",
            _ => "Mark delivered",
        };
        // Before anything has moved this is only a way out, such as when the other person never updates the order.
        let shown = order.status == InTransit || pickup;
        add(
            "finish",
            label,
            shown && !pickup && (buyer || driving) && step != "pay",
            !shown,
        );
    }
    if !done
        && !facts.locked
        && !facts.elsewhere
        && !(order.delivery_request.is_some() && order.status == InTransit)
    {
        let decline = order.status == Requested && seller;
        add(
            "cancel",
            if decline {
                "Decline request"
            } else {
                "Cancel order"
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

/// What both people at the counter read aloud when a courier collects.
pub fn pickup_code(view: &OrderView, held: bool) -> Option<String> {
    let order = &view.order;
    if held || order.status != OrderStatus::Accepted || view.role.as_deref() != Some("seller") {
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
                trouble: serde_json::from_value(given["trouble"].clone()).unwrap(),
                locked: given["locked"] == true,
                elsewhere: given["elsewhere"] == true,
                courier_declined: given["courierDeclined"] == true,
                cancelled_by_other: given["cancelledByOther"] == true,
                checking: given["checking"] == true,
                released: given["released"] == true,
                payment_sent: given["paymentSent"] == true,
                courier_booked: given.get("deliveryOrderId").is_some(),
                courier: given
                    .get("courierStatus")
                    .map(|status| serde_json::from_value(status.clone()).unwrap()),
                acknowledged: given.get("pickupReceipt").is_some(),
                confirmed: given["pickupReceipt"]["state"] == "confirmed",
            };
            let found = key(&order, case["role"].as_str().unwrap(), facts);
            assert_eq!(found, case["key"].as_str(), "{}", case["name"]);
            seen.extend(found);
        }
        assert_eq!(STEPS.len(), seen.len(), "every text is reachable");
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
            let list = actions(&view, facts, held);
            let now = |primary| {
                list.iter()
                    .filter(|a| !a.other && a.primary == primary)
                    .map(|a| a.id.clone())
                    .collect::<Vec<_>>()
            };
            (now(true), now(false), pickup_code(&view, held))
        };
        let none = Facts::default();
        let paid = |status: &str| json!({"mint":"m","amount":"1","unit":"sat","status":status});
        let of = |role, change| view(role, change, &none, false);
        assert_eq!(of("seller", json!({"status":"requested"})).0, ["accept"]);
        assert_eq!(of("seller", json!({"status":"requested"})).1, ["cancel"]);
        assert!(of("buyer", json!({"status":"requested"})).0.is_empty());
        assert_eq!(of("seller", json!({})).0, ["request-payment"]);
        assert_eq!(of("buyer", json!({"payment":paid("requested")})).0, ["pay"]);
        let sent = Facts {
            payment_sent: true,
            ..Facts::default()
        };
        assert_eq!(
            view("seller", json!({"payment":paid("requested")}), &sent, false).0,
            ["collect"]
        );
        // Waiting money is collected, never waved through, and comes before setting off.
        let ids = |role, change, facts: &Facts| {
            let mut full = json!({"id":"o","buyer":"b","seller":"s","items":[],"createdAt":1,"updatedAt":1,
                "shipment":{"stops":[]},"status":"accepted","fulfillment":"merchant-delivery",
                "archived":false,"role":role,"sync":"sent","locationFresh":false});
            for (name, value) in Value::as_object(&change).unwrap() {
                full[name] = value.clone();
            }
            let view: OrderView = serde_json::from_value(full).unwrap();
            actions(&view, facts, false)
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
        assert!(
            view("buyer", json!({"payment":paid("requested")}), &sent, false)
                .0
                .is_empty()
        );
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

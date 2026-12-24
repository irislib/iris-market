//! What happens next in an order, for one person in it. The web app uses the
//! same texts and test cases from `shared/order-next-step`.
use crate::orders::{Fulfillment, Order, OrderStatus, PaymentStatus};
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
}

/// What the order itself does not say, known only on this device.
#[derive(Clone, Debug, Default)]
pub struct Facts {
    /// The buyer's money for a protected order is locked.
    pub locked: bool,
    /// The buyer's payment is in the messages and the seller has not confirmed it yet.
    pub payment_sent: bool,
    pub courier_booked: bool,
    /// Status of the courier's own job, known only to the person who booked them.
    pub courier: Option<OrderStatus>,
    /// The collector says they have the order. An expired acknowledgment does not count.
    pub acknowledged: bool,
    pub confirmed: bool,
}

static STEPS: LazyLock<BTreeMap<String, NextStep>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../shared/order-next-step/steps.json"))
        .expect("shared order steps")
});

pub fn key(order: &Order, role: &str, facts: Facts) -> Option<&'static str> {
    use OrderStatus::{Accepted, Cancelled, Delivered, InTransit, Requested};
    let buyer = role == "buyer";
    let pick = |own: &'static str, other: &'static str| if buyer { own } else { other };
    let escrow = order.escrow.escrow_trade_id.is_some();
    let stops = !order.shipment.stops.is_empty();
    let courier = facts.courier_booked || order.pickup_authorization.is_some();
    let status = &order.status;
    if *status == Cancelled {
        return Some("cancelled");
    }
    if !buyer && role != "seller" {
        return match status {
            Accepted => Some("job-pickup"),
            InTransit => Some("job-deliver"),
            _ => None,
        };
    }
    let payment = order.payment.as_ref().map(|p| &p.status);
    let requested = payment == Some(&PaymentStatus::Requested);
    let sent = requested && facts.payment_sent;
    let collect = pick("wait-collect", "collect-payment");
    if *status == Delivered {
        // Finished is not the same as paid: a courier is often paid at the end.
        return Some(if !escrow && requested {
            if sent {
                collect
            } else {
                pick("pay", "wait-late-payment")
            }
        } else if order.delivery_request.is_some() && payment.is_none() && !buyer {
            "ask-late-payment"
        } else {
            pick("done-buyer", "done-seller")
        });
    }
    if let Some(request) = &order.delivery_request {
        return Some(if *status == Requested {
            pick("job-wait-accept", "job-decide")
        } else if sent {
            collect
        } else if buyer {
            match (requested, status) {
                (true, _) => "pay",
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
    } else if buyer && own_courier && facts.courier == Some(Delivered) && !escrow {
        "confirm-arrival"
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
    } else if sent {
        collect
    } else if requested {
        pick("pay", "wait-payment")
    } else if courier && facts.courier == Some(Requested) {
        "wait-courier-accept"
    } else if courier {
        pick("wait-courier", "hand-to-courier")
    } else if own_courier && !stops {
        pick("wait-pickup-address", "add-pickup-address")
    } else if payment.is_none() && !facts.locked {
        pick("wait-payment-request", "ask-payment")
    } else if own_courier {
        pick("book-courier", "wait-courier-booking")
    } else if pickup {
        match (buyer, stops) {
            (true, _) => "pickup-go",
            (_, true) => "wait-pickup",
            _ => "pickup-ready",
        }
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
    })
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
                locked: given["locked"] == true,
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
}

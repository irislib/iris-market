//! What everyone in an order sees while its delivery is under way: the stops, the
//! courier who shares their location, and roughly how long is left. Before that,
//! the trip a courier or driver is asked to take. The web app
//! follows the same rules, see `shared/live-delivery/vectors.json`.
use crate::orders::{
    DELIVER_TO, DeliveryRequest, Fulfillment, LOCATION_TTL, Order, OrderStatus, Shipment,
    StopStatus,
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Live {
    /// Everything the delivery map may know: no address, person or order.
    pub map: LiveMap,
    /// “About 6 min away”. A guess from the distance, so only while there is a location.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct LiveMap {
    /// People go, not a parcel.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ride: bool,
    pub stops: Vec<LiveStop>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<LiveLocation>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct LiveStop {
    pub id: String,
    pub label: String,
    pub status: StopStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordinates: Option<[f64; 2]>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct LiveLocation {
    pub coordinates: [f64; 2],
    pub at: u64,
}

/// Two phones rarely agree on the second, so a position may seem to come from a little ahead.
const CLOCK_DIFFERENCE: u64 = 120;
/// Whether a position sent at `at` is recent enough to show.
pub(crate) fn current(at: u64, now: u64) -> bool {
    at <= now.saturating_add(CLOCK_DIFFERENCE) && now.saturating_sub(at) < LOCATION_TTL
}
fn under_way(order: &Order) -> bool {
    matches!(order.status, OrderStatus::Accepted | OrderStatus::InTransit)
}
fn shared(shipment: &Shipment, now: u64) -> Option<LiveLocation> {
    shipment
        .location
        .as_ref()
        .filter(|p| current(p.at, now))
        .map(|p| LiveLocation {
            coordinates: p.coordinates,
            at: p.at,
        })
}

/// `job` is the courier's own order when the viewer booked one for these goods.
pub fn live(order: &Order, job: Option<&Order>, viewer: &str, now: u64) -> Option<Live> {
    if order.status == OrderStatus::Requested {
        return order.delivery_request.as_ref().and_then(asked);
    }
    if !under_way(order) {
        return None;
    }
    let route = job.filter(|job| under_way(job)).unwrap_or(order);
    let location = shared(&route.shipment, now).or_else(|| shared(&order.shipment, now));
    let mut stops: Vec<_> = route
        .shipment
        .stops
        .iter()
        .map(|stop| LiveStop {
            id: stop.id.clone(),
            label: stop.label.clone(),
            status: stop.status.clone(),
            coordinates: stop.coordinates,
        })
        .collect();
    if stops.is_empty() {
        // The buyer's address is a stop only once someone is on the way to it.
        location.as_ref()?;
        let found = order.shipment.location.as_ref().and_then(|p| p.destination);
        stops.extend(order.deliver_to.iter().map(|place| LiveStop {
            id: DELIVER_TO.into(),
            label: "Delivery".into(),
            status: StopStatus::Pending,
            coordinates: place.coordinates.or(found),
        }));
    }
    if location.is_none() && stops.iter().all(|stop| stop.coordinates.is_none()) {
        return None;
    }
    let driving = route.delivery_request.is_some() && route.seller == viewer
        || route
            .shipment
            .location
            .as_ref()
            .is_some_and(|p| p.courier_pubkey == viewer);
    let (title, detail) = location
        .as_ref()
        .and_then(|here| remaining(&stops, here.coordinates, driving))
        .unzip();
    Some(Live {
        map: LiveMap {
            ride: route.delivery_request.as_ref().is_some_and(ride),
            stops,
            location,
        },
        title,
        detail: detail.flatten(),
    })
}

fn ride(job: &DeliveryRequest) -> bool {
    job.passengers.is_some()
}
/// The trip a courier or driver is asked to take, so they can judge it before accepting.
fn asked(request: &DeliveryRequest) -> Option<Live> {
    let ends = [
        ("pickup", "Pickup", request.pickup.coordinates?),
        (
            "destination",
            "Destination",
            request.destination.coordinates?,
        ),
    ];
    let meters = meters(ends[0].2, ends[1].2);
    Some(Live {
        title: Some(format!("{} trip", distance(meters))),
        detail: Some(about(minutes(meters))),
        map: LiveMap {
            ride: ride(request),
            location: None,
            stops: ends
                .map(|(id, label, at)| LiveStop {
                    id: id.into(),
                    label: label.into(),
                    status: StopStatus::Pending,
                    coordinates: Some(at),
                })
                .into(),
        },
    })
}

/// The stop this person's own live location leads to, when sharing it helps someone.
pub fn share_to(order: &Order, owner: &str, booked: bool) -> Option<String> {
    let (stops, mine) = (&order.shipment.stops, order.seller == owner);
    // An address where the goods are fetched is not a stop on anyone's route.
    let counter = matches!(
        order.fulfillment,
        Some(Fulfillment::Pickup | Fulfillment::BuyerCourier)
    ) && matches!(&stops[..], [stop] if stop.courier_pubkey.is_none());
    if !under_way(order) || counter {
        return None;
    }
    if stops.is_empty() {
        let carrying = order.status == OrderStatus::InTransit && order.deliver_to.is_some();
        return (mine && !booked && carrying).then(|| DELIVER_TO.into());
    }
    stops
        .iter()
        .find(|stop| {
            stop.status != StopStatus::Completed
                && (mine || stop.courier_pubkey.as_deref() == Some(owner))
        })
        .map(|stop| stop.id.clone())
}

fn remaining(
    stops: &[LiveStop],
    here: [f64; 2],
    driving: bool,
) -> Option<(String, Option<String>)> {
    let next = stops
        .iter()
        .position(|stop| stop.status == StopStatus::Arrived)
        .or_else(|| {
            stops
                .iter()
                .position(|stop| stop.status != StopStatus::Completed)
        })?;
    let (stop, last) = (&stops[next], next + 1 == stops.len());
    let meters = meters(here, stop.coordinates?);
    let name = match stop.label.trim() {
        "" => "the next stop".to_string(),
        label if label.eq_ignore_ascii_case("pickup") => "pickup".into(),
        label => label.into(),
    };
    if last && meters < 150.0 {
        return Some(("Arriving now".into(), None));
    }
    let title = if !last && stop.status == StopStatus::Arrived {
        format!("At {name}")
    } else {
        let time = about(minutes(meters));
        if !last {
            format!("{time} to {name}")
        } else if driving {
            format!("{time} to go")
        } else {
            format!("{time} away")
        }
    };
    Some((title, Some(distance(meters))))
}

fn meters(from: [f64; 2], to: [f64; 2]) -> f64 {
    let (a, b) = (from[1].to_radians(), to[1].to_radians());
    let (dy, dx) = (b - a, (to[0] - from[0]).to_radians());
    let h = (dy / 2.0).sin().powi(2) + a.cos() * b.cos() * (dx / 2.0).sin().powi(2);
    2.0 * 6_371_000.0 * h.sqrt().min(1.0).asin()
}
/// Streets are longer than the straight line, and long trips use faster roads.
fn minutes(meters: f64) -> u64 {
    let km = meters / 1000.0 * 1.35;
    let speed = (18.0 + km).min(70.0);
    ((km / speed * 60.0).ceil() as u64).max(1)
}
fn about(minutes: u64) -> String {
    match minutes {
        0..=10 => format!("About {minutes} min"),
        11..=60 => format!("About {} min", minutes.div_ceil(5) * 5),
        _ => format!("About {} h", minutes.div_ceil(60)),
    }
}
fn distance(meters: f64) -> String {
    if meters < 975.0 {
        format!("{} m", ((meters / 50.0).round() as u64 * 50).max(50))
    } else if meters < 9950.0 {
        format!("{:.1} km", (meters / 100.0).round() / 10.0)
    } else {
        format!("{} km", (meters / 1000.0).round() as u64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn order(value: &Value, buyer: &str, seller: &str, job: bool) -> Order {
        let place = |at: &Value| json!({"label":"","address":"Home street 1","coordinates":at});
        let stops = value["stops"].as_array().cloned().unwrap_or_default();
        let mut order = json!({
            "id":"a".repeat(64),"buyer":buyer,"seller":seller,"items":[],"currency":"EUR",
            "createdAt":900,"updatedAt":900,"note":"","status":value["status"],
            "routeId":"","shipment":{"stops":stops.iter().map(|s| {
                let mut stop = json!({"id":s[0],"label":s[1],"address":"","status":s[2]});
                if !s[3].is_null() { stop["coordinates"] = s[3].clone(); }
                stop
            }).collect::<Vec<_>>()},
        });
        if let Some(at) = value.get("deliverTo") {
            let mut to = place(at);
            if at.is_null() {
                to.as_object_mut().unwrap().remove("coordinates");
            }
            order["deliverTo"] = to;
        }
        if let Some(at) = value["location"].as_array() {
            order["shipment"]["location"] = json!({"coordinates":[at[0],at[1]],"at":at[2],"courierPubkey":seller,"stopId":"x","destination":value["destination"]});
        }
        if let Some([from, to]) = value["request"].as_array().map(Vec::as_slice) {
            order["deliveryRequest"] = json!({"pickup":place(from),"destination":place(to)});
            if !value["passengers"].is_null() {
                order["deliveryRequest"]["passengers"] = value["passengers"].clone();
            }
        } else if job {
            order["deliveryRequest"] =
                json!({"pickup":place(&json!([1,1])),"destination":place(&json!([1,1]))});
        }
        serde_json::from_value(order).unwrap()
    }

    #[test]
    fn only_someone_on_the_way_is_asked_to_share_their_location() {
        let [buyer, seller, courier] = ["1", "2", "3"].map(|n| n.repeat(64));
        let mut own = order(
            &json!({"status":"in-transit","deliverTo":[24.95, 60.18]}),
            &buyer,
            &seller,
            false,
        );
        assert_eq!(share_to(&own, &seller, false).as_deref(), Some(DELIVER_TO));
        assert_eq!(share_to(&own, &seller, true), None, "a courier brings it");
        assert_eq!(share_to(&own, &buyer, false), None);
        own.status = OrderStatus::Accepted;
        assert_eq!(share_to(&own, &seller, false), None);
        let mut route = order(
            &json!({"status":"in-transit","stops":[["a","A","completed",null],["b","B","arrived",null],["c","C","pending",null]]}),
            &buyer,
            &seller,
            false,
        );
        assert_eq!(share_to(&route, &seller, false).as_deref(), Some("b"));
        assert_eq!(share_to(&route, &courier, false), None);
        route.shipment.stops[2].courier_pubkey = Some(courier.clone());
        assert_eq!(share_to(&route, &courier, false).as_deref(), Some("c"));
        route.shipment.stops.truncate(1);
        route.shipment.stops[0].status = StopStatus::Pending;
        route.fulfillment = Some(Fulfillment::BuyerCourier);
        assert_eq!(share_to(&route, &seller, false), None, "the shop counter");
    }

    /// The map page refuses a field it doesn't know, and then shows no map at all.
    #[test]
    fn the_map_page_knows_everything_it_is_sent() {
        let vectors: Value =
            serde_json::from_str(include_str!("../../../shared/live-delivery/vectors.json"))
                .unwrap();
        let mut known = vectors["map"].clone();
        known.as_object_mut().unwrap().remove("about");
        let map = LiveMap {
            ride: true,
            stops: vec![LiveStop {
                id: "pickup".into(),
                label: "Pickup".into(),
                status: StopStatus::Completed,
                coordinates: Some([24.93, 60.16]),
            }],
            location: Some(LiveLocation {
                coordinates: [24.94, 60.17],
                at: 1000,
            }),
        };
        assert_eq!(json!(map), known);
    }

    #[test]
    fn everyone_sees_the_same_estimate_as_on_the_web() {
        let vectors: Value =
            serde_json::from_str(include_str!("../../../shared/live-delivery/vectors.json"))
                .unwrap();
        let [buyer, seller, courier] = ["1", "2", "3"].map(|n| n.repeat(64));
        for case in vectors["cases"].as_array().unwrap() {
            let driver = case["viewer"] == "driver";
            let goods = order(&case["order"], &buyer, &seller, driver);
            let owner = if case["viewer"] == "buyer" {
                &buyer
            } else {
                &seller
            };
            let job = case.get("job").map(|job| order(job, owner, &courier, true));
            let found = live(&goods, job.as_ref(), owner, 1000).map(|live| {
                let mut value = json!({"located":live.map.location.is_some(),"stops":live.map.stops.iter().map(|s| {
                    format!("{}:{}", s.id, json!(s.status).as_str().unwrap())
                }).collect::<Vec<_>>()});
                if live.map.ride { value["ride"] = true.into(); }
                if let Some(title) = live.title { value["title"] = title.into(); }
                if let Some(detail) = live.detail { value["detail"] = detail.into(); }
                value
            });
            assert_eq!(json!(found), case["live"], "{}", case["name"]);
        }
    }
}

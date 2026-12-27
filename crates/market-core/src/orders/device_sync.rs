//! One order as a person's devices hand it to each other. The web app writes the same
//! record, see `web/src/messaging/device-sync.ts`.
use super::*;

const MAX_CLOCKS: usize = 64;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Shared {
    order: Order,
    /// How far each device of each person has come in this order.
    clocks: BTreeMap<String, u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cancelled_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    closed_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_order_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    delivery_order_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    archived: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    declined: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    left: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    stranded: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    reported: bool,
}

/// Every step gives an order a new identity, so two devices see which orders differ.
fn identity(id: &str, clocks: &BTreeMap<String, u64>) -> String {
    let clocks: Vec<_> = clocks.iter().map(|(k, v)| format!("{k}={v}")).collect();
    format!("order\n{id}\n{}", clocks.join(","))
}
fn behind(a: &BTreeMap<String, u64>, b: &BTreeMap<String, u64>) -> bool {
    b.iter().any(|(k, v)| v > a.get(k).unwrap_or(&0))
}
fn received(order: &Order) -> bool {
    order
        .payment
        .as_ref()
        .is_some_and(|payment| payment.status == PaymentStatus::Received)
}

/// An order, how far everybody has come in it, and whether its courier dropped out on the way.
type Copy<'a> = (&'a Order, &'a BTreeMap<String, u64>, bool);

/// Both devices took steps the other has not seen. They must agree afterwards, a phone and a
/// browser too, so nothing here may depend on which of the two is asking.
fn join(a: Copy<'_>, b: Copy<'_>) -> (Order, bool) {
    let age = |copy: Copy<'_>| (copy.0.updated_at, identity(&copy.0.id, copy.1));
    let ((newer, _, stranded), (older, ..)) = if age(a) >= age(b) { (a, b) } else { (b, a) };
    let mut order = newer.clone();
    // A parcel whose courier dropped out since is not on its way any more.
    if older.status.rank() > order.status.rank()
        && !(stranded && older.status == OrderStatus::InTransit)
    {
        order.status = older.status.clone();
    }
    if order.payment.is_none() || received(older) && !received(newer) {
        order.payment = older.payment.clone();
    }
    if order.route_id.is_empty() {
        order.route_id = older.route_id.clone();
        order.shipment = older.shipment.clone();
    }
    (order, stranded)
}

impl OrderBook {
    /// Identity, time and id of every order. The time is when it was placed: an order from
    /// before a device joined is earlier history, however recent its last step.
    pub(crate) fn shared_entries(&self) -> impl Iterator<Item = (String, u64, &str)> {
        self.records
            .iter()
            .map(|(id, r)| (identity(id, &r.clocks), r.order.created_at, id.as_str()))
    }
    pub(crate) fn shared_order(&self, id: &str) -> Option<Value> {
        let record = self.records.get(id)?;
        let mut order = record.order.clone();
        // Where somebody is right now goes out live or not at all.
        order.shipment.location = None;
        serde_json::to_value(Shared {
            order,
            clocks: record.clocks.clone(),
            cancelled_by: record.cancelled_by.clone(),
            closed_at: record.closed_at,
            source_order_id: record.source_order_id.clone(),
            delivery_order_id: record.delivery_order_id.clone(),
            archived: record.archived,
            declined: record.declined,
            left: record.left,
            stranded: record.stranded,
            reported: record.reported,
        })
        .ok()
    }
    pub(crate) fn shared_identity(value: &Value) -> Option<(String, u64)> {
        let shared: Shared = parse(value.clone()).ok()?;
        Some((
            identity(&shared.order.id, &shared.clocks),
            shared.order.created_at,
        ))
    }
    /// Takes an order over from another device of the same person. Says whether it was news.
    pub(crate) fn import(&mut self, value: &Value, owner: &str, now: u64) -> bool {
        let Ok(mut shared) = parse::<Shared>(value.clone()) else {
            return false;
        };
        let Ok(mut order) = snapshot_with_mint(shared.order, self.developer_mint.as_deref()) else {
            return false;
        };
        order.shipment.location = None;
        let clock = |(key, seq): (&String, &u64)| {
            (1..=1_000_000_000).contains(seq)
                && key
                    .split_once(':')
                    .is_some_and(|(person, device)| hex(person) && hex(device))
        };
        if role(&order, owner).is_none()
            || order.created_at > now.saturating_add(300)
            || shared.clocks.is_empty()
            || shared.clocks.len() > MAX_CLOCKS
            || !shared.clocks.iter().all(clock)
            || shared.cancelled_by.as_deref().is_some_and(|who| !hex(who))
        {
            return false;
        }
        let id = order.id.clone();
        let record = if let Some(known) = self.records.get(&id) {
            if !immutable(&known.order, &order) || !behind(&known.clocks, &shared.clocks) {
                return false;
            }
            let mut record = known.clone();
            let location = record.order.shipment.location.take();
            let told = [record.order.took_back.clone(), order.took_back.clone()];
            (record.order, record.stranded) = if behind(&shared.clocks, &known.clocks) {
                join(
                    (&record.order, &known.clocks, known.stranded),
                    (&order, &shared.clocks, shared.stranded),
                )
            } else {
                (order, shared.stranded)
            };
            record.order.shipment.location = location;
            for told in told {
                record.order.took_back.add(true, &told.buyer);
                record.order.took_back.add(false, &told.seller);
            }
            for (key, seq) in std::mem::take(&mut shared.clocks) {
                let mine = record.clocks.entry(key).or_default();
                *mine = seq.max(*mine);
            }
            record
        } else {
            if self.records.len() >= MAX_ORDERS {
                return false;
            }
            Record {
                closed_at: None,
                cancelled_by: None,
                declined: false,
                left: false,
                stranded: shared.stranded,
                reported: false,
                previous_pickups: Vec::new(),
                pickup_receipt: None,
                checked_handoffs: BTreeSet::new(),
                source_order_id: None,
                delivery_order_id: None,
                order,
                clocks: std::mem::take(&mut shared.clocks),
                archived: shared.archived,
            }
        };
        let cancelled = record.order.status == OrderStatus::Cancelled;
        let delivered = record.order.status == OrderStatus::Delivered;
        let waiting = cancelled || record.order.status == OrderStatus::Accepted;
        let record = Record {
            cancelled_by: record
                .cancelled_by
                .clone()
                .or(shared.cancelled_by)
                .filter(|_| cancelled),
            declined: cancelled && (record.declined || shared.declined),
            left: cancelled && (record.left || shared.left),
            stranded: waiting && record.stranded,
            reported: delivered && (record.reported || shared.reported),
            closed_at: record.closed_at.or(shared.closed_at),
            source_order_id: record.source_order_id.clone().or(shared.source_order_id),
            delivery_order_id: record
                .delivery_order_id
                .clone()
                .or(shared.delivery_order_id),
            ..record
        };
        self.keep(id, record, owner, now);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_000;

    struct Side {
        book: OrderBook,
        owner: String,
        device: String,
    }
    impl Side {
        fn new(owner: &str) -> Self {
            let device = nostr::Keys::generate().public_key().to_hex();
            Self {
                book: OrderBook::default(),
                owner: owner.into(),
                device,
            }
        }
        fn status(&mut self, id: &str, status: &str) {
            let change = json!({"status":status});
            self.book
                .update(id, change, &self.owner, &self.device, NOW + 5)
                .unwrap();
        }
        fn hear(&mut self, from: &Side, action: &str) {
            let rumor = from
                .book
                .jobs
                .iter()
                .rev()
                .find(|job| job.action == action && job.recipient == self.owner)
                .unwrap()
                .rumor
                .clone();
            self.book
                .receive(&rumor, &from.owner, &from.device, &self.owner, NOW + 5);
        }
        fn take(&mut self, from: &Side) -> usize {
            let orders: Vec<_> = from
                .book
                .shared_entries()
                .filter_map(|(_, _, id)| from.book.shared_order(id))
                .collect();
            orders
                .iter()
                .filter(|order| self.book.import(order, &self.owner, NOW + 5))
                .count()
        }
        fn view(&self) -> OrderView {
            self.book.views(&self.owner, &self.device, NOW).remove(0)
        }
        fn entries(&self) -> Vec<(String, u64)> {
            let entries = self.book.shared_entries();
            entries.map(|(text, at, _)| (text, at)).collect()
        }
    }

    /// A buyer's phone with one order, the seller, and the order's id.
    fn ordered() -> (Side, Side, String) {
        let [buyer, seller] = [(); 2].map(|()| nostr::Keys::generate().public_key().to_hex());
        let (mut phone, mut shop) = (Side::new(&buyer), Side::new(&seller));
        let lamp = serde_json::from_value(json!({"id":format!("{seller}:lamp"),"author":seller,"title":"Lamp","description":"","side":"offer","price":"12","currency":"EUR","location":"","category":"goods","image_url":null,"created_at":1000,"expires_at":null,"status":"active","saved":false,"mine":false,"delivery":"sent","relevance":null})).unwrap();
        let id = phone
            .book
            .request_basket(
                &[(lamp, 1)],
                "Ring twice",
                Some(Fulfillment::Pickup),
                None,
                None,
                &buyer,
                &phone.device,
                NOW,
            )
            .unwrap();
        shop.hear(&phone, "request");
        (phone, shop, id)
    }

    #[test]
    fn a_new_device_gets_the_order_and_goes_on_from_there() {
        let (mut phone, mut shop, id) = ordered();
        let mut laptop = Side::new(&phone.owner);
        // The seller's answer arrives before the order itself does.
        shop.status(&id, "accepted");
        laptop.hear(&shop, "status");
        assert!(laptop.book.records.is_empty());
        assert_eq!(laptop.take(&phone), 1);
        let view = laptop.view();
        assert_eq!(view.order.status, OrderStatus::Accepted);
        assert_eq!(view.order.note, "Ring twice");
        assert!(view.other_device && !phone.view().other_device);
        assert!(laptop.book.jobs.is_empty(), "a copy is not sent to anyone");
        // Now the laptop knows more than the phone, and the phone catches up.
        assert_eq!((laptop.take(&phone), phone.take(&laptop)), (0, 1));
        assert_eq!(phone.view().order, laptop.view().order);
        assert_eq!(phone.entries(), laptop.entries());
        // The laptop can act on it, and the seller accepts that as the same buyer.
        laptop.status(&id, "cancelled");
        shop.hear(&laptop, "status");
        assert_eq!(shop.view().order.status, OrderStatus::Cancelled);
        assert_eq!(phone.take(&laptop), 1);
        assert_eq!(phone.view().cancelled_by, Some(phone.owner.clone()));
    }

    #[test]
    fn two_devices_that_each_moved_on_agree_whichever_asks_first() {
        let (phone, mut shop, id) = ordered();
        let mut till = Side::new(&shop.owner);
        till.take(&shop);
        shop.status(&id, "accepted");
        till.status(&id, "cancelled");
        let took_back = |side: &mut Side, letter: &str| {
            let patch = json!({"tookBack": [letter.repeat(64)]});
            let (owner, device) = (side.owner.clone(), side.device.clone());
            side.book.update(&id, patch, &owner, &device, NOW).unwrap();
        };
        took_back(&mut shop, "a");
        took_back(&mut till, "b");
        let mut other = Side::new(&shop.owner);
        other.take(&till);
        assert_eq!((other.take(&shop), shop.take(&till)), (1, 1));
        assert_eq!(shop.view().order, other.view().order);
        assert_eq!(shop.view().order.status, OrderStatus::Cancelled);
        assert_eq!(shop.view().order.took_back.seller.len(), 2);
        assert_eq!(shop.entries(), other.entries());
        assert_eq!((shop.take(&other), other.take(&shop)), (0, 0));
        drop(phone);
    }

    #[test]
    fn a_device_that_missed_the_courier_dropping_out_does_not_send_the_parcel_off_again() {
        let (_, mut shop, id) = ordered();
        shop.status(&id, "accepted");
        let mut till = Side::new(&shop.owner);
        till.take(&shop);
        till.status(&id, "in-transit");
        let record = shop.book.records.get_mut(&id).unwrap();
        record.stranded = true;
        record.order.updated_at += 1;
        let own = record.clocks.values_mut().next().unwrap();
        *own += 1;
        let mut copy = Side::new(&shop.owner);
        assert_eq!(copy.take(&shop), 1);
        assert!(copy.view().stranded);
        assert_eq!((copy.take(&till), till.take(&shop)), (1, 1));
        for side in [&copy, &till] {
            assert_eq!(side.view().order.status, OrderStatus::Accepted);
            assert!(side.view().stranded);
        }
        till.status(&id, "in-transit");
        assert_eq!(copy.take(&till), 1);
        assert_eq!(copy.view().order.status, OrderStatus::InTransit);
        assert!(!copy.view().stranded);
    }

    #[test]
    fn a_copy_that_was_changed_or_is_not_theirs_is_refused() {
        let (phone, _, id) = ordered();
        let good = phone.book.shared_order(&id).unwrap();
        let refused = |book: &mut OrderBook, change: &dyn Fn(&mut Value)| {
            let mut order = good.clone();
            change(&mut order);
            !book.import(&order, &phone.owner, NOW + 5)
        };
        let mut book = OrderBook::default();
        let stranger = "ab".repeat(32);
        for change in [
            &(|o: &mut Value| o["order"]["buyer"] = json!("ab".repeat(32))) as &dyn Fn(&mut Value),
            &|o| o["clocks"] = json!({}),
            &|o| o["clocks"] = json!({"somebody": 1}),
            &|o| o["order"]["createdAt"] = json!(NOW + 9_999),
            &|o| o["cancelledBy"] = json!("me"),
        ] {
            assert!(refused(&mut book, change));
        }
        let own = OrderBook::default().import(&good, &stranger, NOW + 5);
        assert!(!own, "an order this person has no part in");
        assert!(book.import(&good, &phone.owner, NOW + 5));
        // What was ordered cannot be rewritten by a later copy.
        assert!(refused(&mut book, &|o| {
            let clock = format!("{}:{}", phone.owner, phone.device);
            o["clocks"][clock] = json!(9);
            o["order"]["note"] = json!("Leave it outside");
        }));
    }
}

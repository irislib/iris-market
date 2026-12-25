//! What a seller charges to bring an order: published with the listing and fixed in the order.
use crate::model::Listing;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeliveryCost {
    pub price: String,
    pub currency: String,
}

impl DeliveryCost {
    /// Other shops write the same tag: `shipping`, `Free` or `Added Cost`, amount, currency.
    pub(crate) fn from_tags(tags: &nostr::Tags, listing_currency: &str) -> Option<Self> {
        let mut found = tags
            .iter()
            .map(|tag| tag.as_slice())
            .filter(|tag| tag.first().is_some_and(|name| name == "shipping"));
        let tag = found.next()?;
        // Two different answers are no answer.
        if found.next().is_some() {
            return None;
        }
        let kind = tag.get(1)?.trim().to_lowercase();
        let price = match kind.as_str() {
            "free" | "free/pickup" => "0",
            "added cost" => tag.get(2)?.trim(),
            _ => return None,
        };
        let currency = tag
            .get(3)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .unwrap_or(listing_currency);
        Some(Self {
            price: price.into(),
            currency: currency.to_uppercase(),
        })
        // One order has one total, so both prices share a currency.
        .filter(|cost| cost.valid() && cost.currency.eq_ignore_ascii_case(listing_currency))
    }
    pub(crate) fn to_tag(price: &str, currency: &str) -> Vec<String> {
        let free = price.parse::<f64>().is_ok_and(|value| value == 0.0);
        vec![
            "shipping".into(),
            if free { "Free" } else { "Added Cost" }.into(),
            price.into(),
            currency.to_uppercase(),
        ]
    }
    pub(crate) fn valid(&self) -> bool {
        valid_price(&self.price)
            && (3..=12).contains(&self.currency.len())
            && self.currency.bytes().all(|byte| byte.is_ascii_uppercase())
    }
    /// One order is one delivery, so a basket costs its dearest one. Nothing when the seller
    /// has not named every price: then the two of them agree on it.
    pub fn of<'a>(listings: impl IntoIterator<Item = &'a Listing>) -> Option<Self> {
        let mut dearest: Option<(f64, Self)> = None;
        for listing in listings {
            let cost = listing.delivery_cost.as_ref()?;
            let price: f64 = cost.price.parse().ok()?;
            match &dearest {
                Some((_, other)) if other.currency != cost.currency => return None,
                Some((most, _)) if *most >= price => {}
                _ => dearest = Some((price, cost.clone())),
            }
        }
        dearest.map(|(_, cost)| cost)
    }
}

pub(crate) fn valid_price(price: &str) -> bool {
    let (whole, fraction) = price.split_once('.').unwrap_or((price, "0"));
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    price.len() <= 24 && digits(whole) && digits(fraction) && fraction.len() <= 8
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(tags: &[&[&str]]) -> Option<(String, String)> {
        let tags = tags
            .iter()
            .map(|tag| nostr::Tag::parse(tag.iter().copied()).unwrap());
        DeliveryCost::from_tags(&nostr::Tags::from_list(tags.collect()), "EUR")
            .map(|cost| (cost.price, cost.currency))
    }
    fn listing(cost: Option<(&str, &str)>) -> Listing {
        let mut listing: Listing = serde_json::from_value(serde_json::json!({
            "id":"a:b","author":"a","title":"Mug","description":"","side":"offer","price":"1",
            "currency":"EUR","location":"","category":"Home","image_url":null,"created_at":1,
            "expires_at":null,"status":"active","saved":false,"mine":false,"delivery":"","relevance":null
        }))
        .unwrap();
        listing.delivery_cost = cost.map(|(price, currency)| DeliveryCost {
            price: price.into(),
            currency: currency.into(),
        });
        listing
    }

    #[test]
    fn a_listing_names_what_delivery_costs() {
        let eur = |price: &str| Some((price.to_string(), "EUR".to_string()));
        assert_eq!(read(&[&["shipping", "Added Cost", "5", "EUR"]]), eur("5"));
        assert_eq!(read(&[&["shipping", "Free", "0", "EUR"]]), eur("0"));
        assert_eq!(read(&[&["shipping", "Added cost", "4.50"]]), eur("4.50"));
        for unclear in [
            &["shipping", "Pickup", "0", "EUR"][..],
            &["shipping", "Added Cost", "5", "USD"],
            &["shipping", "Added Cost", "-5", "EUR"],
            &["shipping", "Added Cost", "1e3", "EUR"],
            &["shipping", "Added Cost", "", "EUR"],
            &["shipping"],
        ] {
            assert_eq!(read(&[unclear]), None, "{unclear:?}");
        }
        assert_eq!(
            read(&[
                &["shipping", "Free", "0", "EUR"],
                &["shipping", "Added Cost", "5", "EUR"]
            ]),
            None
        );
        assert_eq!(
            DeliveryCost::to_tag("0", "eur"),
            ["shipping", "Free", "0", "EUR"]
        );
        assert_eq!(
            DeliveryCost::to_tag("4.5", "EUR"),
            ["shipping", "Added Cost", "4.5", "EUR"]
        );
    }
    #[test]
    fn a_basket_is_one_delivery() {
        let cost = |rows: &[Option<(&str, &str)>]| {
            let rows: Vec<_> = rows.iter().map(|row| listing(*row)).collect();
            DeliveryCost::of(&rows).map(|cost| cost.price)
        };
        assert_eq!(cost(&[Some(("5", "EUR"))]).as_deref(), Some("5"));
        assert_eq!(
            cost(&[Some(("5", "EUR")), Some(("12", "EUR")), Some(("0", "EUR"))]).as_deref(),
            Some("12")
        );
        assert_eq!(cost(&[Some(("5", "EUR")), None]), None);
        assert_eq!(cost(&[Some(("5", "EUR")), Some(("5", "USD"))]), None);
        assert_eq!(cost(&[]), None);
    }
}

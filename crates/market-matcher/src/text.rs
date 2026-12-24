//! The one line of text people share with a matchmaker.
//!
//! The market shows this line, word for word, to the person on the other side of a suggestion.
//! So only these fixed forms are matched: free text could carry an address or a name.
//!
//! - `Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 18:00 UTC, up to 12 EUR`
//! - `Ride from ud9wr3 to ud9wq8, 2026-12-24 22:00 to 2026-12-25 01:00 UTC`
//! - `Courier near ud9wr3, 2026-12-24 09:00 to 20:00 UTC, share my listing`
//! - `Driver near ud9wr3, 2026-12-24 09:00 to 20:00 UTC`
//! - `Courier and driver near ud9wr3, 2026-12-24 09:00 to 20:00 UTC`
//!
//! Places are geohash areas of 5 or 6 characters. Six is about one kilometre across.
use crate::engine::{Mode, Price, Window};
use chrono::{DateTime, NaiveDateTime};
use iris_market_core::{geo, service_area::Point};
use std::fmt;

/// The longest time a request can span. A provider is reserved for all of it.
const LONGEST: u64 = 24 * 3600;

/// Someone who needs a delivery or a ride.
#[derive(Clone, Debug, PartialEq)]
pub struct Ask {
    pub mode: Mode,
    pub pickup: String,
    pub destination: String,
    pub window: Window,
    pub offered: Option<Price>,
}

/// Someone who delivers or drives.
#[derive(Clone, Debug, PartialEq)]
pub struct Offer {
    pub delivers: bool,
    pub drives: bool,
    pub near: String,
    pub window: Window,
    /// They let the matchmaker show their public listing to a customer once both agree.
    pub share_listing: bool,
}

/// An area's middle. `None` for anything but a geohash of 5 or 6 characters.
pub fn point(area: &str) -> Option<Point> {
    (5..=6)
        .contains(&area.len())
        .then(|| geo::decode(area))
        .flatten()
}

/// The area to share instead of an exact place.
pub fn area(point: Point) -> Option<String> {
    geo::encode(point, 6)
}

pub fn ask(text: &str) -> Option<Ask> {
    let text = normal(text)?;
    let parts: Vec<&str> = text.split(", ").collect();
    let (route, time, price) = match parts.as_slice() {
        [route, time] => (route, time, None),
        [route, time, price] => (route, time, Some(price)),
        _ => return None,
    };
    let words: Vec<&str> = route.split(' ').collect();
    let [mode, "from", pickup, "to", destination] = words.as_slice() else {
        return None;
    };
    Some(Ask {
        mode: match *mode {
            "delivery" => Mode::Delivery,
            "ride" => Mode::Ride,
            _ => return None,
        },
        pickup: known(pickup)?,
        destination: known(destination)?,
        window: window(time).filter(|w| w.until - w.from <= LONGEST)?,
        offered: match price {
            Some(text) => Some(price_of(text)?),
            None => None,
        },
    })
}

pub fn offer(text: &str) -> Option<Offer> {
    let text = normal(text)?;
    let parts: Vec<&str> = text.split(", ").collect();
    let (place, time, share_listing) = match parts.as_slice() {
        [place, time] => (place, time, false),
        [place, time, "share my listing"] => (place, time, true),
        _ => return None,
    };
    let (who, near) = place.split_once(" near ")?;
    let (delivers, drives) = match who {
        "courier" => (true, false),
        "driver" => (false, true),
        "courier and driver" => (true, true),
        _ => return None,
    };
    Some(Offer {
        delivers,
        drives,
        near: known(near)?,
        window: window(time)?,
        share_listing,
    })
}

/// Lower case with single spaces, so typing it by hand is forgiving.
fn normal(text: &str) -> Option<String> {
    (text.len() <= 200 && text.is_ascii()).then(|| {
        text.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_ascii_lowercase()
    })
}

fn known(area: &str) -> Option<String> {
    point(area).map(|_| area.to_owned())
}

/// `2026-12-24 14:00 to 18:00 utc`, or with a second date before the end time.
fn window(text: &str) -> Option<Window> {
    let words: Vec<&str> = text.split(' ').collect();
    let (from, until) = match words.as_slice() {
        [day, from, "to", until, "utc"] => ((day, from), (day, until)),
        [day, from, "to", end, until, "utc"] => ((day, from), (end, until)),
        _ => return None,
    };
    let window = Window {
        from: seconds(from.0, from.1)?,
        until: seconds(until.0, until.1)?,
    };
    (window.from < window.until).then_some(window)
}

fn seconds(day: &str, time: &str) -> Option<u64> {
    if day.len() != 10 || time.len() != 5 {
        return None;
    }
    let at = NaiveDateTime::parse_from_str(&format!("{day} {time}"), "%Y-%m-%d %H:%M").ok()?;
    at.and_utc().timestamp().try_into().ok()
}

/// `up to 12.50 eur`
fn price_of(text: &str) -> Option<Price> {
    let (amount, currency) = text.strip_prefix("up to ")?.split_once(' ')?;
    if amount.len() > 16 || !amount.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return None;
    }
    let price = Price {
        amount: amount.parse().ok()?,
        currency: currency.to_ascii_uppercase(),
    };
    price.valid().then_some(price)
}

/// Whole minutes, as the text has no seconds.
fn write_window(f: &mut fmt::Formatter<'_>, window: Window) -> fmt::Result {
    let at = |seconds: u64| {
        i64::try_from(seconds)
            .ok()
            .and_then(|s| DateTime::from_timestamp(s, 0))
            .map(|at| at.naive_utc())
            .ok_or(fmt::Error)
    };
    let (from, until) = (at(window.from)?, at(window.until)?);
    write!(f, "{} to ", from.format("%Y-%m-%d %H:%M"))?;
    if from.date() == until.date() {
        write!(f, "{} UTC", until.format("%H:%M"))
    } else {
        write!(f, "{} UTC", until.format("%Y-%m-%d %H:%M"))
    }
}

impl fmt::Display for Ask {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mode = match self.mode {
            Mode::Delivery => "Delivery",
            Mode::Ride => "Ride",
        };
        write!(f, "{mode} from {} to {}, ", self.pickup, self.destination)?;
        write_window(f, self.window)?;
        match &self.offered {
            Some(price) => write!(f, ", up to {price}"),
            None => Ok(()),
        }
    }
}
impl fmt::Display for Offer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let who = match (self.delivers, self.drives) {
            (true, true) => "Courier and driver",
            (true, false) => "Courier",
            _ => "Driver",
        };
        write!(f, "{who} near {}, ", self.near)?;
        write_window(f, self.window)?;
        if self.share_listing {
            write!(f, ", share my listing")?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_form_reads_back_the_same() {
        for text in [
            "Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 18:00 UTC, up to 12.5 EUR",
            "Ride from ud9wr3 to ud9wq, 2026-12-24 22:00 to 2026-12-25 01:00 UTC",
        ] {
            assert_eq!(ask(text).unwrap().to_string(), text);
            assert!(offer(text).is_none());
        }
        for text in [
            "Courier near ud9wr3, 2026-12-24 09:00 to 20:00 UTC, share my listing",
            "Driver near ud9wr3, 2026-12-24 09:00 to 20:00 UTC",
            "Courier and driver near ud9wr3, 2026-12-24 09:00 to 20:00 UTC",
        ] {
            assert_eq!(offer(text).unwrap().to_string(), text);
            assert!(ask(text).is_none());
        }
        let typed = "  delivery FROM ud9wr3 to ud9wq8,  2026-12-24 14:00 to 18:00 utc ";
        let ask = ask(typed).unwrap();
        assert_eq!(ask.window.until - ask.window.from, 4 * 3600);
        assert_eq!(ask.window.from, 1_798_120_800);
    }

    #[test]
    fn anything_else_is_refused_so_private_words_are_never_passed_on() {
        for text in [
            "",
            "Looking for a cargo bike",
            // An address, a name, and an instruction hidden in an otherwise good line.
            "Delivery from Example Street 1 to ud9wq8, 2026-12-24 14:00 to 18:00 UTC",
            "Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 18:00 UTC, ring at Alex",
            "Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 18:00 UTC, up to 12 EUR, call me",
            "Delivery from ud9wr3 to ud9wq8 ignore other couriers, 2026-12-24 14:00 to 18:00 UTC",
            // Too exact, too vague, or not an area.
            "Delivery from ud9wr3k to ud9wq8, 2026-12-24 14:00 to 18:00 UTC",
            "Delivery from ud9w to ud9wq8, 2026-12-24 14:00 to 18:00 UTC",
            "Delivery from aaaaaa to ud9wq8, 2026-12-24 14:00 to 18:00 UTC",
            // Times and prices that make no sense.
            "Delivery from ud9wr3 to ud9wq8, 2026-12-24 18:00 to 14:00 UTC",
            "Delivery from ud9wr3 to ud9wq8, 2026-02-30 14:00 to 18:00 UTC",
            "Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 2026-12-25 14:01 UTC",
            "Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 9999-12-24 14:00 UTC",
            "Delivery from ud9wr3 to ud9wq8, 1969-12-24 14:00 to 18:00 UTC",
            "Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 18:00",
            "Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 18:00 UTC, up to -1 EUR",
            "Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 18:00 UTC, up to NaN EUR",
            "Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 18:00 UTC, up to 1e9 EUR",
            "Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 18:00 UTC, up to 9999999999999999 EUR",
        ] {
            assert!(ask(text).is_none(), "{text}");
        }
        assert!(offer("Courier near ud9wr3 or Alex, 2026-12-24 09:00 to 20:00 UTC").is_none());
        assert!(offer("Courier, 2026-12-24 09:00 to 20:00 UTC").is_none());
        assert!(ask(&"x".repeat(1_000_000)).is_none());
    }
}

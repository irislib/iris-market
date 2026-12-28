use crate::model::{Draft, Listing, ListingChange};
use anyhow::{Context, Result, bail};
use nostr::{
    Event, EventBuilder, JsonUtil, Keys, Kind, Tag, Timestamp,
    nips::nip01::Coordinate,
    nips::nip19::{Nip19Coordinate, ToBech32},
};

pub const LISTING_KIND: u16 = 30402;
pub const P2P_KIND: u16 = 38383;
pub fn kinds() -> [Kind; 2] {
    [Kind::Custom(LISTING_KIND), Kind::Custom(P2P_KIND)]
}
/// Keep coordinator-owned third-party orders out of the Iris private trade flow.
pub(crate) fn filters(base: nostr::Filter) -> Vec<nostr::Filter> {
    vec![
        base.clone().kind(Kind::Custom(LISTING_KIND)),
        base.kind(Kind::Custom(P2P_KIND)).custom_tag(
            nostr::SingleLetterTag::lowercase(nostr::Alphabet::Y),
            "iris-market",
        ),
    ]
}
pub(crate) fn coordinate(
    author: nostr::PublicKey,
    identifier: &str,
    offer: Option<crate::escrow::Offer>,
) -> String {
    match offer {
        Some(crate::escrow::Offer::BitcoinFiat { .. }) => {
            format!("{P2P_KIND}:{author}:{identifier}")
        }
        _ => format!("{author}:{identifier}"),
    }
}

/// The public page of a listing, for sharing. The web app makes the same address.
pub fn link(id: &str) -> Option<String> {
    let (kind, rest) = match id.strip_prefix(&format!("{P2P_KIND}:")) {
        Some(rest) => (P2P_KIND, rest),
        None => (LISTING_KIND, id),
    };
    let (author, identifier) = rest.split_once(':')?;
    let author = nostr::PublicKey::from_hex(author).ok()?;
    if identifier.is_empty() || identifier.len() > 160 {
        return None;
    }
    let mut url = url::Url::parse("https://market.iris.to/").ok()?;
    if kind == P2P_KIND || matches!(identifier, "." | "..") {
        let at = Coordinate::new(Kind::Custom(kind), author).identifier(identifier);
        url.set_path(&Nip19Coordinate::new(at, []).to_bech32().ok()?);
    } else {
        url.path_segments_mut()
            .ok()?
            .push(&author.to_bech32().ok()?)
            .push(identifier);
    }
    Some(url.into())
}

pub fn now() -> u64 {
    Timestamp::now().as_secs()
}

fn field(event: &Event, name: &str) -> Result<Option<String>> {
    let values: Vec<_> = event
        .tags
        .iter()
        .filter(|t| t.as_slice().first().is_some_and(|s| s == name))
        .collect();
    if values.len() > 1 {
        bail!("Duplicate {name} field");
    }
    Ok(values.first().and_then(|t| t.as_slice().get(1)).cloned())
}

fn classified_side(event: &Event) -> Result<&'static str> {
    let mut direction = None;
    let mut wanted = false;
    for tag in event.tags.iter() {
        let parts = tag.as_slice();
        let Some(value) = parts.get(1).map(String::as_str) else {
            continue;
        };
        match (parts[0].as_str(), value) {
            ("k", "buy" | "sell") => {
                if direction.is_some_and(|previous| previous != value) {
                    bail!("Conflicting listing directions");
                }
                direction = Some(value);
            }
            ("type", "want_buy" | "want_rent") => wanted = true,
            _ => {}
        }
    }
    Ok(
        if direction == Some("buy") || direction.is_none() && wanted {
            "request"
        } else {
            "offer"
        },
    )
}

fn normalized_tag(value: &str) -> Option<String> {
    let value = value.trim().trim_start_matches('#').to_lowercase();
    (!value.is_empty()
        && value.chars().count() <= 60
        && value
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_')))
    .then_some(value)
}

/// A price as people type it: `18,50` and `1 200` are fine. Listings carry plain decimals.
pub fn typed_price(text: &str) -> Result<String> {
    let text: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    let Some((whole, rest)) = text.split_once(',') else {
        return Ok(text);
    };
    // `1,200` means a thousand to some and one to others, so ask instead of guessing.
    anyhow::ensure!(
        !rest.contains([',', '.']) && (rest.len() != 3 || whole == "0") && !whole.contains('.'),
        "Write the price like 1200 or 18.50"
    );
    Ok(format!("{whole}.{rest}"))
}

/// Nothing is smaller than a sat, so a price in them has no decimals.
fn in_sats(currency: &str) -> bool {
    ["SAT", "SATS", "TESTSAT", "TESTSATS"].contains(&currency.to_ascii_uppercase().as_str())
}

/// What somebody may publish. Listings that are read only need to be readable: see `readable`.
pub fn validate(d: &Draft) -> Result<()> {
    readable(d)?;
    if in_sats(&d.currency)
        && [&d.price, &d.delivery_cost]
            .into_iter()
            .any(|amount| amount.parse::<f64>().is_ok_and(|n| n.fract() != 0.0))
    {
        bail!("Sats are whole numbers. Leave out the decimals.");
    }
    Ok(())
}

/// Listings from other apps and from earlier versions of this one have to pass this too,
/// so a rule for new listings belongs in `validate`.
fn readable(d: &Draft) -> Result<()> {
    if let Some(offer) = &d.escrow {
        offer.validate(d)?;
    }
    if let Some(areas) = &d.service_areas {
        crate::service_area::validate(&areas.pickup)?;
        crate::service_area::validate(&areas.destination)?;
    }
    if d.tags.len() > 24 || d.tags.iter().any(|tag| normalized_tag(tag).is_none()) {
        bail!("Use up to 24 short topic tags");
    }
    if d.title.trim().is_empty() || d.title.chars().count() > 160 {
        bail!("Add a title of up to 160 characters");
    }
    if d.description.len() > 12000 {
        bail!("Description is too long");
    }
    if !["offer", "request"].contains(&d.side.as_str()) {
        bail!("Choose Offer or Request");
    }
    if d.location.chars().count() > 160 || d.category.chars().count() > 60 {
        bail!("Location or category is too long");
    }
    if d.currency.len() < 3
        || d.currency.len() > 12
        || !d.currency.chars().all(|c| c.is_ascii_alphabetic())
    {
        bail!("Use a currency code such as EUR");
    }
    if !d.price.is_empty() {
        let price: f64 = d.price.parse().context("Enter a valid price")?;
        if !price.is_finite() || price < 0.0 || d.price.len() > 24 {
            bail!("Enter a non-negative price");
        }
    }
    if !d.delivery_cost.is_empty() && !crate::delivery_cost::valid_price(&d.delivery_cost) {
        bail!("Enter what delivery costs, or 0 when it is free");
    }
    if d.photos.len() >= MAX_PHOTOS {
        bail!("Choose up to {MAX_PHOTOS} photos");
    }
    for image in d.image_url.iter().chain(&d.photos) {
        if !image.is_empty() {
            check_photo(image)?;
        }
    }
    Ok(())
}
/// Photos in one listing, counting the first.
const MAX_PHOTOS: usize = 8;
fn check_photo(image: &str) -> Result<()> {
    let url = url::Url::parse(image).context("Use a full HTTPS image URL")?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        bail!("Images need an HTTPS URL without credentials");
    }
    Ok(())
}
/// Every photo after the first. Unusable ones are left out instead of hiding the listing.
fn more_photos(event: &Event) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    event
        .tags
        .iter()
        .filter(|tag| tag.as_slice().first().is_some_and(|name| name == "image"))
        .filter_map(|tag| tag.as_slice().get(1))
        .filter(|url| seen.insert(url.as_str()))
        .skip(1)
        .filter(|url| check_photo(url).is_ok())
        .take(MAX_PHOTOS - 1)
        .cloned()
        .collect()
}
/// The lines of a description that only repeat its photos.
fn photo_markup(listing: &Listing) -> Vec<String> {
    let shown: Vec<String> = listing
        .image_url
        .iter()
        .chain(&listing.photos)
        .map(|url| format!("]({url})"))
        .collect();
    listing
        .description
        .lines()
        .filter(|line| {
            let line = line.trim();
            line.starts_with("![") && shown.iter().any(|end| line.ends_with(end.as_str()))
        })
        .map(str::to_owned)
        .collect()
}

/// The next revision of an own listing. Photos, area, dates and every tag this app does not know stay.
pub(crate) fn revise(previous: &Event, change: ListingChange, at: u64) -> Result<EventBuilder> {
    let old = parse(previous, at)?;
    anyhow::ensure!(
        previous.kind.as_u16() == LISTING_KIND && old.external_order.is_none(),
        "This listing can only be closed"
    );
    let mut draft = draft_from(&old);
    if let Some(title) = change.title {
        draft.title = title.trim().into();
    }
    if let Some(price) = change.price {
        draft.price = typed_price(&price)?;
    }
    // The delivery cost is always in the currency of the price.
    let other = change
        .currency
        .map(|currency| currency.trim().to_uppercase())
        .filter(|currency| *currency != draft.currency.to_uppercase());
    let kept = other
        .is_some()
        .then(|| draft.delivery_cost.clone())
        .filter(|cost| !cost.is_empty());
    if let Some(currency) = other {
        draft.currency = currency;
    }
    let delivery = change
        .delivery_cost
        .or(kept)
        .map(|cost| typed_price(&cost))
        .transpose()?;
    if let Some(cost) = &delivery {
        draft.delivery_cost = cost.clone();
    }
    if let Some(text) = change.description {
        // The screen leaves out the lines that only repeat the photos, so they come back here.
        let photos = photo_markup(&old)
            .into_iter()
            .filter(|line| !text.contains(line));
        draft.description = std::iter::once(text.trim().to_owned())
            .chain(photos)
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
    }
    let protect = change.protect && draft.escrow.is_none();
    if protect {
        draft.escrow = Some(crate::escrow::Offer::Goods);
    }
    validate(&draft)?;
    let mut tags: Vec<Vec<String>> = Vec::new();
    for tag in previous.tags.iter() {
        let tag = tag.as_slice();
        match tag.first().map(String::as_str) {
            Some("title" | "price") => {}
            Some("shipping") if delivery.is_some() => {}
            _ => tags.push(tag.to_vec()),
        }
    }
    tags.push(vec!["title".into(), draft.title.clone()]);
    if !draft.price.is_empty() {
        // How often a price is paid, such as every month, stays.
        let every = previous
            .tags
            .iter()
            .map(|tag| tag.as_slice())
            .find(|tag| tag.first().is_some_and(|name| name == "price"))
            .and_then(|tag| tag.get(3).cloned());
        let price = vec![
            "price".into(),
            draft.price.clone(),
            draft.currency.to_uppercase(),
        ];
        tags.push(price.into_iter().chain(every).collect());
    }
    if delivery.is_some_and(|cost| !cost.is_empty()) {
        tags.push(crate::delivery_cost::DeliveryCost::to_tag(
            &draft.delivery_cost,
            &draft.currency,
        ));
    }
    if protect {
        crate::escrow::Offer::Goods.write_tags(&mut tags, &draft, false)?;
    }
    let tags: Vec<Tag> = tags.into_iter().map(Tag::parse).collect::<Result<_, _>>()?;
    Ok(EventBuilder::new(previous.kind, draft.description)
        .tags(tags)
        .custom_created_at(nostr::Timestamp::from(at.max(old.created_at + 1))))
}

/// Prepares a listing for the screen: private image addresses, and no image markup in the text
/// for photos that are shown on their own.
pub(crate) fn present_photos(listing: &mut Listing, signer: &crate::image_proxy::ProxySigner) {
    let markup = photo_markup(listing);
    if !markup.is_empty() {
        let text: Vec<&str> = listing
            .description
            .lines()
            .filter(|line| !markup.iter().any(|photo| photo == line))
            .collect();
        listing.description = text.join("\n").trim().to_owned();
    }
    let proxied = |url: &str| signer.url(url, 800, 800, false);
    listing.image_url = listing.image_url.as_deref().and_then(proxied);
    listing.photos = listing
        .photos
        .iter()
        .filter_map(|url| proxied(url))
        .collect();
}

pub fn build(
    keys: &Keys,
    d: &Draft,
    identifier: &str,
    created_at: u64,
    closed: bool,
) -> Result<Event> {
    let event = builder(d, identifier, created_at, closed)?.sign_with_keys(keys)?;
    anyhow::ensure!(event.as_json().len() <= 65536, "Listing is too large");
    Ok(event)
}

pub(crate) fn builder(
    d: &Draft,
    identifier: &str,
    created_at: u64,
    closed: bool,
) -> Result<EventBuilder> {
    // An old listing can always be taken down.
    if closed { readable(d) } else { validate(d) }?;
    let mut tags = vec![
        vec!["d".into(), identifier.into()],
        vec!["title".into(), d.title.trim().into()],
        vec!["location".into(), location_label(&d.location)],
        vec!["t".into(), d.category.trim().into()],
        vec![
            "k".into(),
            if d.side == "request" { "buy" } else { "sell" }.into(),
        ],
        vec![
            "status".into(),
            if closed { "sold" } else { "active" }.into(),
        ],
        vec!["client".into(), "Iris Market".into()],
    ];
    // A map point wins; a trailing `#geohash` in the text remains supported for older clients.
    let chosen = d.coordinates.and_then(|point| crate::geo::encode(point, 4));
    let typed = d
        .location
        .split_whitespace()
        .last()
        .and_then(|s| s.strip_prefix('#'))
        .filter(|hash| crate::geo::decode(hash).is_some())
        .map(str::to_ascii_lowercase);
    if let Some(hash) = chosen.or(typed) {
        for length in 1..=hash.len() {
            tags.push(vec!["g".into(), hash[..length].into()]);
        }
    }
    let mut topics = std::collections::HashSet::new();
    if let Some(category) = normalized_tag(&d.category) {
        topics.insert(category);
    }
    for topic in &d.tags {
        if let Some(topic) = normalized_tag(topic)
            && topics.insert(topic.clone())
        {
            tags.push(vec!["t".into(), topic]);
        }
    }
    if !d.price.is_empty() {
        tags.push(vec![
            "price".into(),
            d.price.clone(),
            d.currency.to_uppercase(),
        ]);
    }
    if !d.delivery_cost.is_empty() {
        tags.push(crate::delivery_cost::DeliveryCost::to_tag(
            &d.delivery_cost,
            &d.currency,
        ));
    }
    if let Some(image) = d.image_url.as_ref().filter(|x| !x.is_empty()) {
        tags.push(vec!["image".into(), image.clone()]);
    }
    for photo in d.photos.iter().filter(|x| !x.is_empty()) {
        tags.push(vec!["image".into(), photo.clone()]);
    }
    if let Some(expiry) = d.expires_at {
        tags.push(vec!["expiration".into(), expiry.to_string()]);
    }
    if let Some(areas) = &d.service_areas {
        tags.extend(crate::service_area::to_tags(areas)?);
    }
    let kind = match d.escrow {
        Some(offer) => offer.write_tags(&mut tags, d, closed)?,
        None => LISTING_KIND,
    };
    let tags: Result<Vec<Tag>, _> = tags.into_iter().map(Tag::parse).collect();
    Ok(EventBuilder::new(Kind::Custom(kind), d.description.clone())
        .tags(tags?)
        .custom_created_at(Timestamp::from(created_at)))
}

pub fn parse(event: &Event, at: u64) -> Result<Listing> {
    parse_with_raw(event, &event.as_json(), at)
}

pub(crate) fn parse_with_raw(event: &Event, raw: &str, at: u64) -> Result<Listing> {
    if raw.len() > 65536 {
        bail!("Listing is too large");
    }
    event.verify()?;
    parse_verified_with_raw(event, raw, at)
}

pub(crate) fn parse_verified_with_raw(event: &Event, raw: &str, at: u64) -> Result<Listing> {
    if raw.len() > 65536 {
        bail!("Listing is too large");
    }
    if !kinds().contains(&event.kind) {
        bail!("Not a classified listing");
    }
    if event.created_at.as_secs() > at + 300 {
        bail!("Listing timestamp is too far in the future");
    }
    let identifier = field(event, "d")?.context("Listing has no identifier")?;
    if identifier.is_empty() || identifier.len() > 160 {
        bail!("Invalid listing identifier");
    }
    if event.kind.as_u16() == P2P_KIND
        && field(event, "z")?.as_deref() == Some("order")
        && field(event, "y")?.as_deref() != Some("iris-market")
        && !event.tags.iter().any(|t| t.as_slice()[0] == "iris-escrow")
    {
        return crate::bitcoin_order::parse(event, &identifier);
    }
    let price_tag = event
        .tags
        .iter()
        .find(|t| t.as_slice().first().is_some_and(|s| s == "price"));
    let price = field(event, "price")?.unwrap_or_default();
    let currency = price_tag
        .and_then(|t| t.as_slice().get(2))
        .cloned()
        .unwrap_or_else(|| "EUR".into());
    let mut seen_topics = std::collections::HashSet::new();
    let topics = event
        .tags
        .iter()
        .filter_map(|tag| {
            let parts = tag.as_slice();
            if parts.first().is_some_and(|kind| kind == "t") {
                parts.get(1).and_then(|value| normalized_tag(value))
            } else {
                None
            }
        })
        .filter(|topic| seen_topics.insert(topic.clone()))
        .take(24)
        .collect();
    let escrow = crate::escrow::Offer::from_event(event)?;
    let delivery_cost = crate::delivery_cost::DeliveryCost::from_tags(&event.tags, &currency);
    let mut draft = Draft {
        coordinates: None,
        delivery_cost: String::new(),
        escrow,
        title: field(event, "title")?.context("Listing has no title")?,
        description: event.content.clone(),
        side: classified_side(event)?.into(),
        price,
        currency,
        location: field(event, "location")?.unwrap_or_default(),
        // Multiple NIP-99 category tags are valid; display the first.
        category: event
            .tags
            .iter()
            .find(|t| t.as_slice().first().is_some_and(|s| s == "t"))
            .and_then(|t| t.as_slice().get(1))
            .cloned()
            .unwrap_or_else(|| "Other".into()),
        tags: topics,
        service_areas: crate::service_area::parse_tags(
            &event
                .tags
                .iter()
                .map(|tag| tag.as_slice().to_vec())
                .collect::<Vec<_>>(),
        ),
        image_url: event
            .tags
            .iter()
            .find(|t| t.as_slice().first().is_some_and(|s| s == "image"))
            .and_then(|t| t.as_slice().get(1))
            .cloned(),
        photos: more_photos(event),
        expires_at: field(event, "expiration")?
            .map(|v| v.parse())
            .transpose()
            .context("Invalid expiry")?,
    };
    let status = if event.kind.as_u16() == P2P_KIND {
        crate::escrow::read_bitcoin_quote(event, &mut draft)?
    } else {
        field(event, "status")?.unwrap_or_else(|| "active".into())
    };
    readable(&draft)?;
    if !["active", "sold"].contains(&status.as_str()) {
        bail!("Unknown listing status");
    }
    let author_hex = event.pubkey.to_hex();
    let parsed_variation =
        crate::variations::parse_tags(event.kind.as_u16(), &author_hex, &identifier, &event.tags);
    Ok(Listing {
        event_id: event.id.to_hex(),
        search_text_cache: Default::default(),
        normalized_title: None,
        id: coordinate(event.pubkey, &identifier, draft.escrow),
        escrow: draft.escrow,
        external_order: None,
        author: author_hex,
        title: draft.title,
        description: draft.description,
        side: draft.side,
        price: draft.price,
        currency: draft.currency,
        display_price: None,
        delivery_cost,
        display_delivery: None,
        location: location_label(&draft.location),
        category: draft.category,
        tags: draft.tags,
        service_areas: draft.service_areas,
        image_url: draft.image_url,
        photos: draft.photos,
        created_at: event.created_at.as_secs(),
        expires_at: draft.expires_at,
        status,
        saved: false,
        mine: false,
        delivery: "published".into(),
        relevance: None,
        direct_match: false,
        coordinates: {
            let mut hashes: Vec<_> = event
                .tags
                .iter()
                .filter_map(|tag| {
                    let parts = tag.as_slice();
                    (parts.len() == 2 && parts.first().is_some_and(|v| v == "g"))
                        .then(|| parts.get(1))
                        .flatten()
                        .filter(|v| crate::geo::decode(v).is_some())
                        .map(|v| v.to_lowercase())
                })
                .collect();
            hashes.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
            // Older clients kept the area only as a trailing `#code` in the location text.
            hashes
                .first()
                .and_then(|v| crate::geo::decode(v))
                .or_else(|| location_hash(&draft.location).and_then(|v| crate::geo::decode(&v)))
        },
        is_variable: parsed_variation.is_variable,
        variation_of: parsed_variation.variation_of,
        specs: parsed_variation.specs,
    })
}

/// A trailing `#geohash` in location text, as older clients wrote it.
fn location_hash(text: &str) -> Option<String> {
    text.split_whitespace()
        .last()
        .and_then(|word| word.strip_prefix('#'))
        .filter(|hash| hash.len() <= 12 && crate::geo::decode(hash).is_some())
        .map(str::to_ascii_lowercase)
}
/// Location words for people; a trailing `#geohash` stays in the background as map tags.
pub fn location_label(text: &str) -> String {
    let text = text.trim();
    match location_hash(text) {
        Some(_) => text[..text.rfind('#').unwrap_or(text.len())]
            .trim()
            .to_owned(),
        None => text.to_owned(),
    }
}

pub fn draft_from(l: &Listing) -> Draft {
    Draft {
        escrow: l.escrow,
        title: l.title.clone(),
        description: l.description.clone(),
        side: l.side.clone(),
        price: l.price.clone(),
        currency: l.currency.clone(),
        delivery_cost: l
            .delivery_cost
            .as_ref()
            .map(|cost| cost.price.clone())
            .unwrap_or_default(),
        location: l.location.clone(),
        coordinates: l.coordinates,
        category: l.category.clone(),
        tags: l.tags.clone(),
        service_areas: l.service_areas.clone(),
        image_url: l.image_url.clone(),
        photos: l.photos.clone(),
        expires_at: l.expires_at,
    }
}

#[cfg(test)]
mod link_tests {
    use crate::{escrow::Offer, model::ListingChange};
    use nostr::{EventBuilder, Keys, Kind, Tag, Timestamp};

    /// What the web app or another shop wrote survives an edit on a phone.
    #[test]
    fn an_edit_changes_the_words_and_prices_and_keeps_everything_else() {
        let keys = Keys::generate();
        let photo = "https://cdn.iris.to/a.jpg";
        let tags = [
            vec!["d", "lamp"],
            vec!["title", "Lamp"],
            vec!["price", "20", "EUR", "month"],
            vec!["shipping", "Added Cost", "4.90", "EUR"],
            vec!["image", photo],
            vec!["g", "ud9w"],
            vec!["published_at", "50"],
            vec!["something", "new"],
            vec!["status", "active"],
        ];
        let first = EventBuilder::new(
            Kind::Custom(super::LISTING_KIND),
            format!("A lamp.\n\n![lamp]({photo})"),
        )
        .tags(tags.into_iter().map(|tag| Tag::parse(tag).unwrap()))
        .custom_created_at(Timestamp::from(100))
        .sign_with_keys(&keys)
        .unwrap();
        let edit = |change| {
            super::revise(&first, change, 90)?
                .sign_with_keys(&keys)
                .map_err(anyhow::Error::from)
        };
        let next = edit(ListingChange {
            title: Some(" Green lamp ".into()),
            description: Some("A green lamp.".into()),
            price: Some("18,50".into()),
            ..Default::default()
        })
        .unwrap();
        let (old, new) = (
            super::parse(&first, 200).unwrap(),
            super::parse(&next, 200).unwrap(),
        );
        assert_eq!(
            (new.title.as_str(), new.price.as_str()),
            ("Green lamp", "18.50")
        );
        assert_eq!(
            (&new.id, new.created_at, &new.image_url),
            (&old.id, 101, &old.image_url)
        );
        assert_eq!(new.delivery_cost, old.delivery_cost);
        assert_eq!(next.content, format!("A green lamp.\n\n![lamp]({photo})"));
        let has = |tag: &[&str]| next.tags.iter().any(|t| t.as_slice() == tag);
        assert!(has(&["price", "18.50", "EUR", "month"]) && has(&["something", "new"]));
        assert!(has(&["published_at", "50"]) && has(&["g", "ud9w"]) && has(&["status", "active"]));

        // Protected payment is added only when asked for, and once.
        let safe = |event| super::parse(event, 200).unwrap().escrow;
        let protect = |event| {
            let change = ListingChange {
                protect: true,
                ..Default::default()
            };
            let next = super::revise(event, change, 90).unwrap();
            next.sign_with_keys(&keys).unwrap()
        };
        let offered = protect(&first);
        assert_eq!((safe(&next), safe(&offered)), (None, Some(Offer::Goods)));
        let marks = |event: &nostr::Event| {
            let marks = event.tags.iter().map(|tag| tag.as_slice()[0].clone());
            marks.filter(|name| name == "iris-escrow").count()
        };
        assert_eq!((marks(&offered), marks(&protect(&offered))), (1, 1));

        // Another currency is the currency of both amounts.
        let sats = edit(ListingChange {
            currency: Some("sats".into()),
            delivery_cost: Some("5".into()),
            ..Default::default()
        })
        .unwrap();
        let sats = super::parse(&sats, 200).unwrap();
        let delivery = sats.delivery_cost.unwrap();
        assert_eq!(
            (sats.price.as_str(), sats.currency.as_str()),
            ("20", "SATS")
        );
        assert_eq!(
            (delivery.price.as_str(), delivery.currency.as_str()),
            ("5", "SATS")
        );
        let free = ListingChange {
            delivery_cost: Some("0".into()),
            price: Some(String::new()),
            ..Default::default()
        };
        let free = edit(free).unwrap();
        assert_eq!(
            super::parse(&free, 200)
                .unwrap()
                .delivery_cost
                .unwrap()
                .price,
            "0"
        );
        assert_eq!(
            (
                free.content,
                super::parse(&first, 200).unwrap().price.is_empty()
            ),
            (first.content.clone(), false)
        );
        assert!(
            edit(ListingChange {
                title: Some(" ".into()),
                ..Default::default()
            })
            .is_err()
        );
        assert!(
            edit(ListingChange {
                price: Some("1,200".into()),
                ..Default::default()
            })
            .is_err()
        );
    }
    #[test]
    fn listing_links_match_the_web_app() {
        let author = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
        let page = "https://market.iris.to/npub10xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqpkge6d";
        assert_eq!(
            super::link(&format!("{author}:oak table/ä")).unwrap(),
            format!("{page}/oak%20table%2F%C3%A4")
        );
        for id in [format!("38383:{author}:offer"), format!("{author}:..")] {
            let link = super::link(&id).unwrap();
            assert!(link.starts_with("https://market.iris.to/naddr1"), "{link}");
        }
        assert_eq!(super::link("preview"), None);
        assert_eq!(super::link(&format!("{author}:")), None);
    }
}
#[cfg(test)]
mod price_tests {
    #[test]
    fn prices_can_be_typed_with_a_comma() {
        for (typed, price) in [
            ("18,50", "18.50"),
            ("18.50", "18.50"),
            ("0,001", "0.001"),
            ("1 200", "1200"),
            ("1\u{a0}200,5", "1200.5"),
            ("", ""),
        ] {
            assert_eq!(super::typed_price(typed).unwrap(), price);
        }
        for unclear in ["1,200", "1,200.50", "1.200,50", "1,2,3"] {
            assert!(super::typed_price(unclear).is_err(), "{unclear}");
        }
    }

    #[test]
    fn a_price_or_delivery_cost_in_sats_has_no_decimals() {
        let of = |currency: &str, price: &str, delivery: &str| {
            let draft = serde_json::json!({"title":"Lamp","description":"","side":"offer","category":"home",
                "currency":currency,"price":price,"delivery_cost":delivery});
            super::validate(&serde_json::from_value(draft).unwrap())
                .map_err(|error| error.to_string())
        };
        for currency in ["SATS", "SAT", "TESTSAT"] {
            for (price, delivery) in [("12.50", ""), ("12", "0.5")] {
                assert!(of(currency, price, delivery).unwrap_err().contains("whole"));
            }
            of(currency, "12", "3").unwrap();
        }
        of("EUR", "12.50", "0.5").unwrap();
    }

    #[test]
    fn a_listing_with_part_of_a_sat_can_still_be_read_and_closed() {
        let keys = nostr::Keys::generate();
        let tag = |values: &[&str]| nostr::Tag::parse(values.iter().copied()).unwrap();
        let event = nostr::EventBuilder::new(nostr::Kind::from(30402), "Small")
            .tags([
                tag(&["d", "stock"]),
                tag(&["title", "Stock"]),
                tag(&["price", "0.00025922131213939887", "SATS"]),
            ])
            .sign_with_keys(&keys)
            .unwrap();
        let read = super::parse(&event, super::now()).unwrap();
        assert_eq!(read.price, "0.00025922131213939887");
        let draft = super::draft_from(&read);
        assert!(super::build(&keys, &draft, "stock", super::now(), false).is_err());
        super::build(&keys, &draft, "stock", super::now(), true).unwrap();
    }
}
#[cfg(test)]
mod photo_tests {
    use super::*;

    #[test]
    fn every_photo_is_kept_shown_once_and_survives_closing() {
        let keys = nostr::Keys::generate();
        let photo = |n: u8| format!("https://cdn.example/{n}.jpg");
        let mut draft = draft_from(&parse(&signed(&keys, vec![]), now()).unwrap());
        assert!(draft.image_url.is_none() && draft.photos.is_empty());
        draft.image_url = Some(photo(1));
        draft.photos = vec![photo(2), photo(3)];
        draft.delivery_cost = "4.50".into();
        let sold = parse(&build(&keys, &draft, "bike", now(), true).unwrap(), now()).unwrap();
        assert_eq!(draft_from(&sold).delivery_cost, "4.50");
        assert_eq!(sold.image_url, draft.image_url);
        assert_eq!(sold.photos, draft.photos);

        // The website writes its photos into the text as well. Bad and repeated ones are left out.
        let mut tags = vec![
            photo(1),
            photo(2),
            photo(1),
            "http://plain.example/x.jpg".into(),
        ];
        tags.extend((3..20).map(photo));
        let mut listing = parse(&signed(&keys, tags), now()).unwrap();
        assert_eq!(listing.photos.len(), MAX_PHOTOS - 1);
        assert_eq!(listing.photos[..2], [photo(2), photo(3)]);
        present_photos(
            &mut listing,
            &crate::image_proxy::ProxySigner::new(&crate::model::ImageProxySettings {
                enabled: false,
                ..Default::default()
            }),
        );
        assert_eq!(
            listing.description,
            "A bike.\n\n![elsewhere](https://other.example/a.jpg)"
        );
        draft.photos = (2..20).map(photo).collect();
        assert!(validate(&draft).is_err());
    }

    fn signed(keys: &nostr::Keys, photos: Vec<String>) -> Event {
        let mut tags = vec![vec!["d", "bike"], vec!["title", "Bike"], vec!["t", "home"]];
        tags.extend(photos.iter().map(|url| vec!["image", url.as_str()]));
        nostr::EventBuilder::new(
            Kind::from(30402),
            "A bike.\n\n![elsewhere](https://other.example/a.jpg)\n\n![one\\].jpg](https://cdn.example/1.jpg)\n\n![](https://cdn.example/2.jpg)",
        )
        .tags(tags.into_iter().map(|tag| nostr::Tag::parse(tag).unwrap()))
        .sign_with_keys(keys)
        .unwrap()
    }
}

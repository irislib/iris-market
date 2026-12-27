mod args;
mod escrow;
mod updates;

use anyhow::{Context, Result, bail};
use args::{Invocation, Mode};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    ffi::OsString,
    io::{self, BufRead, Read, Write},
    time::{Duration, Instant},
};

fn tools() -> Value {
    json!([
     {"name":"market_search","description":"Search this user's verified public marketplace listings. This does not publish or contact anyone.","inputSchema":{"type":"object","properties":{"query":{"type":"string"},"side":{"type":"string","enum":["all","offer","request"]}},"additionalProperties":false},"annotations":{"readOnlyHint":true}},
     {"name":"market_publish","description":"Publish an offer or request publicly and enable private enquiries. Confirm the exact listing with the user before calling.","inputSchema":{"type":"object","properties":{"draft":{"type":"object","properties":{"title":{"type":"string"},"description":{"type":"string"},"side":{"type":"string","enum":["offer","request"]},"price":{"type":"string"},"currency":{"type":"string"},"delivery_cost":{"type":"string","description":"What the seller charges to deliver an order, in the listing currency. 0 is free. Leave out to agree on it with each buyer"},"location":{"type":"string"},"category":{"type":"string"},"image_url":{"type":["string","null"]},"photos":{"type":"array","maxItems":7,"description":"More photo links, shown after image_url","items":{"type":"string"}},"escrow":{"oneOf":[{"type":"object","properties":{"trade":{"const":"goods"}},"required":["trade"],"additionalProperties":false},{"type":"object","properties":{"trade":{"const":"bitcoin_fiat"},"sats":{"type":"integer","minimum":1,"maximum":1_000_000_000_000u64},"method":{"enum":["cash","bank_transfer"]}},"required":["trade","sats","method"],"additionalProperties":false}]},"expires_at":{"type":"integer"}},"required":["title","description","side"]}},"required":["draft"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"openWorldHint":true}},
     {"name":"market_save","description":"Toggle a local bookmark for a listing.","inputSchema":{"type":"object","properties":{"id":{"type":"string"}},"required":["id"],"additionalProperties":false}},
     {"name":"market_contact","description":"Start a private ratcheted conversation with the verified listing author. Requires user authorisation to contact that person.","inputSchema":{"type":"object","properties":{"author":{"type":"string"},"listing_id":{"type":"string"}},"required":["author","listing_id"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"openWorldHint":true}},
     {"name":"market_send_message","description":"Send a private message in an existing conversation. Obtain user authorisation before contacting someone.","inputSchema":{"type":"object","properties":{"peer_id":{"type":"string"},"text":{"type":"string"}},"required":["peer_id","text"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"openWorldHint":true}},
     {"name":"market_orders","description":"Read this profile's private orders, including archived orders and delivery details. `nextStep` and `actions` say what this person does or waits for now. While `held` is true the protected payment is not confirmed: hand nothing over. Does not return the private inbox or wallet.","inputSchema":{"type":"object","properties":{},"additionalProperties":false},"annotations":{"readOnlyHint":true}},
     {"name":"market_request_order","description":"Save a private order request and queue encrypted delivery to the listing seller. Use when the user has chosen the listing and authorised the request. This does not pay for it.","inputSchema":{"type":"object","properties":{"listing_id":{"type":"string"},"quantity":{"type":"integer","minimum":1,"maximum":999,"default":1},"note":{"type":"string","maxLength":2000},"fulfillment":{"type":"string","enum":["merchant-delivery","pickup","buyer-courier"],"description":"How the buyer gets physical goods."},"deliver_to":{"type":"string","minLength":1,"maxLength":500,"description":"Delivery address for merchant-delivery. Only the seller sees it."},"pickup":{"type":"string","minLength":1,"maxLength":500,"description":"Where a ride or delivery starts. Only the driver or courier sees it."},"destination":{"type":"string","minLength":1,"maxLength":500,"description":"Where a ride or delivery goes. Needed with pickup."},"passengers":{"type":"integer","minimum":1,"maximum":99,"description":"How many people ride. Leave out for a parcel."}},"required":["listing_id"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"openWorldHint":true}},
     {"name":"market_update_order","description":"Save an authorised private order update: status, seller shipment route, assigned courier stop progress, or location:null to stop sharing. Updates queue encrypted delivery; native live location sending is unavailable.","inputSchema":{"type":"object","properties":{"order_id":{"type":"string"},"patch":{"type":"object","description":"Shared camelCase order patch: {status}, {shipment:{stops,trackingUrl?,eta?}}, {stopId,status}, or {location:null}."}},"required":["order_id","patch"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"openWorldHint":true}},
     {"name":"market_archive_order","description":"Archive or restore an order locally. Does not cancel it or notify anyone.","inputSchema":{"type":"object","properties":{"order_id":{"type":"string"},"archived":{"type":"boolean"}},"required":["order_id","archived"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"openWorldHint":false}}
    ])
}
fn validate_mcp_call(
    name: &str,
    raw_args: Option<&Value>,
) -> std::result::Result<(&'static str, Value), (i64, String)> {
    let invalid = |msg: &str| (-32602, msg.to_string());
    let empty = serde_json::Map::new();
    let args = match raw_args {
        None | Some(Value::Null) => &empty,
        Some(Value::Object(map)) => map,
        Some(_) => return Err(invalid("Tool arguments must be a JSON object")),
    };
    let only_keys = |map: &serde_json::Map<String, Value>, allowed: &[&str]| {
        if map.keys().any(|key| !allowed.contains(&key.as_str())) {
            Err(invalid("Unexpected argument for tool"))
        } else {
            Ok(())
        }
    };
    fn req_str<'a>(
        map: &'a serde_json::Map<String, Value>,
        key: &str,
    ) -> std::result::Result<&'a str, (i64, String)> {
        map.get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| (-32602, format!("Missing or invalid '{key}'")))
    }
    match name {
        "market_search" => {
            only_keys(args, &["query", "side"])?;
            let query = match args.get("query") {
                None => "",
                Some(v) => v.as_str().ok_or_else(|| invalid("Invalid 'query'"))?,
            };
            let side = match args.get("side") {
                None => "all",
                Some(v) => v
                    .as_str()
                    .filter(|s| matches!(*s, "all" | "offer" | "request"))
                    .ok_or_else(|| invalid("Invalid 'side'"))?,
            };
            Ok((
                "set_filter",
                json!({"type": "set_filter", "query": query, "side": side}),
            ))
        }
        "market_publish" => {
            only_keys(args, &["draft"])?;
            let draft = args
                .get("draft")
                .and_then(Value::as_object)
                .ok_or_else(|| invalid("Missing or invalid 'draft'"))?;
            only_keys(
                draft,
                &[
                    "title",
                    "description",
                    "side",
                    "price",
                    "currency",
                    "delivery_cost",
                    "location",
                    "category",
                    "image_url",
                    "photos",
                    "escrow",
                    "expires_at",
                ],
            )?;
            let _ = req_str(draft, "title")?;
            let _ = req_str(draft, "description")?;
            let side = req_str(draft, "side")?;
            if !matches!(side, "offer" | "request") {
                return Err(invalid("Invalid draft 'side'"));
            }
            if let Some(escrow) = draft.get("escrow") {
                let obj = escrow
                    .as_object()
                    .ok_or_else(|| invalid("Invalid draft 'escrow'"))?;
                match obj.get("trade").and_then(Value::as_str) {
                    Some("goods") => only_keys(obj, &["trade"])?,
                    Some("bitcoin_fiat") => only_keys(obj, &["trade", "sats", "method"])?,
                    _ => return Err(invalid("Invalid draft 'escrow'")),
                }
            }
            Ok((
                "publish",
                json!({"type": "publish", "draft": Value::Object(draft.clone())}),
            ))
        }
        "market_save" => {
            only_keys(args, &["id"])?;
            let id = req_str(args, "id")?;
            Ok(("save", json!({"type": "save", "id": id})))
        }
        "market_contact" => {
            only_keys(args, &["author", "listing_id"])?;
            let author = req_str(args, "author")?;
            let listing_id = req_str(args, "listing_id")?;
            Ok((
                "contact",
                json!({"type": "contact", "author": author, "listing_id": listing_id}),
            ))
        }
        "market_send_message" => {
            only_keys(args, &["peer_id", "text"])?;
            let peer_id = req_str(args, "peer_id")?;
            let text = req_str(args, "text")?;
            Ok((
                "send_message",
                json!({"type": "send_message", "peer_id": peer_id, "text": text}),
            ))
        }
        "market_orders" => {
            only_keys(args, &[])?;
            Ok(("orders", json!({"type": "orders"})))
        }
        "market_request_order" => {
            only_keys(
                args,
                &[
                    "listing_id",
                    "quantity",
                    "note",
                    "fulfillment",
                    "deliver_to",
                    "pickup",
                    "destination",
                    "passengers",
                ],
            )?;
            let listing_id = req_str(args, "listing_id")?;
            let quantity = match args.get("quantity") {
                None => 1,
                Some(v) => v
                    .as_u64()
                    .filter(|n| (1..=999).contains(n))
                    .ok_or_else(|| invalid("Choose a quantity between 1 and 999"))?,
            };
            let note = match args.get("note") {
                None => "",
                Some(v) => v
                    .as_str()
                    .filter(|s| s.chars().count() <= 2000)
                    .ok_or_else(|| invalid("Invalid order 'note'"))?,
            };
            let mut command = json!({"type": "request_order", "listing_id": listing_id, "quantity": quantity, "note": note});
            delivery_choice(args, &mut command).map_err(invalid)?;
            Ok(("request_order", command))
        }
        "market_update_order" => {
            only_keys(args, &["order_id", "patch"])?;
            let order_id = req_str(args, "order_id")?;
            let patch = args
                .get("patch")
                .and_then(Value::as_object)
                .ok_or_else(|| invalid("Missing or invalid 'patch'"))?;
            let valid_patch = (patch.len() == 1
                && (patch.contains_key("status")
                    || patch.contains_key("shipment")
                    || patch.get("location").is_some_and(Value::is_null)))
                || (patch.len() == 2
                    && patch.contains_key("stopId")
                    && patch.contains_key("status"));
            if !valid_patch {
                return Err(invalid(
                    "Use a status, shipment, stopId/status, or location:null order patch",
                ));
            }
            Ok((
                "update_order",
                json!({"type": "update_order", "order_id": order_id, "patch": Value::Object(patch.clone())}),
            ))
        }
        "market_archive_order" => {
            only_keys(args, &["order_id", "archived"])?;
            let order_id = req_str(args, "order_id")?;
            let archived = args
                .get("archived")
                .and_then(Value::as_bool)
                .ok_or_else(|| invalid("Missing or invalid 'archived'"))?;
            Ok((
                "archive_order",
                json!({"type": "archive_order", "order_id": order_id, "archived": archived}),
            ))
        }
        _ => Err(invalid("Unknown tool")),
    }
}

fn mcp(app: &iris_market_core::Market, request: Value) -> Option<Value> {
    let id = request.get("id")?.clone();
    let response = match request["method"].as_str().unwrap_or("") {
        "initialize" => Ok(
            json!({"protocolVersion":"2024-11-05","capabilities":{"tools":{"listChanged":false}},"serverInfo":{"name":"iris-market","version":env!("CARGO_PKG_VERSION")}}),
        ),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({"tools":tools()})),
        "tools/call" => {
            let tool_name = request["params"]["name"].as_str().unwrap_or("");
            match validate_mcp_call(tool_name, request["params"].get("arguments")) {
                Err(err) => Err(err),
                Ok((action, command)) => {
                    let before = if action == "request_order" {
                        snapshot(app).unwrap_or_default()
                    } else {
                        Value::Null
                    };
                    let response = if action == "orders" {
                        app.snapshot()
                    } else {
                        app.command(&command.to_string())
                    };
                    match response {
                        Ok(state) => {
                            // Search never exposes private inbox history to a listing-discovery tool.
                            let text = if action == "set_filter" {
                                let s: Value = serde_json::from_str(&state).unwrap_or_default();
                                json!({"listings":s["listings"],"status":s["status"]}).to_string()
                            } else if action == "orders" {
                                let s: Value = serde_json::from_str(&state).unwrap_or_default();
                                order_results(&s).to_string()
                            } else if action == "request_order" {
                                let s: Value = serde_json::from_str(&state).unwrap_or_default();
                                selected_order_result(
                                    &s,
                                    new_order(
                                        &before,
                                        &s,
                                        command["listing_id"].as_str().unwrap_or_default(),
                                    ),
                                )
                                .to_string()
                            } else if matches!(action, "update_order" | "archive_order") {
                                let s: Value = serde_json::from_str(&state).unwrap_or_default();
                                selected_order_result(
                                    &s,
                                    order(&s, command["order_id"].as_str().unwrap_or_default()),
                                )
                                .to_string()
                            } else {
                                let s: Value = serde_json::from_str(&state).unwrap_or_default();
                                json!({"status":s["status"],"error":s["error"]}).to_string()
                            };
                            Ok(json!({"content":[{"type":"text","text":text}],"isError":false}))
                        }
                        Err(e) => Ok(
                            json!({"content":[{"type":"text","text":e.to_string()}],"isError":true}),
                        ),
                    }
                }
            }
        }
        _ => Err((-32601, "Method not found".into())),
    };
    Some(match response {
        Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
        Err((code, message)) => {
            json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
        }
    })
}
const MAX_INPUT: usize = 32768;

fn read_input(reader: impl Read) -> Result<String> {
    let mut bytes = Vec::new();
    reader
        .take((MAX_INPUT + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_INPUT {
        bail!("Input is too large");
    }
    String::from_utf8(bytes).context("Input must be UTF-8 text")
}

fn input(source: &str, file: bool, stdin: &mut impl Read) -> Result<String> {
    if source == "-" {
        read_input(stdin)
    } else if file {
        read_input(std::fs::File::open(source).context("Could not read input file")?)
    } else {
        Ok(source.into())
    }
}

fn action(mode: &Mode, stdin: &mut impl Read) -> Result<Option<Value>> {
    Ok(Some(match mode {
        Mode::Settings {
            policy: Some(policy),
            ..
        } => json!({"type":"set_chat_retention","policy":policy}),
        Mode::Timer {
            peer,
            set: Some(seconds),
        } => json!({"type":"set_chat_timer","peer_id":peer,"seconds":seconds}),
        Mode::Devices {
            answer: Some((device, share)),
        } => json!({"type":"share_history","device":device,"share":share}),
        Mode::Profile { author } => json!({"type":"load_profile","author":author}),
        Mode::Search { query, side } => json!({"type":"set_filter","query":query,"side":side}),
        Mode::Publish { source } => {
            let mut draft: iris_market_core::model::Draft =
                serde_json::from_str(&input(source, true, stdin)?)
                    .map_err(|_| anyhow::anyhow!("Invalid draft JSON"))?;
            draft.price = iris_market_core::listing::typed_price(&draft.price)?;
            draft.delivery_cost = iris_market_core::listing::typed_price(&draft.delivery_cost)?;
            iris_market_core::listing::validate(&draft)?;
            json!({"type":"publish","draft":draft})
        }
        Mode::Save { id } => json!({"type":"save","id":id}),
        Mode::Edit { id, source } => {
            let change: iris_market_core::model::ListingChange =
                serde_json::from_str(&input(source, true, stdin)?)
                    .map_err(|_| anyhow::anyhow!("Invalid changes JSON"))?;
            let mut request = json!({"type":"edit","id":id});
            for (name, value) in serde_json::to_value(change)?
                .as_object()
                .into_iter()
                .flatten()
            {
                request[name] = value.clone();
            }
            request
        }
        Mode::Close { id } => json!({"type":"close","id":id}),
        Mode::Contact { id, author } => json!({"type":"contact","author":author,"listing_id":id}),
        Mode::Invite => json!({"type":"create_invite"}),
        Mode::Accept { source } => {
            let invite = input(source, true, stdin)?;
            if invite.trim().is_empty() {
                bail!("Invitation is empty");
            }
            json!({"type":"accept_invite","invite":invite.trim()})
        }
        Mode::Send { peer, text } => {
            let text = input(text, false, stdin)?;
            if text.trim().is_empty() || text.len() > 8192 {
                bail!("Message needs 1 to 8192 bytes of text");
            }
            json!({"type":"send_message","peer_id":peer,"text":text})
        }
        Mode::OrderRequest { id, source } => {
            let options: Value = if let Some(source) = source {
                serde_json::from_str(&input(source, true, stdin)?)
                    .map_err(|_| anyhow::anyhow!("Invalid order request JSON"))?
            } else {
                json!({})
            };
            let object = options
                .as_object()
                .context("Order request must be a JSON object")?;
            if object.keys().any(|key| {
                ![
                    "quantity",
                    "note",
                    "fulfillment",
                    "deliver_to",
                    "pickup",
                    "destination",
                    "passengers",
                ]
                .contains(&key.as_str())
            }) {
                bail!(
                    "Order request accepts quantity, note, fulfillment and deliver_to, or pickup, destination and passengers for a ride or delivery"
                );
            }
            let quantity = match object.get("quantity") {
                None => 1,
                Some(value) => value
                    .as_u64()
                    .filter(|v| (1..=999).contains(v))
                    .context("Choose a quantity between 1 and 999")?,
            };
            let note = match object.get("note") {
                None => "",
                Some(value) => value.as_str().context("Order note must be text")?,
            };
            if note.chars().count() > 2000 {
                bail!("Order note must be up to 2000 characters");
            }
            let mut command =
                json!({"type":"request_order","listing_id":id,"quantity":quantity,"note":note});
            delivery_choice(object, &mut command).map_err(anyhow::Error::msg)?;
            command
        }
        Mode::OrderUpdate { id, source } => {
            let patch: Value = serde_json::from_str(&input(source, true, stdin)?)
                .map_err(|_| anyhow::anyhow!("Invalid order update JSON"))?;
            let object = patch
                .as_object()
                .context("Order update must be a JSON object")?;
            let single = object.len() == 1
                && object
                    .keys()
                    .any(|key| ["status", "shipment", "location"].contains(&key.as_str()));
            let stop =
                object.len() == 2 && object.contains_key("stopId") && object.contains_key("status");
            if !single && !stop {
                bail!("Use a status, shipment, stopId/status, or location order update");
            }
            json!({"type":"update_order","order_id":id,"patch":patch})
        }
        Mode::OrderArchive { id, archived } => {
            json!({"type":"archive_order","order_id":id,"archived":archived})
        }
        Mode::Command { request } => {
            let value: Value = serde_json::from_str(&input(request, false, stdin)?)
                .map_err(|_| anyhow::anyhow!("Invalid action JSON"))?;
            serde_json::from_value::<iris_market_core::model::Command>(value.clone())
                .map_err(|_| anyhow::anyhow!("Invalid action JSON"))?;
            value
        }
        _ => return Ok(None),
    }))
}

fn snapshot(app: &iris_market_core::Market) -> Result<Value> {
    Ok(serde_json::from_str(&app.snapshot()?)?)
}

fn rows<'a>(state: &'a Value, key: &str) -> &'a [Value] {
    state[key].as_array().map(Vec::as_slice).unwrap_or_default()
}

fn listing<'a>(state: &'a Value, id: &str) -> Option<&'a Value> {
    rows(state, "listings").iter().find(|row| row["id"] == id)
}

fn last_message<'a>(state: &'a Value, peer: &str) -> Option<&'a Value> {
    let conversation = rows(state, "conversations")
        .iter()
        .find(|row| row["id"] == peer)?;
    rows(conversation, "messages")
        .iter()
        .rev()
        .find(|row| row["mine"] == true)
}

fn published_listing<'a>(before: &Value, after: &'a Value) -> Option<&'a Value> {
    rows(after, "listings").iter().find(|row| {
        row["mine"] == true
            && !rows(before, "listings")
                .iter()
                .any(|old| old["id"] == row["id"])
    })
}

fn public_results(state: &Value) -> Value {
    json!({"listings":state["listings"],"status":state["status"],"error":state["error"]})
}

/// How the buyer gets the goods, and the address only the seller sees.
fn delivery_choice(
    args: &serde_json::Map<String, Value>,
    command: &mut Value,
) -> std::result::Result<(), &'static str> {
    let how = match args.get("fulfillment") {
        None => None,
        Some(value) => Some(
            value
                .as_str()
                .filter(|v| ["merchant-delivery", "pickup", "buyer-courier"].contains(v))
                .ok_or("Choose merchant-delivery, pickup or buyer-courier")?,
        ),
    };
    if let Some(value) = args.get("deliver_to") {
        let address = value
            .as_str()
            .map(str::trim)
            .filter(|v| !v.is_empty() && v.chars().count() <= 500)
            .ok_or("Enter a delivery address of up to 500 characters")?;
        if how.is_some_and(|how| how != "merchant-delivery") {
            return Err("Only an order the seller delivers has a delivery address");
        }
        command["fulfillment"] = "merchant-delivery".into();
        command["deliver_to"] = json!({"label": "Delivery", "address": address});
    } else if let Some(how) = how {
        command["fulfillment"] = how.into();
    }
    trip(args, command)
}
/// Where a ride or delivery goes, and how many people ride.
fn trip(
    args: &serde_json::Map<String, Value>,
    command: &mut Value,
) -> std::result::Result<(), &'static str> {
    let place = |name: &str, label: &str| {
        args.get(name)
            .map(|value| {
                value
                    .as_str()
                    .map(str::trim)
                    .filter(|v| !v.is_empty() && v.chars().count() <= 500)
                    .map(|address| json!({"label": label, "address": address}))
                    .ok_or("Enter a pickup and a destination of up to 500 characters")
            })
            .transpose()
    };
    match (
        place("pickup", "Pickup")?,
        place("destination", "Destination")?,
    ) {
        (Some(pickup), Some(destination)) => {
            if !command["fulfillment"].is_null() {
                return Err(
                    "A ride or delivery has a pickup and a destination, not a way to get goods",
                );
            }
            command["delivery_request"] = json!({"pickup": pickup, "destination": destination});
        }
        (None, None) => {}
        _ => return Err("A ride or delivery needs both a pickup and a destination"),
    }
    if let Some(value) = args.get("passengers") {
        let count = value
            .as_u64()
            .filter(|n| (1..=99).contains(n))
            .ok_or("Choose between 1 and 99 people")?;
        if command["delivery_request"].is_null() {
            return Err("People ride from a pickup to a destination");
        }
        command["delivery_request"]["passengers"] = count.into();
    }
    Ok(())
}
fn order<'a>(state: &'a Value, id: &str) -> Option<&'a Value> {
    rows(state, "orders").iter().find(|row| row["id"] == id)
}
fn new_order<'a>(before: &Value, after: &'a Value, listing_id: &str) -> Option<&'a Value> {
    rows(after, "orders").iter().find(|row| {
        row["buyer"] == after["public_key"]
            && row["items"][0]["id"] == listing_id
            && !rows(before, "orders")
                .iter()
                .any(|old| old["id"] == row["id"])
    })
}
fn order_results(state: &Value) -> Value {
    json!({"orders":state["orders"],"live_location_supported":state["live_location_supported"],"status":state["status"],"error":state["error"]})
}
fn selected_order_result(state: &Value, order: Option<&Value>) -> Value {
    json!({"order":order,"live_location_supported":state["live_location_supported"],"status":state["status"],"error":state["error"],"note":"queued means saved locally; sent means relay acknowledgement, not recipient receipt or payment. Pending updates resume when this profile is opened."})
}

fn thread<'a>(state: &'a Value, peer: &str) -> Option<&'a Value> {
    state["conversations"]
        .as_array()?
        .iter()
        .find(|c| c["id"] == peer)
}

fn result(mode: &Mode, before: &Value, state: &Value) -> Value {
    let mut output = json!({"status":state["status"],"error":state["error"]});
    match mode {
        Mode::Notice { .. }
        | Mode::Reviews { .. }
        | Mode::WriteReview { .. }
        | Mode::SaveFile { .. }
        | Mode::Listing { .. } => unreachable!("These operations return their own result"),
        Mode::PrivateMatches => return state["private_matching"].clone(),
        Mode::Settings { retention_only, .. } => {
            return if *retention_only {
                state["chat_retention"].clone()
            } else {
                json!({"settings":state["settings"],"retention":state["chat_retention"]})
            };
        }
        Mode::Timer { peer, .. } => {
            return json!({"peer":peer,"seconds":thread(state,peer).map(|c|&c["timer_seconds"]),"local_retention":state["chat_retention"]});
        }
        Mode::Inbox { peer } => {
            return peer.as_ref().map_or_else(
                || state["conversations"].clone(),
                |peer| thread(state, peer).cloned().unwrap_or(Value::Null),
            );
        }
        Mode::Devices { .. } => {
            output["other_devices"] = state["other_devices"].clone();
            output["history"] = state["device_history"].clone();
        }
        Mode::Saved => return state["saved_listings"].clone(),
        Mode::Profile { .. } => {
            return json!({"profile":state["profile"],"products":state["profile_listings"]});
        }
        Mode::Preview | Mode::Snapshot | Mode::Command { .. } => return state.clone(),
        Mode::Search { .. } => return public_results(state),
        Mode::Publish { .. } => {
            let listing = published_listing(before, state);
            output["link"] = json!(
                listing
                    .and_then(|row| row["id"].as_str())
                    .and_then(iris_market_core::listing::link)
            );
            output["listing"] = listing.cloned().unwrap_or(Value::Null);
        }
        Mode::Save { id } => {
            output["id"] = json!(id);
            output["saved"] = listing(state, id)
                .map(|l| l["saved"].clone())
                .unwrap_or(Value::Null);
        }
        Mode::Edit { id, .. } => {
            output["id"] = json!(id);
            output["listing"] = listing(state, id).cloned().unwrap_or(Value::Null);
            output["delivery"] = json!("unconfirmed");
        }
        Mode::Close { id } => {
            output["id"] = json!(id);
            output["stored"] = json!(true);
            output["delivery"] = json!("unconfirmed");
            output["note"] = json!(
                "Closing revision is stored locally. This response cannot confirm its relay acknowledgement; queued work resumes when this profile is opened."
            );
        }
        Mode::Contact { author, .. } => {
            output["peer_id"] = json!(author);
            output["delivery"] = json!("unconfirmed");
            output["note"] = json!(
                "Conversation is stored locally. Invitation delivery is not confirmed by this response."
            );
        }
        Mode::Invite => {
            output["invite"] = state["invite"].clone();
        }
        Mode::Accept { .. } => {
            let peers: Vec<&Value> = rows(state, "conversations")
                .iter()
                .filter(|row| {
                    !rows(before, "conversations")
                        .iter()
                        .any(|old| old["id"] == row["id"])
                })
                .map(|row| &row["id"])
                .collect();
            output["peer_ids"] = json!(peers);
            output["delivery"] = json!("unconfirmed");
            output["note"] = json!(
                "Invitation accepted locally. Response delivery is not confirmed by this output."
            );
        }
        Mode::Send { peer, .. } => {
            output["peer_id"] = json!(peer);
            if let Some(message) = last_message(state, peer) {
                output["message_id"] = message["id"].clone();
                output["delivery"] = message["delivery"].clone();
            }
            output["note"] = json!(
                "sent means relay acknowledgement, not recipient receipt. Pending work resumes when this profile is opened."
            );
        }
        Mode::Orders => return order_results(state),
        Mode::OrderRequest { id, .. } => {
            return selected_order_result(state, new_order(before, state, id));
        }
        Mode::OrderUpdate { id, .. } | Mode::OrderArchive { id, .. } => {
            return selected_order_result(state, order(state, id));
        }
        Mode::FriendPosts | Mode::Serve | Mode::Mcp => {}
    }
    output
}

fn sleep_remaining(deadline: Instant) {
    if let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        std::thread::sleep(remaining.min(Duration::from_millis(100)));
    }
}

fn wait_for_listing(app: &iris_market_core::Market, id: &str, deadline: Instant) -> Result<Value> {
    loop {
        if let Ok(raw) = app.trade_listing(id, false) {
            let row: Value = serde_json::from_str(&raw)?;
            anyhow::ensure!(
                row["status"] == "active"
                    && row["expires_at"]
                        .as_u64()
                        .is_none_or(|t| t > iris_market_core::listing::now()),
                "Listing is no longer available"
            );
            return Ok(row);
        }
        if Instant::now() >= deadline {
            bail!("Listing is not in local inventory; retry search with a longer --wait");
        }
        sleep_remaining(deadline);
    }
}

fn wait_after(
    app: &iris_market_core::Market,
    mode: &Mode,
    before: &Value,
    deadline: Instant,
) -> Result<Value> {
    let mut state = snapshot(app)?;
    let mut last_revision = state["revision"].as_u64();
    loop {
        let confirmed = match mode {
            Mode::Publish { .. } => {
                published_listing(before, &state).is_some_and(|row| row["delivery"] == "published")
            }
            Mode::Send { peer, .. } => {
                last_message(&state, peer).is_some_and(|row| row["delivery"] == "sent")
            }
            Mode::OrderRequest { id, .. } => {
                new_order(before, &state, id).is_some_and(|row| row["sync"] == "sent")
            }
            Mode::OrderUpdate { id, .. } => {
                order(&state, id).is_some_and(|row| row["sync"] == "sent")
            }
            _ => false,
        };
        if confirmed || Instant::now() >= deadline {
            return Ok(state);
        }
        sleep_remaining(deadline);
        if let Some(rev) = last_revision {
            if let Some(raw) = app.snapshot_if_changed(rev)? {
                state = serde_json::from_str(&raw)?;
                last_revision = state["revision"].as_u64();
            }
        } else {
            state = snapshot(app)?;
            last_revision = state["revision"].as_u64();
        }
    }
}

fn frame(reader: &mut impl BufRead) -> Result<Option<String>> {
    let mut bytes = Vec::new();
    reader
        .take((MAX_INPUT + 2) as u64)
        .read_until(b'\n', &mut bytes)?;
    if bytes.is_empty() {
        return Ok(None);
    }
    if bytes.last() == Some(&b'\n') {
        bytes.pop();
    }
    if bytes.last() == Some(&b'\r') {
        bytes.pop();
    }
    if bytes.len() > MAX_INPUT {
        bail!("Request is too large");
    }
    Ok(Some(
        String::from_utf8(bytes).context("Request must be UTF-8")?,
    ))
}

fn run_io<R: BufRead, W: Write>(
    invocation: Invocation,
    env: &HashMap<String, OsString>,
    stdin: &mut R,
    stdout: &mut W,
) -> Result<()> {
    let (dir, mode, wait) = match invocation {
        Invocation::Help => {
            writeln!(stdout, "{}", args::HELP)?;
            return Ok(());
        }
        Invocation::Tools => {
            writeln!(stdout, "{}", tools())?;
            return Ok(());
        }
        Invocation::Escrow(command) => return escrow::run(command),
        Invocation::Update(command) => return updates::run(command),
        Invocation::Profile { dir, mode, wait } => (dir, mode, wait),
    };
    let env_str =
        |key: &str| -> Option<String> { env.get(key).and_then(|v| v.to_str().map(str::to_owned)) };
    // Validate and bound input before opening a profile or connecting to relays.
    let review_input = if let Mode::WriteReview { source, .. } = &mode {
        let draft: Value = serde_json::from_str(&input(source, true, stdin)?)
            .map_err(|_| anyhow::anyhow!("Invalid review JSON"))?;
        let rating = draft["rating"]
            .as_u64()
            .filter(|r| (1..=5).contains(r))
            .context("Choose a rating from 1 to 5")?;
        let body = draft["body"]
            .as_str()
            .filter(|s| s.chars().count() <= 3000)
            .context("Choose a review of up to 3000 characters")?;
        Some((rating as u8, body.to_owned()))
    } else {
        None
    };
    let request = action(&mode, stdin)?;
    let demo = mode == Mode::Preview;
    let secret = if demo {
        iris_market_core::generate_secret_key()
    } else {
        profile_key(
            env_str("IRIS_MARKET_SECRET_KEY")
                .context("Set IRIS_MARKET_SECRET_KEY using secure credential storage")?,
        )?
    };
    let app = if !demo
        && (env.contains_key("IRIS_MARKET_OWNER_PUBKEY")
            || env.contains_key("IRIS_MARKET_PRIVATE_DIR"))
    {
        let device = nostr::Keys::parse(&secret)?;
        let owner = env_str("IRIS_MARKET_OWNER_PUBKEY")
            .as_deref()
            .map(nostr::PublicKey::parse)
            .transpose()?
            .unwrap_or(device.public_key());
        let private = env
            .get("IRIS_MARKET_PRIVATE_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| dir.clone());
        anyhow::ensure!(
            private.join("private-messages/messages.sqlite3").is_file(),
            "Select the existing native profile’s private store"
        );
        iris_market_core::Market::open_identity_private(
            &dir,
            &private,
            owner,
            (owner == device.public_key()).then(|| device.clone()),
            device,
            None,
            false,
        )?
    } else {
        iris_market_core::Market::open(&dir, &secret, demo)?
    };
    let deadline = Instant::now() + Duration::from_secs(wait);
    if let Mode::Listing { id } = &mode {
        writeln!(stdout, "{}", wait_for_listing(&app, id, deadline)?)?;
    } else if let (Mode::WriteReview { target, .. }, Some((rating, body))) = (&mode, review_input) {
        writeln!(
            stdout,
            "{}",
            app.publish_review(target.clone(), rating, body)?
        )?;
    } else if let Mode::SaveFile { nhash, path } = &mode {
        let bytes = app.open_private_file(nhash)?;
        // Never writes over something that is already there.
        std::fs::File::create_new(path)
            .and_then(|mut file| file.write_all(&bytes))
            .context("Could not save the file. Choose a new file name")?;
        writeln!(stdout, "{}", json!({"saved":path,"size":bytes.len()}))?;
    } else if let Mode::Reviews { target, product } = &mode {
        writeln!(
            stdout,
            "{}",
            app.reviews(target.clone(), *product, wait > 0)?
        )?;
    } else if let Mode::Notice { id, send } = &mode {
        wait_for_listing(&app, id, deadline)?;
        let mut status = if *send {
            app.merchant_notice(id, true)?
        } else {
            app.merchant_notice(id, false)?
        };
        while status == "queued" && Instant::now() < deadline {
            sleep_remaining(deadline);
            status = app.merchant_notice(id, false)?;
        }
        writeln!(stdout, "{}", json!({"status":status}))?;
    } else if mode == Mode::FriendPosts {
        std::thread::sleep(Duration::from_secs(wait));
        writeln!(stdout, "{}", app.friend_posts()?)?;
    } else if matches!(mode, Mode::Serve | Mode::Mcp) {
        while let Some(line) = frame(stdin)? {
            if mode == Mode::Mcp {
                match serde_json::from_str(&line) {
                    Ok(request) => {
                        if let Some(reply) = mcp(&app, request) {
                            writeln!(stdout, "{reply}")?;
                        }
                    }
                    Err(_) => writeln!(
                        stdout,
                        "{}",
                        json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}})
                    )?,
                }
            } else {
                let reply = match app.command(&line) {
                    Ok(state) => state,
                    Err(e) => json!({"error":e.to_string()}).to_string(),
                };
                writeln!(stdout, "{reply}")?;
            }
            stdout.flush()?;
        }
    } else {
        if let Mode::Save { id }
        | Mode::Close { id }
        | Mode::Edit { id, .. }
        | Mode::Contact { id, .. }
        | Mode::OrderRequest { id, .. } = &mode
        {
            wait_for_listing(&app, id, deadline)?;
        }
        let before = snapshot(&app)?;
        if let Some(request) = request {
            app.command(&request.to_string())?;
        }
        let state = if demo
            || matches!(
                mode,
                Mode::Invite
                    | Mode::Save { .. }
                    | Mode::OrderArchive { .. }
                    | Mode::Settings { .. }
                    | Mode::Saved
                    | Mode::Timer { .. }
            ) {
            snapshot(&app)?
        } else {
            wait_after(&app, &mode, &before, deadline)?
        };
        writeln!(stdout, "{}", result(&mode, &before, &state))?;
    }
    app.shutdown();
    Ok(())
}

/// Runs a CLI command with explicit args, environment, stdin, and stdout.
/// The key of the profile, from its backup key or its twelve words.
fn profile_key(secret: String) -> Result<String> {
    use iris_market_core::recovery::{looks_like_words, profile_secret, read};
    if looks_like_words(&secret) {
        return profile_secret(&read(&secret)?);
    }
    Ok(secret)
}

pub fn run_with_io<I, S, R, W>(
    args: I,
    env: &HashMap<String, OsString>,
    stdin: &mut R,
    stdout: &mut W,
) -> Result<()>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
    R: BufRead,
    W: Write,
{
    let invocation = args::parse(args.into_iter().map(Into::into))?;
    run_io(invocation, env, stdin, stdout)
}

pub fn run_process() -> std::process::ExitCode {
    let env: HashMap<String, OsString> = std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v)))
        .collect();
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut stdin = stdin.lock();
    let mut stdout = stdout.lock();
    match run_with_io(std::env::args().skip(1), &env, &mut stdin, &mut stdout) {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{}", json!({"error":error.to_string()}));
            std::process::ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_profile_opens_with_its_backup_key_or_its_words() {
        let words =
            "leader monkey parrot ring guide accident before fence cannon height naive bean";
        let key = "7f7ff03d123792d6ac594bfa67bf6d0c0ab55b6b1fdb6249303fe861f1ccba9a";
        assert_eq!(profile_key(words.into()).unwrap(), key);
        assert_eq!(profile_key(key.into()).unwrap(), key);
        let wrong = profile_key(words.replace("monkey", "monky")).unwrap_err();
        assert!(wrong.to_string().contains("monky"), "{wrong}");
    }
    #[test]
    fn discovery_and_notifications_do_not_require_side_effects() {
        assert_eq!(tools().as_array().unwrap().len(), 9);
        assert!(tools()[0]["annotations"]["readOnlyHint"].as_bool().unwrap());
    }
    #[test]
    fn listing_search_projection_never_contains_private_state() {
        let state = json!({"listings":[{"title":"Chair"}],"status":"Connected","error":null,"conversations":[{"text":"private"}],"invite":"secret-capability","settings":{"ai":{"interests":"private interests"}}});
        let output = result(
            &Mode::Search {
                query: "".into(),
                side: "all".into(),
            },
            &json!({}),
            &state,
        );
        assert_eq!(output.as_object().unwrap().len(), 3);
        assert_eq!(output["listings"][0]["title"], "Chair");
        assert!(!output.to_string().contains("private"));
        assert!(!output.to_string().contains("capability"));
    }
    #[test]
    fn send_projection_reports_pending_without_disclosing_message_text() {
        let state = json!({"status":"Offline","conversations":[{"id":"peer","messages":[{"id":"m","mine":true,"text":"private text","delivery":"pending"}]}]});
        let output = result(
            &Mode::Send {
                peer: "peer".into(),
                text: "-".into(),
            },
            &json!({}),
            &state,
        );
        assert_eq!(output["delivery"], "pending");
        assert_eq!(output["message_id"], "m");
        assert!(!output.to_string().contains("private text"));
    }
    #[test]
    fn stdin_is_bounded_and_private_message_whitespace_is_preserved() {
        assert!(read_input(&vec![b'x'; MAX_INPUT + 1][..]).is_err());
        let mut text = &b"A private message\n"[..];
        let request = action(
            &Mode::Send {
                peer: "a".repeat(64),
                text: "-".into(),
            },
            &mut text,
        )
        .unwrap()
        .unwrap();
        assert_eq!(request["text"], "A private message\n");
        assert!(
            action(
                &Mode::Send {
                    peer: "a".repeat(64),
                    text: "-".into()
                },
                &mut &b"   "[..]
            )
            .is_err()
        );
        assert!(frame(&mut &vec![b'x'; MAX_INPUT + 1][..]).is_err());
    }
    #[test]
    fn publish_validates_before_opening_any_profile() {
        let good = br#"{"title":"Chair","description":"Oak","side":"offer"}"#;
        let request = action(&Mode::Publish { source: "-".into() }, &mut &good[..])
            .unwrap()
            .unwrap();
        assert_eq!(request["draft"]["currency"], "EUR");
        assert!(action(&Mode::Publish { source: "-".into() }, &mut &b"{}"[..]).is_err());
        assert!(
            action(
                &Mode::Publish { source: "-".into() },
                &mut &b"private invalid input"[..]
            )
            .unwrap_err()
            .to_string()
                == "Invalid draft JSON"
        );
    }
    #[test]
    fn order_input_is_bounded_validated_and_uses_core_commands() {
        let request = action(
            &Mode::OrderRequest {
                id: "listing".into(),
                source: None,
            },
            &mut &b""[..],
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            request,
            json!({"type":"request_order","listing_id":"listing","quantity":1,"note":""})
        );
        let request = action(
            &Mode::OrderRequest {
                id: "listing".into(),
                source: Some("-".into()),
            },
            &mut &br#"{"quantity":2,"note":"Ring once"}"#[..],
        )
        .unwrap()
        .unwrap();
        assert_eq!(request["quantity"], 2);
        assert_eq!(request["note"], "Ring once");
        let request = action(
            &Mode::OrderRequest {
                id: "listing".into(),
                source: Some("-".into()),
            },
            &mut &br#"{"deliver_to":" Home street 1 "}"#[..],
        )
        .unwrap()
        .unwrap();
        assert_eq!(request["fulfillment"], "merchant-delivery");
        assert_eq!(request["deliver_to"]["address"], "Home street 1");
        let request = action(
            &Mode::OrderRequest {
                id: "listing".into(),
                source: Some("-".into()),
            },
            &mut &br#"{"pickup":"Station","destination":"Hotel","passengers":3}"#[..],
        )
        .unwrap()
        .unwrap();
        assert_eq!(request["quantity"], 1);
        assert_eq!(
            request["delivery_request"],
            json!({"pickup":{"label":"Pickup","address":"Station"},"destination":{"label":"Destination","address":"Hotel"},"passengers":3})
        );
        for input in [
            r#"{"fulfillment":"drone"}"#,
            r#"{"fulfillment":"pickup","deliver_to":"Home street 1"}"#,
            r#"{"deliver_to":" "}"#,
            r#"{"pickup":"Station"}"#,
            r#"{"passengers":2}"#,
            r#"{"pickup":"Station","destination":"Hotel","passengers":0}"#,
            r#"{"pickup":"Station","destination":"Hotel","fulfillment":"pickup"}"#,
            r#"{"quantity":0}"#,
            r#"{"quantity":1000}"#,
            r#"{"quantity":1.5}"#,
            r#"{"unknown":"secret"}"#,
            r#"{"note":9}"#,
        ] {
            assert!(
                action(
                    &Mode::OrderRequest {
                        id: "listing".into(),
                        source: Some("-".into())
                    },
                    &mut input.as_bytes()
                )
                .is_err()
            );
        }
        let patch = action(
            &Mode::OrderUpdate {
                id: "order".into(),
                source: "-".into(),
            },
            &mut &br#"{"stopId":"pickup","status":"arrived"}"#[..],
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            patch,
            json!({"type":"update_order","order_id":"order","patch":{"stopId":"pickup","status":"arrived"}})
        );
        assert!(
            action(
                &Mode::OrderUpdate {
                    id: "order".into(),
                    source: "-".into()
                },
                &mut &br#"{"status":"accepted","shipment":{"stops":[]}}"#[..]
            )
            .is_err()
        );
    }
    #[test]
    fn order_projections_never_include_inbox_or_unrelated_orders() {
        let state = json!({"public_key":"buyer","orders":[{"id":"unrelated","buyer":"other","items":[{"id":"listing"}]},{"id":"requested","buyer":"buyer","items":[{"id":"listing"}],"sync":"queued"}],"live_location_supported":false,"status":"Offline","conversations":[{"text":"private inbox","cashu":{"token":"bearer-token"}}],"invite":"private-invite"});
        let output = result(
            &Mode::OrderRequest {
                id: "listing".into(),
                source: None,
            },
            &json!({"orders":[]}),
            &state,
        );
        assert_eq!(output["order"]["id"], "requested");
        assert_eq!(output["order"]["sync"], "queued");
        assert!(!output.to_string().contains("unrelated"));
        assert!(!output.to_string().contains("bearer-token"));
        assert!(!output.to_string().contains("private-invite"));
        let output = result(&Mode::Orders, &Value::Null, &state);
        assert_eq!(output["orders"].as_array().unwrap().len(), 2);
        assert!(!output.to_string().contains("private inbox"));
        assert_eq!(
            tools()
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == "market_orders")
                .unwrap()["annotations"]["readOnlyHint"],
            true
        );
    }
    #[test]
    fn mcp_enforces_declared_tool_schemas_and_patch_allowlists() {
        // Allowed valid calls pass.
        assert!(
            validate_mcp_call(
                "market_search",
                Some(&json!({"query": "bike", "side": "offer"}))
            )
            .is_ok()
        );
        assert!(
            validate_mcp_call(
                "market_contact",
                Some(&json!({"author": "abc", "listing_id": "abc:bike"}))
            )
            .is_ok()
        );
        assert!(
            validate_mcp_call(
                "market_update_order",
                Some(&json!({"order_id": "o1", "patch": {"status": "accepted"}}))
            )
            .is_ok()
        );
        assert!(
            validate_mcp_call(
                "market_update_order",
                Some(&json!({"order_id": "o1", "patch": {"location": null}}))
            )
            .is_ok()
        );
        // Undeclared / dangerous arguments are rejected with -32602.
        for (tool, args) in [
            (
                "market_update_order",
                json!({"order_id": "o1", "patch": {"payment": {"mint": "https://evil.test", "amount": "1", "unit": "sat", "status": "received"}}}),
            ),
            (
                "market_update_order",
                json!({"order_id": "o1", "patch": {"pickupAuthorization": {"courierPubkey": "a", "reference": "r"}}}),
            ),
            (
                "market_update_order",
                json!({"order_id": "o1", "patch": {"location": {"stopId": "s", "coordinates": [0, 0]}}}),
            ),
            ("market_contact", json!({"author": "abc"})),
            (
                "market_contact",
                json!({"author": "abc", "listing_id": "   "}),
            ),
            (
                "market_search",
                json!({"query": "bike", "show_all_results": true}),
            ),
            (
                "market_search",
                json!({"query": "bike", "network_only": false}),
            ),
            ("market_search", json!({"query": "bike", "ai_search": true})),
            (
                "market_request_order",
                json!({"listing_id": "abc:bike", "consume_basket": true}),
            ),
            (
                "market_request_order",
                json!({"listing_id": "abc:bike", "escrow_provider": "evil"}),
            ),
            (
                "market_send_message",
                json!({"peer_id": "abc", "text": "hi", "context": {"order_id": "o1"}}),
            ),
            (
                "market_publish",
                json!({"draft": {"title": "Bike", "description": "Good", "side": "offer", "tags": ["spam"]}}),
            ),
            ("market_orders", json!({"extra": true})),
        ] {
            let err = validate_mcp_call(tool, Some(&args)).unwrap_err();
            assert_eq!(err.0, -32602, "expected -32602 for {tool} with {args}");
        }
    }
}

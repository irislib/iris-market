use anyhow::{Result, bail};
use iris_market_core::messaging::Retention;
use std::path::PathBuf;

pub const HELP: &str = "Iris Market

  iris-market search <profile> [query] [--side all|offer|request] [--wait 5]
  iris-market publish <profile> <draft.json|-> [--wait 5]
  iris-market save <profile> <listing-id> [--wait 5]
  iris-market edit <profile> <listing-id> <changes.json|-> [--wait 5]
  iris-market close <profile> <listing-id> [--wait 5]
  iris-market contact <profile> <listing-id> [--wait 5]
  iris-market invite <profile>
  iris-market accept <profile> <invite-file|-> [--wait 5]
  iris-market send <profile> <peer-id> <text|-> [--wait 5]
  iris-market friend-posts <profile> [--wait 0]   Inspect your private posting policy and requests
  iris-market escrow provider-key <compressed-cashu-pubkey> <trade-id>
  iris-market escrow request <profile> <peer-id> <proposal-message-id>
  iris-market escrow check <profile> <peer-id> <proposal-message-id>  (token on stdin)
  iris-market orders <profile> [--wait 0]
  iris-market order-request <profile> <listing-id> [request.json|-] [--wait 0]
  iris-market order-update <profile> <order-id> <patch.json|-> [--wait 0]
  iris-market order-archive <profile> <order-id>
  iris-market order-restore <profile> <order-id>
  iris-market settings <profile> [retention [follow|keep|expire <seconds>]]
  iris-market timer <profile> <peer-id> [off|<seconds>]
  iris-market inbox <profile> [peer-id] [--wait 0]
  iris-market save-file <profile> <nhash> <new-file>   Save a photo or file from a private message
  iris-market devices <profile> [<device> send|skip] [--wait 5]   Earlier orders and messages for your other devices
  iris-market notify-seller <profile> <listing-id> [--wait 5]
  iris-market notice-status <profile> <listing-id> [--wait 0]
  iris-market saved <profile>
  iris-market listing <profile> <listing-id> [--wait 5]
  iris-market profile <profile> <author-id> [--wait 5]
  iris-market reviews <profile> <author-id|listing-id> [--wait 0]
  iris-market review <profile> <author-id> <review.json|->
  iris-market private-matches <profile>
  iris-market snapshot <profile> [--wait 0]
  iris-market preview <isolated-directory>
  iris-market command <profile> '<JSON>' [--wait 2]
  iris-market command <profile> - [--wait 2]
  iris-market serve <profile>   JSON actions over stdin/stdout
  iris-market mcp <profile>     MCP tools over stdin/stdout
  iris-market tools            Tool discovery without a profile
  iris-market update check <update-directory> [--app] [--current-version VERSION]
  iris-market update download <update-directory> --output DIRECTORY [--app] [--current-version VERSION]
  iris-market update serve <update-directory> --output DIRECTORY [--app] [--current-version VERSION]

Output is JSON. --wait accepts 0 through 60 seconds; 0 skips background waiting.
Use - to read a draft, invitation, private message, or action from stdin.
Listing changes accept {\"title\":\"\",\"description\":\"\",\"price\":\"\",\"currency\":\"\",\"delivery_cost\":\"\"}; what is left out stays. \"protect\":true adds protected payment.
Order requests accept {\"quantity\":1,\"note\":\"\",\"fulfillment\":\"merchant-delivery\",\"deliver_to\":\"address\"}, or {\"pickup\":\"address\",\"destination\":\"address\",\"passengers\":2} for a ride or delivery; updates use the shared order patch.
Keep private order notes and delivery addresses in stdin or private JSON files.
Orders are saved locally first. Queued private updates resume when the profile opens.
Invitation URLs are capabilities: pass them through stdin or a private file.
Live commands read IRIS_MARKET_SECRET_KEY from secure credential storage. It holds the profile’s backup key or its 12 words.
Do not put signing keys in arguments or shell history. One writer per profile.
Preview and help never connect to the network. Use -- before dash-prefixed text.";

#[derive(Debug, PartialEq)]
pub enum Mode {
    Preview,
    Snapshot,
    Settings {
        retention_only: bool,
        policy: Option<Retention>,
    },
    Timer {
        peer: String,
        set: Option<Option<u32>>,
    },
    Inbox {
        peer: Option<String>,
    },
    Devices {
        answer: Option<(String, bool)>,
    },
    Notice {
        id: String,
        send: bool,
    },
    Saved,
    SaveFile {
        nhash: String,
        path: PathBuf,
    },
    Reviews {
        target: String,
        product: bool,
    },
    PrivateMatches,
    WriteReview {
        target: String,
        source: String,
    },
    Listing {
        id: String,
    },
    Profile {
        author: String,
    },
    Search {
        query: String,
        side: String,
    },
    Publish {
        source: String,
    },
    Save {
        id: String,
    },
    Edit {
        id: String,
        source: String,
    },
    Close {
        id: String,
    },
    Contact {
        id: String,
        author: String,
    },
    Invite,
    Accept {
        source: String,
    },
    Send {
        peer: String,
        text: String,
    },
    FriendPosts,
    Orders,
    OrderRequest {
        id: String,
        source: Option<String>,
    },
    OrderUpdate {
        id: String,
        source: String,
    },
    OrderArchive {
        id: String,
        archived: bool,
    },
    Command {
        request: String,
    },
    Serve,
    Mcp,
}

#[derive(Debug, PartialEq)]
pub enum Invocation {
    Help,
    Tools,
    Update(crate::updates::Command),
    Escrow(crate::escrow::Command),
    Profile { dir: PathBuf, mode: Mode, wait: u64 },
}

fn public_key(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn listing_author(value: &str) -> Result<String> {
    let coordinate = value.strip_prefix("38383:").unwrap_or(value);
    let Some((author, identifier)) = coordinate.split_once(':') else {
        bail!("Use the complete listing ID returned by search");
    };
    if !public_key(author) || identifier.is_empty() || identifier.len() > 160 {
        bail!("Use the complete listing ID returned by search");
    }
    Ok(author.into())
}

fn order_id(value: &str) -> Result<String> {
    let valid = value.split_once(':').is_some_and(|(buyer, id)| {
        public_key(buyer)
            && id.len() == 36
            && id.bytes().enumerate().all(|(i, b)| {
                if [8, 13, 18, 23].contains(&i) {
                    b == b'-'
                } else {
                    b.is_ascii_digit() || (b'a'..=b'f').contains(&b)
                }
            })
    });
    if !valid {
        bail!("Use the complete order ID returned by orders");
    }
    Ok(value.into())
}

pub fn parse(args: impl IntoIterator<Item = String>) -> Result<Invocation> {
    let args: Vec<String> = args.into_iter().collect();
    if args.len() > 32 || args.iter().any(|a| a.len() > 32768) {
        bail!("Command arguments are too large");
    }
    if args.is_empty()
        || args
            .iter()
            .take_while(|a| a.as_str() != "--")
            .any(|a| a == "--help" || a == "-h")
    {
        return Ok(Invocation::Help);
    }
    let command = args[0].as_str();
    if command == "escrow" {
        return Ok(Invocation::Escrow(crate::escrow::parse(&args[1..])?));
    }
    if command == "update" {
        return Ok(Invocation::Update(crate::updates::parse(&args[1..])?));
    }
    if command == "help" {
        return Ok(Invocation::Help);
    }
    if command == "tools" {
        if args.len() != 1 {
            bail!("tools does not take arguments");
        }
        return Ok(Invocation::Tools);
    }
    if ![
        "preview",
        "settings",
        "timer",
        "inbox",
        "devices",
        "notify-seller",
        "notice-status",
        "saved",
        "listing",
        "profile",
        "reviews",
        "review",
        "save-file",
        "private-matches",
        "snapshot",
        "search",
        "publish",
        "save",
        "close",
        "edit",
        "contact",
        "invite",
        "accept",
        "send",
        "command",
        "serve",
        "mcp",
        "friend-posts",
        "orders",
        "order-request",
        "order-update",
        "order-archive",
        "order-restore",
    ]
    .contains(&command)
    {
        bail!("Unknown command; use --help");
    }
    let mut positional = Vec::new();
    let mut wait = None;
    let mut side = None;
    let mut options = true;
    let mut iter = args.iter().skip(1);
    while let Some(arg) = iter.next() {
        if options && arg == "--" {
            options = false;
            continue;
        }
        if options && (arg == "--wait" || arg.starts_with("--wait=")) {
            if wait.is_some() {
                bail!("Supply --wait only once");
            }
            let value = arg
                .strip_prefix("--wait=")
                .or_else(|| iter.next().map(String::as_str));
            wait = Some(
                value
                    .and_then(|v| v.parse::<u64>().ok())
                    .filter(|v| *v <= 60)
                    .ok_or_else(|| anyhow::anyhow!("--wait needs a whole number from 0 to 60"))?,
            );
        } else if options && arg == "--side" {
            if side.is_some() {
                bail!("Supply --side only once");
            }
            side = Some(
                iter.next()
                    .ok_or_else(|| anyhow::anyhow!("--side needs all, offer or request"))?
                    .clone(),
            );
        } else if options && arg.starts_with('-') && arg != "-" {
            bail!("Unknown option; use --help or -- before text");
        } else {
            positional.push(arg.clone());
        }
    }
    if command != "search" && side.is_some() {
        bail!("--side applies to search");
    }
    if [
        "preview",
        "invite",
        "serve",
        "mcp",
        "order-archive",
        "order-restore",
    ]
    .contains(&command)
        && wait.is_some()
    {
        bail!("This command does not use --wait");
    }
    let count = positional.len();
    let expected = match command {
        "settings" => 1..=4,
        "inbox" | "search" => 1..=2,
        "devices" => 1..=3,
        "timer" => 2..=3,
        "notify-seller" | "notice-status" | "listing" | "profile" | "reviews" => 2..=2,
        "publish" | "save" | "close" | "contact" | "accept" | "command" => 2..=2,
        "send" | "review" | "edit" | "save-file" => 3..=3,
        "order-request" => 2..=3,
        "order-update" => 3..=3,
        "order-archive" | "order-restore" => 2..=2,
        _ => 1..=1,
    };
    if !expected.contains(&count) {
        bail!("Wrong number of arguments; use --help");
    }
    if positional[0].is_empty() {
        bail!("Supply a profile directory");
    }
    let dir = PathBuf::from(&positional[0]);
    let argument = || positional[1].clone();
    let mode = match command {
        "settings" => {
            let args = &positional[1..];
            let policy = match args
                .iter()
                .map(String::as_str)
                .collect::<Vec<_>>()
                .as_slice()
            {
                [] | ["retention"] => None,
                ["retention", "follow"] => Some(Retention::Follow),
                ["retention", "keep"] => Some(Retention::Keep),
                ["retention", "expire", value] => Some(Retention::Expire {
                    seconds: duration(value)?,
                }),
                _ => bail!("Use settings <profile> retention [follow|keep|expire <seconds>]"),
            };
            Mode::Settings {
                retention_only: !args.is_empty(),
                policy,
            }
        }
        "timer" => {
            if !public_key(&argument()) {
                bail!("Supply the peer ID from the conversation");
            }
            Mode::Timer {
                peer: argument(),
                set: positional
                    .get(2)
                    .map(|s| {
                        if s == "off" {
                            Ok(None)
                        } else {
                            duration(s).map(Some)
                        }
                    })
                    .transpose()?,
            }
        }
        "inbox" => {
            let peer = positional.get(1).cloned();
            if peer.as_ref().is_some_and(|p| !public_key(p)) {
                bail!("Supply the peer ID from the conversation");
            }
            Mode::Inbox { peer }
        }
        "devices" => Mode::Devices {
            answer: match &positional[1..] {
                [] => None,
                [device, answer] if public_key(device) && answer == "send" => {
                    Some((device.clone(), true))
                }
                [device, answer] if public_key(device) && answer == "skip" => {
                    Some((device.clone(), false))
                }
                _ => bail!("Use devices <profile> <device> send|skip"),
            },
        },
        "notify-seller" | "notice-status" => {
            listing_author(&argument())?;
            Mode::Notice {
                id: argument(),
                send: command == "notify-seller",
            }
        }
        "reviews" | "review" => {
            let input = argument();
            let product = !public_key(&input);
            if command == "review" && product {
                bail!("Choose the profile public key to review");
            }
            let target = if product {
                let id = input.strip_prefix("30402:").unwrap_or(&input);
                listing_author(id)?;
                if id.starts_with("38383:") {
                    id.into()
                } else {
                    format!("30402:{id}")
                }
            } else {
                input
            };
            if command == "review" {
                Mode::WriteReview {
                    target,
                    source: positional[2].clone(),
                }
            } else {
                Mode::Reviews { target, product }
            }
        }
        "private-matches" => Mode::PrivateMatches,
        "saved" => Mode::Saved,
        "listing" => {
            listing_author(&argument())?;
            Mode::Listing { id: argument() }
        }
        "profile" => {
            if !public_key(&argument()) {
                bail!("Supply a profile public key");
            }
            Mode::Profile { author: argument() }
        }
        "preview" => Mode::Preview,
        "snapshot" => Mode::Snapshot,
        "search" => {
            let query = positional.get(1).cloned().unwrap_or_default();
            let side = side.unwrap_or_else(|| "all".into());
            if query.len() > 300 || !["all", "offer", "request"].contains(&side.as_str()) {
                bail!("Search needs a query up to 300 bytes and side all, offer or request");
            }
            Mode::Search { query, side }
        }
        "publish" => Mode::Publish { source: argument() },
        "save" => {
            listing_author(&argument())?;
            Mode::Save { id: argument() }
        }
        "edit" => {
            listing_author(&argument())?;
            Mode::Edit {
                id: argument(),
                source: positional[2].clone(),
            }
        }
        "close" => {
            listing_author(&argument())?;
            Mode::Close { id: argument() }
        }
        "contact" => Mode::Contact {
            author: listing_author(&argument())?,
            id: argument(),
        },
        "invite" => Mode::Invite,
        "accept" => {
            let source = argument();
            if source.contains("://") || source.contains('#') {
                bail!("Read the private invitation from stdin (-) or a private file");
            }
            Mode::Accept { source }
        }
        "send" => {
            if !public_key(&argument()) {
                bail!("Supply the peer ID from a conversation");
            }
            Mode::Send {
                peer: argument(),
                text: positional[2].clone(),
            }
        }
        "friend-posts" => Mode::FriendPosts,
        "orders" => Mode::Orders,
        "order-request" => {
            listing_author(&argument())?;
            Mode::OrderRequest {
                id: argument(),
                source: positional.get(2).cloned(),
            }
        }
        "order-update" => Mode::OrderUpdate {
            id: order_id(&argument())?,
            source: positional[2].clone(),
        },
        "order-archive" | "order-restore" => Mode::OrderArchive {
            id: order_id(&argument())?,
            archived: command == "order-archive",
        },
        "command" => Mode::Command {
            request: argument(),
        },
        "save-file" => Mode::SaveFile {
            nhash: argument(),
            path: PathBuf::from(&positional[2]),
        },
        "serve" => Mode::Serve,
        "mcp" => Mode::Mcp,
        _ => unreachable!(),
    };
    let default_wait = match &mode {
        Mode::Preview | Mode::Snapshot | Mode::Invite | Mode::Serve | Mode::Mcp => 0,
        Mode::WriteReview { .. }
        | Mode::Reviews { .. }
        | Mode::PrivateMatches
        | Mode::FriendPosts
        | Mode::Settings { .. }
        | Mode::Timer { .. }
        | Mode::Inbox { .. }
        | Mode::Saved
        | Mode::SaveFile { .. }
        | Mode::Notice { send: false, .. } => 0,
        Mode::Command { .. } => 2,
        Mode::Orders
        | Mode::OrderRequest { .. }
        | Mode::OrderUpdate { .. }
        | Mode::OrderArchive { .. } => 0,
        _ => 5,
    };
    Ok(Invocation::Profile {
        dir,
        mode,
        wait: wait.unwrap_or(default_wait),
    })
}

fn duration(value: &str) -> Result<u32> {
    value
        .parse::<u32>()
        .ok()
        .filter(|n| *n > 0)
        .ok_or_else(|| anyhow::anyhow!("Choose a positive whole number of seconds"))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn p(args: &[&str]) -> Result<Invocation> {
        parse(args.iter().map(|a| (*a).into()))
    }
    #[test]
    fn help_and_tools_need_no_profile() {
        for args in [&[][..], &["--help"], &["-h"], &["publish", "--help"]] {
            assert_eq!(p(args).unwrap(), Invocation::Help);
        }
        assert_eq!(p(&["tools"]).unwrap(), Invocation::Tools);
        assert!(p(&["tools", "extra"]).is_err());
    }
    #[test]
    fn bounded_wait_and_search_options() {
        assert_eq!(
            p(&[
                "search", "profile", "chair", "--side", "request", "--wait=0"
            ])
            .unwrap(),
            Invocation::Profile {
                dir: "profile".into(),
                mode: Mode::Search {
                    query: "chair".into(),
                    side: "request".into()
                },
                wait: 0
            }
        );
        assert!(p(&["search", "profile", "--wait", "61"]).is_err());
        assert!(p(&["search", "profile", "--wait", "-1"]).is_err());
        assert!(p(&["search", "profile", "--wait", "0", "--wait", "1"]).is_err());
        assert!(p(&["search", "profile", "--side", "wrong"]).is_err());
        assert!(p(&["search", "profile", &"€".repeat(101)]).is_err());
        assert!(p(&["snapshot", "profile", "extra"]).is_err());
        assert!(p(&["mcp", "profile", "--wait", "1"]).is_err());
    }
    #[test]
    fn contact_derives_author_and_private_invite_is_never_an_argument() {
        let author = "a".repeat(64);
        let id = format!("{author}:item:variant");
        assert_eq!(
            p(&["contact", "profile", &id]).unwrap(),
            Invocation::Profile {
                dir: "profile".into(),
                mode: Mode::Contact { id, author },
                wait: 5
            }
        );
        assert!(p(&["contact", "profile", "bad:item"]).is_err());
        assert!(p(&["accept", "profile", "https://market.iris.to/invite#private"]).is_err());
        assert!(p(&["accept", "profile", "-"]).is_ok());
        assert!(p(&["send", "profile", &"b".repeat(64), "--", "--private-text"]).is_ok());
    }
    #[test]
    fn order_commands_default_to_local_and_validate_identifiers() {
        let listing = format!("{}:listing", "a".repeat(64));
        let order = format!("{}:00000000-0000-0000-0000-000000000001", "b".repeat(64));
        assert_eq!(
            p(&["orders", "profile"]).unwrap(),
            Invocation::Profile {
                dir: "profile".into(),
                mode: Mode::Orders,
                wait: 0
            }
        );
        assert_eq!(
            p(&["order-request", "profile", &listing]).unwrap(),
            Invocation::Profile {
                dir: "profile".into(),
                mode: Mode::OrderRequest {
                    id: listing.clone(),
                    source: None
                },
                wait: 0
            }
        );
        assert!(p(&["order-request", "profile", &listing, "-", "--wait", "1"]).is_ok());
        assert_eq!(
            p(&["order-update", "profile", &order, "-"]).unwrap(),
            Invocation::Profile {
                dir: "profile".into(),
                mode: Mode::OrderUpdate {
                    id: order.clone(),
                    source: "-".into()
                },
                wait: 0
            }
        );
        assert_eq!(
            p(&["order-restore", "profile", &order]).unwrap(),
            Invocation::Profile {
                dir: "profile".into(),
                mode: Mode::OrderArchive {
                    id: order.clone(),
                    archived: false
                },
                wait: 0
            }
        );
        assert!(p(&["order-archive", "profile", &order, "--wait", "1"]).is_err());
        assert!(p(&["order-update", "profile", "bad-order", "-"]).is_err());
        assert!(p(&["order-request", "profile", "bad-listing"]).is_err());
    }
    #[test]
    fn another_device_gets_earlier_history_only_after_a_clear_answer() {
        let device = "a".repeat(64);
        let mode = |args: &[&str]| match p(args).unwrap() {
            Invocation::Profile { mode, wait, .. } => (mode, wait),
            other => panic!("{other:?}"),
        };
        let answer = |share| Mode::Devices {
            answer: Some((device.clone(), share)),
        };
        assert_eq!(
            mode(&["devices", "profile"]),
            (Mode::Devices { answer: None }, 5)
        );
        assert_eq!(
            mode(&["devices", "profile", &device, "send"]).0,
            answer(true)
        );
        assert_eq!(
            mode(&["devices", "profile", &device, "skip"]).0,
            answer(false)
        );
        assert!(p(&["devices", "profile", &device]).is_err());
        assert!(p(&["devices", "profile", "phone", "send"]).is_err());
        assert!(p(&["devices", "profile", &device, "maybe"]).is_err());
    }
    #[test]
    fn a_private_photo_is_saved_to_a_named_file() {
        assert_eq!(
            p(&["save-file", "me", "nhash1abc", "lid.jpg"]).unwrap(),
            Invocation::Profile {
                dir: "me".into(),
                mode: Mode::SaveFile {
                    nhash: "nhash1abc".into(),
                    path: "lid.jpg".into()
                },
                wait: 0
            }
        );
        assert!(p(&["save-file", "me", "nhash1abc"]).is_err());
    }
}

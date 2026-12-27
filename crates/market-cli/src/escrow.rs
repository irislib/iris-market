use anyhow::{Context, Result, bail};
use iris_market_core::{Market, escrow::authorize_provider_key};
use serde_json::json;

#[derive(Debug, PartialEq)]
pub enum Command {
    Key {
        key: String,
        trade_id: String,
    },
    Agreement {
        check: bool,
        dir: String,
        peer: String,
        proposal: String,
    },
}

pub fn parse(args: &[String]) -> Result<Command> {
    match args {
        [action, key, trade_id] if action == "provider-key" => Ok(Command::Key {
            key: key.clone(),
            trade_id: trade_id.clone(),
        }),
        [action, dir, peer, proposal] if matches!(action.as_str(), "request" | "check") => {
            Ok(Command::Agreement {
                check: action == "check",
                dir: dir.clone(),
                peer: peer.clone(),
                proposal: proposal.clone(),
            })
        }
        _ => bail!(
            "Use escrow provider-key <public-key> <trade-id> or escrow request|check <profile> <peer> <proposal-id>"
        ),
    }
}

pub fn run(command: Command) -> Result<()> {
    let secret = std::env::var("IRIS_MARKET_SECRET_KEY")
        .context("Set IRIS_MARKET_SECRET_KEY using secure credential storage")
        .and_then(crate::profile_key)?;
    let value = match command {
        Command::Key { key, trade_id } => json!(authorize_provider_key(&secret, &key, &trade_id)?),
        Command::Agreement {
            check,
            dir,
            peer,
            proposal,
        } => {
            let id = proposal.parse().context("Invalid proposal ID")?;
            let app = Market::open(std::path::Path::new(&dir), &secret, false)?;
            let result = if check {
                let token = super::frame(&mut std::io::stdin().lock())?
                    .context("Read one Cashu token from stdin")?;
                json!(app.check_escrow_funding(&peer, id, &token)?)
            } else {
                let agreed = app.escrow_proposal(&peer, id)?;
                json!({"payment_request": agreed.terms.payment_request(id, agreed.trade_id.to_bytes())?.to_string()})
            };
            app.shutdown();
            result
        }
    };
    println!("{value}");
    Ok(())
}

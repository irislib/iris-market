//! The services that hold people's money until they spend it. They come and go, so each one is
//! asked whether it still takes new money before a payment starts there.
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

#[derive(Deserialize)]
struct Shared {
    payment: Vec<String>,
}
static LIST: LazyLock<Vec<String>> = LazyLock::new(|| {
    serde_json::from_str::<Shared>(include_str!("../data/mints.json"))
        .expect("bundled mint list is valid")
        .payment
});

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mint {
    pub url: String,
    /// New money can go in, and come out again later.
    pub open: bool,
    /// What people with money there should know. Empty when there is nothing to do.
    pub notice: String,
}

const REMEMBER: Duration = Duration::from_secs(300);
const RETRY: Duration = Duration::from_secs(30);
static SEEN: LazyLock<Mutex<HashMap<String, (Instant, Mint)>>> = LazyLock::new(Default::default);

/// The mints the apps offer for new payments, best first.
pub fn offered() -> Vec<String> {
    LIST.clone()
}

/// Asks each mint how it is doing. Answers are remembered for a few minutes.
pub async fn check(urls: Vec<String>) -> Vec<Mint> {
    let asked: Vec<_> = urls
        .into_iter()
        .take(16)
        .map(|url| tokio::spawn(one(url)))
        .collect();
    let mut mints = Vec::with_capacity(asked.len());
    for answer in asked {
        mints.extend(answer.await);
    }
    mints
}

async fn one(url: String) -> Mint {
    if let Some((until, mint)) = SEEN.lock().ok().and_then(|seen| seen.get(&url).cloned())
        && until > Instant::now()
    {
        return mint;
    }
    let info = ask(&url).await;
    let keep = if info.is_ok() { REMEMBER } else { RETRY };
    let mint = match info {
        Ok(info) => read(&url, &info),
        Err(_) => Mint {
            url: url.clone(),
            open: false,
            notice: String::new(),
        },
    };
    if let Ok(mut seen) = SEEN.lock() {
        if seen.len() >= 64 {
            seen.clear();
        }
        seen.insert(url, (Instant::now() + keep, mint.clone()));
    }
    mint
}

static MINT_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(6))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("mint info http client")
});

async fn ask(url: &str) -> anyhow::Result<Value> {
    let address = format!("{}/v1/info", url.trim_end_matches('/'));
    crate::escrow::funding::response(MINT_CLIENT.get(address)).await
}

/// Reads a mint's public description. A part it does not mention counts as working.
fn read(url: &str, info: &Value) -> Mint {
    let works = |part: &str| {
        let part = &info["nuts"][part];
        part["disabled"] != true
            && part["methods"].as_array().is_none_or(|methods| {
                methods.iter().any(|method| {
                    method["method"] == "bolt11"
                        && method["unit"]
                            .as_str()
                            .is_some_and(|unit| unit.eq_ignore_ascii_case("sat"))
                })
            })
    };
    let (takes, pays) = (works("4"), works("5"));
    let mut notice = String::new();
    if !takes || !pays {
        let name = url::Url::parse(url)
            .ok()
            .and_then(|url| url.host_str().map(str::to_owned))
            .unwrap_or_else(|| "This mint".into());
        notice = if pays {
            format!("{name} takes no new money. Spend what you have there or move it out.")
        } else {
            format!("{name} no longer pays out to other wallets.")
        };
        let words = info["motd"].as_str().unwrap_or_default();
        let words = words.split_whitespace().collect::<Vec<_>>().join(" ");
        if !words.is_empty() {
            let short = words.chars().take(300).collect::<String>();
            notice.push_str(&format!(" It says: “{short}”"));
        }
    }
    Mint {
        url: url.to_owned(),
        open: takes && pays,
        notice,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_mint_is_open_only_while_money_goes_in_and_out() {
        let sat = json!([{"method": "bolt11", "unit": "sat"}]);
        let info = |takes: bool, pays: bool| {
            json!({"motd": "We close\n on 8 January.", "nuts": {
                "4": {"methods": sat, "disabled": !takes}, "5": {"methods": sat, "disabled": !pays}}})
        };
        let url = "https://mint.example";
        assert_eq!(read(url, &info(true, true)).notice, "");
        assert!(read(url, &info(true, true)).open);
        assert!(read(url, &json!({})).open);
        let closing = read(url, &info(false, true));
        assert!(!closing.open);
        assert_eq!(
            closing.notice,
            "mint.example takes no new money. Spend what you have there or move it out. It says: “We close on 8 January.”"
        );
        assert!(
            read(url, &info(false, false))
                .notice
                .starts_with("mint.example no longer pays out to other wallets.")
        );
        let dollars = json!({"nuts": {"4": {"methods": [{"method": "bolt11", "unit": "usd"}]}}});
        assert!(!read(url, &dollars).open);
    }

    #[test]
    fn every_offered_mint_is_a_plain_https_address() {
        for mint in offered() {
            let url = url::Url::parse(&mint).unwrap();
            assert!(url.scheme() == "https" && !mint.ends_with('/') && url.query().is_none());
        }
    }
}

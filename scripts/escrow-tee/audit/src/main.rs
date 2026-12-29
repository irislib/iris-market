// Offline adapter. Only public Haps data and the candidate workload directory
// enter this process. No wallet, signer, evidence, installer or network access.
use anyhow::{Context, Result, ensure};
use haps::{
    model::{APP_KIND, Release},
    repository::{Repository, rebuild_mode},
    trust::{Trust, parse_attestation},
};
use nostr::{Event, EventId};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

#[derive(Deserialize)]
struct Profile {
    identity: Option<String>,
    starting_point: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    release: Event,
    expected: EventId,
    minimum: usize,
    claims: Vec<Event>,
}

fn read_events(path: &Path) -> Result<Vec<Event>> {
    if !path.try_exists()? {
        return Ok(Vec::new());
    }
    let file = fs::File::open(path)?;
    ensure!(
        file.metadata()?.len() <= 64 * 1024 * 1024,
        "oversize trust file"
    );
    let events: Vec<Event> = serde_json::from_reader(file)?;
    ensure!(events.len() <= 10_000, "too many trust events");
    Ok(events)
}

fn trust_for(home: &Path) -> Result<Trust> {
    let profile: Profile = serde_json::from_slice(&fs::read(home.join("config.json"))?)?;
    ensure!(
        profile.identity.is_some() || profile.starting_point.is_some(),
        "missing social root"
    );
    let mut trust = Trust::new(profile.identity.unwrap_or_else(|| "unconfigured".into()));
    trust.set_starting_point(profile.starting_point)?;
    trust.ingest_many(read_events(&home.join("social.json"))?)?;
    Ok(trust)
}

// Keep signed superseding claims even on denial. A relay replaying an older
// audit after a withdrawal must not restore it. Never write to Haps' own files.
fn update_claims(
    trust: &mut Trust,
    state: &Path,
    release: &Release,
    claims: Vec<Event>,
) -> Result<()> {
    let id = release.event.id;
    let publisher = release.event.pubkey;
    fs::create_dir_all(state)?;
    let path = state.join(format!("{id}.json"));
    let lock = fs::File::create(state.join(format!("{id}.lock")))?;
    lock.lock()?;
    let subject = id.to_hex();
    let cached = read_events(&path)?;
    for event in &cached {
        ensure!(
            parse_attestation(event)?.release == subject,
            "wrong cached claim"
        );
    }
    trust.ingest_many(cached)?;
    let relevant = |event: &Event| {
        (event.pubkey == publisher || trust.distance(&event.pubkey.to_hex()).is_some())
            && parse_attestation(event).is_ok_and(|claim| claim.release == subject)
    };
    let incoming: Vec<_> = claims.into_iter().filter(relevant).collect();
    trust.ingest_valid(incoming, |_, _| {})?;
    let latest: Vec<_> = trust
        .events()
        .into_iter()
        .filter(|event| {
            !matches!(event.kind, nostr::Kind::ContactList | nostr::Kind::MuteList)
                && parse_attestation(event).is_ok_and(|c| c.release == subject)
        })
        .collect();
    ensure!(latest.len() <= 10_000, "too many claims");
    let mut file = tempfile::NamedTempFile::new_in(state)?;
    serde_json::to_writer(&mut file, &latest)?;
    file.flush()?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    // A publisher can recall its own release even when all positive trust
    // comes from independent auditors and the publisher is outside the graph.
    for event in latest.iter().filter(|event| event.pubkey == publisher) {
        ensure!(!parse_attestation(event)?.warning, "publisher recall");
    }
    Ok(())
}

async fn authorize(req: Request, payload: &Path, home: &Path, state: &Path) -> Result<Value> {
    ensure!(
        req.minimum > 0 && req.claims.len() <= 1024,
        "invalid audit limits"
    );
    let release = Release::verify(req.release)?;
    let package = &release.data.package;
    ensure!(
        release.event.kind == APP_KIND
            && release.event.id == req.expected
            && package.name == "iris-escrow-tee"
            && package.target == "x86_64-unknown-linux-gnu"
            && package.source.is_some()
            && package.dependencies.is_empty()
            && package.commands.is_empty()
            && package.app.is_none()
            && package.desktop.is_none(),
        "wrong escrow release"
    );
    let mut trust = trust_for(home)?;
    // The local cache can veto a stale relay reply. Never use cached positives
    // alone to authorize a new session when the relay returned no approvals.
    let observed: HashSet<_> = req.claims.iter().map(|event| event.id).collect();
    update_claims(&mut trust, state, &release, req.claims)?;
    trust.authorize(&release, false, req.minimum)?;
    ensure!(!trust.overmuted(&release.author()), "overmuted publisher");
    // Haps also supports manual approvals and trusted local source builds.
    // Require distinct non-publishers who reproduced this exact payload
    // using the same recipe. Never count unrelated positive vouches.
    let mut recipe =
        haps::build::manifest::Manifest::parse(include_str!("../haps.toml"))?.recipe()?;
    recipe.package = package.clone();
    let recipe = haps::audit::recipe_sha256(&recipe)?;
    let audits = trust
        .audit_records(&release)
        .into_iter()
        .filter(|(event, audit)| {
            event.pubkey != release.event.pubkey
                && observed.contains(&event.id)
                && audit.binary_match
                && audit.method != "trusted-source-build"
                && audit.build.as_ref().is_some_and(|build| {
                    build.recipe_sha256 == recipe && build.manifest == release.data.manifest
                })
        })
        .count();
    ensure!(audits >= req.minimum, "insufficient independent rebuilds");
    let scratch = tempfile::tempdir()?;
    let repository = Repository::local(scratch.path().to_owned())?;
    let manifest = repository
        .pack_payload_with_mode(package, payload, rebuild_mode(&release)?)
        .await?;
    ensure!(manifest == release.data.manifest, "workload mismatch");
    Ok(json!({
        "release": release.event.id, "publisher": release.author(),
        "version": package.version, "recipe": recipe, "audits": audits
    }))
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    // Don't print library errors: they can contain relay-supplied warning text
    // or local paths. The caller treats any failure as an authorization denial.
    if run().await.is_err() {
        std::process::exit(1);
    }
}

async fn run() -> Result<()> {
    let payload = PathBuf::from(std::env::args_os().nth(1).context("missing payload")?);
    let home = std::env::var_os("HAPS_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::data_local_dir().map(|d| d.join("haps")))
        .context("missing Haps home")?;
    let req = serde_json::from_reader(io::stdin().lock().take(40 * 1024 * 1024))?;
    let result = authorize(req, &payload, &home, &home.join("iris-escrow-claims")).await?;
    println!("{result}");
    Ok(())
}

// Run the real Node client adapter against an isolated Haps home. All signers
// and events are ephemeral and synthetic. No secrets leave this process.
use anyhow::{Result, ensure};
use haps::{
    audit::{BuildIdentity, Evidence},
    repository::Repository,
    trust::{attest_at, attest_audit_at, warn_at},
};
use nostr::{EventBuilder, Keys, Kind, Tag, Timestamp};
use serde_json::json;
use std::{fs, path::Path, process::Command};

#[tokio::test]
async fn signed_haps_release_and_feedback() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let home = dir.path();
    let source = home.join("source");
    let payload = source.join("payload");
    let pins = json!({
        "config":"1".repeat(64), "runtime":"2".repeat(64), "platform":"3".repeat(64),
        "cpu":"sev-snp", "measurement":"4".repeat(96)
    });
    fs::write(home.join("pins.json"), pins.to_string())?;
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    ensure!(
        Command::new("node")
            .current_dir(root)
            .arg("package-escrow.mjs")
            .arg("prepare")
            .arg(home.join("pins.json"))
            .arg(&source)
            .status()?
            .success()
    );
    let publisher = Keys::generate();
    let me = Keys::generate();
    let alice = Keys::generate();
    let bob = Keys::generate();
    let outsider = Keys::generate();
    let mut recipe =
        haps::build::manifest::Manifest::parse(&fs::read_to_string(source.join("haps.toml"))?)?
            .recipe()?;
    recipe.package.source = Some(serde_json::from_value(json!({
        "git":"https://example.invalid/test", "rev":"a".repeat(40)
    }))?);
    let command = &recipe.build.commands[0];
    ensure!(
        Command::new(&command[0])
            .args(&command[1..])
            .current_dir(&source)
            .status()?
            .success()
    );
    let hash = haps::audit::recipe_sha256(&recipe)?;
    let package = recipe.package;
    let repo = Repository::local(home.join("scratch"))?;
    let release = repo.publish(&publisher, package, &payload).await?;
    let id = release.event.id;
    let ts = (Timestamp::now().as_secs() - 10) * 1000;
    let audit = |key: &Keys, recipe: &str, binary_match| {
        attest_audit_at(
            key,
            id,
            "test".into(),
            &Evidence {
                schema: "haps.audit.v1".into(),
                method: "test-review-and-rebuild".into(),
                provenance: "synthetic fixture".into(),
                binary_match,
                reviewer: None,
                build: Some(BuildIdentity {
                    recipe_sha256: recipe.to_owned(),
                    manifest: release.data.manifest.clone(),
                }),
            },
            ts,
        )
    };
    fs::write(
        home.join("config.json"),
        json!({"identity":me.public_key()}).to_string(),
    )?;
    let follows = EventBuilder::new(Kind::ContactList, "")
        .tags([&alice, &bob, &publisher].map(|key| Tag::public_key(key.public_key())))
        .sign_with_keys(&me)?;
    let mute = EventBuilder::new(Kind::MuteList, "")
        .tag(Tag::public_key(alice.public_key()))
        .sign_with_keys(&me)?;
    let reviewers_only = EventBuilder::new(Kind::ContactList, "")
        .tags([&alice, &bob].map(|key| Tag::public_key(key.public_key())))
        .sign_with_keys(&me)?;
    let events = json!({
        "pins": pins, "follows": follows, "mute": mute, "release": release.event,
        "reviewers_only": reviewers_only,
        "alice": audit(&alice, &hash, true)?, "bob": audit(&bob, &hash, true)?,
        "other_recipe": audit(&bob, &"b".repeat(64), true)?, "unmatched": audit(&bob, &hash, false)?,
        "publisher": audit(&publisher, &hash, true)?, "outsider": audit(&outsider, &hash, true)?,
        "vouch": attest_at(&bob, id, true, "vouch".into(), ts)?,
        "auditor_warning": warn_at(&bob, id, true, "review withdrawn".into(), ts+1500)?,
        "withdrawal": attest_at(&bob, id, false, "withdraw".into(), ts+1000)?,
        "warning": warn_at(&publisher, id, true, "recall".into(), ts+2000)?
    });
    fs::write(home.join("events.json"), events.to_string())?;
    ensure!(
        Command::new("node")
            .current_dir(root)
            .arg("audit/tests/relay.mjs")
            .arg(home)
            .status()?
            .success()
    );
    Ok(())
}

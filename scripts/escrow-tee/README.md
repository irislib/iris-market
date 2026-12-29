# Private escrow review over Nostr

Experimental command-line tool. Both traders opt in. Each checks the hardware and signed software audits, then signs the same agreement before sharing a statement. The result is advice only. The bot has no wallet, cannot join a funded trade or cosign, and has no access to Market chat history. Use test identities and fictional disputes until the complete deployment has been independently reviewed and tested.

## What to trust

Start with a trusted copy of this client and its locked dependencies. The client verifies hardware evidence locally and offline. It accepts no registry, host or relay as an authority for code, keys or measurements. The two traders must agree independently on a trusted policy directory and the same provider key. Never generate that policy from the server's reply.

- `config.json` holds the exact canonical config bytes. Review both container builds including entry points, network isolation, command lines, prompt, logging and model package. Pin the model commit and independently verify the Modelwrap root against the intended weights. A model name alone proves nothing.
- `runtime.json` is the IGVM runtime manifest. Audit and reproduce the runtime, including key generation, config enforcement, verified model mounts, GPU isolation and mandatory NVIDIA local verification at boot. Independently compute the CPU launch measurement. [Reproduction guide](https://docs.tinfoil.sh/verification/cvm-image)
- `platform.json` is a reviewed platform-endorsements/v2 policy with permitted machines, firmware and minimum security versions. Review it for the intended hardware. Updating it or any binary requires new approval.
- `policy.json` pins the SHA-256 of each file, the CPU family, launch measurement (AMD launch digest or Intel MRTD, 96 lowercase hex characters) and a local expiry in Unix seconds. For Intel, all four RTMRs must be zero as required by the IGVM v1 manifest. The local policy replaces provider freshness approvals. Keep the system clock current and retire vulnerable policies promptly.

```json
{
  "config": "<64 hex>",
  "runtime": "<64 hex>",
  "platform": "<64 hex>",
  "cpu": "sev-snp",
  "measurement": "<96 hex>",
  "haps": {
    "release": "<64 hex Haps release event ID>",
    "minimum_audits": 2
  },
  "expires": 0
}
```

This example deliberately expires immediately. The other CPU choice is `tdx`. Keep pins with the trusted client installation, outside the writable case data and relay.

The verifier uses embedded config, runtime and platform together. Its registry provenance step is skipped because all references are local. The hardware quote, nonce, register checks, config hash, attested key and device evidence are mandatory. AMD SEV-SNP or Intel TDX certificates and revocation material are checked against the vendor roots. Tests pin those embedded public keys. The client also checks the signature on the same nonce in a single Hopper SPDM 1.1 report against [NVIDIA's device and GH100 fingerprints](https://docs.ndis.nvidia.com/NDIS%20Certificate%20Chains/NDIS%20Device%20Identity.html).

That last check proves a fresh device signature. GPU firmware reference measurements, revocation and confidential-mode enforcement still depend on the independently approved runtime's [NVIDIA verification at boot](https://docs.tinfoil.sh/verification/attestation-architecture). Review that path, the pinned verifier code and its dependencies. Attestation cannot guarantee fair judgments, truthful evidence, uptime or resistance to every hardware or side-channel attack.

## Software audits

Each trader pins the exact signed Haps release event ID and chooses a positive audit threshold (default 1). Use a Haps 0.1.45 profile with a reviewed identity or starting point and an up-to-date signed social graph. The client reads `config.json` and `social.json` in the Haps data directory, respecting `HAPS_HOME`. Use Haps to manage follows, mutes and the starting point. Check who is reachable before relying on a threshold. Different keys can belong to one person.

On every verification the client requests the release and signed feedback over Nostr. If the relay does not carry the release event, put its signed JSON in `release.json` in the policy directory. Feedback is always required from the relay. The helper uses the Haps library to check the release, signatures, social graph, warnings, mutes and superseding claims. It counts distinct eligible non-publisher keys reporting a matching rebuild with the expected recipe and manifest. A vouch, a source-only review or the publisher's own approval cannot satisfy the threshold. A signed publisher recall also blocks a release when the publisher is outside the graph.

The helper repacks the local judge source, arbitration prompt, container recipe, dependency lock and workload commitments. The manifest must match exactly. The config hash commits to both images, the model revision and weight root. The other pins cover the runtime, platform and CPU measurement. This comparison does **not** rebuild the deployed images, reproduce model weights or validate boot-time GPU policy. Auditors must verify those links independently. No package is downloaded or run by the helper.

The relay can see which release is queried. The helper keeps the latest signed claims per release in `iris-escrow-claims` under the Haps data directory, including withdrawals seen during a failed check. A cached approval alone never suffices. A relay can hide a warning never seen by this client. Refresh the Haps graph and compare feedback from independently operated relays before relying on it.

## Run a review

Use Node 26 and the repository Rust toolchain from this directory. Use the default Cargo target directory for the helper. The relay must serve Haps events (kinds 30078 and 37368), carry live ephemeral events and support messages of at least 25 KiB.

```sh
npm ci --ignore-scripts
cargo build --locked --manifest-path audit/Cargo.toml
node cli.mjs verify "$RELAY" auto "$POLICY"
node cli.mjs verify "$RELAY" "$PROVIDER" "$POLICY"
node cli.mjs pin "$RELAY" "$PROVIDER" "$POLICY" < agreement.json
node cli.mjs submit "$RELAY" "$PROVIDER" "$POLICY" < private-input.json
node cli.mjs status "$RELAY" "$PROVIDER" "$POLICY" < agreement.json
```

`RELAY` is a wss URL. `auto` tries the first responder. Compare the verified provider hex key and configuration with the other party via private chat. A relay can withhold responses or choose among verified instances. Both parties must use the same instance. Each pin, submission or status check requires an explicit `IRIS_MARKET_SECRET_KEY` (hex or nsec) from secure storage. Supply JSON on stdin, preferably by pipe. Keep statements out of shell arguments, logs and source control.

```json
{
  "release": "<same Haps release event ID>",
  "trade_id": "<trade ID>",
  "terms_hash": "<agreed terms digest>",
  "buyer": "<buyer profile>",
  "seller": "<seller profile>",
  "agreement": "The seller will deliver one blue teapot by Friday.",
  "evidence": "My private statement"
}
```

IDs, digest and profiles are 64 lowercase hex characters. Use the Market trade's `terms_hash`. Both sides supply exactly the same fields except `evidence`, which is supplied only for `submit`. Each text field has a 3000-byte limit.

1. Both traders run `pin` before committing funds. This records the case digest, release, provider and minimum locally for that profile and trade. The client refuses a change of terms, release or provider, or a lower threshold. Keep the approved source version available for this trade. A changed package fails verification.
2. The traders exchange signed commitments (inner kind 21093) through the encrypted sessions. The judge sees the trader keys and a signed digest. The terms and statements stay on the traders' devices at this stage. Repeat `pin` until each client reports `agreement: confirmed`. Receipts at the judge expire after one hour. Repeating `pin` refreshes them. If a submission reports `agreement: waiting`, no statement was sent. A pending submission can collect the peer signature and then send on a freshly verified session.
3. The authenticated trader key determines the role. The first statement per side is final. No inference runs until both submit. Only buyer, seller or abstain can come from the model. Poll with `status` for the outcome. Unknown, waiting, reviewing and unavailable are service states.

The prototype cannot read or authenticate an existing wallet contract, prevent funding or recover a trade after the provider key changes. Use fictional disputes only.

## Transport and operation

1. A disposable key signs an ephemeral challenge (experimental kind 21091). The bot obtains a fresh [v3 document from the local socket](https://docs.tinfoil.sh/containers/attestation). It signs the challenge event ID and a fresh double-ratchet invite ID with the [attested Ed25519 key](https://docs.tinfoil.sh/containers/attested-keys). The signature binds the Nostr provider and session to the enclave.
2. Signed replies (21092) reference the request ID. Each carries up to 24,000 base64 characters, at most 64 parts. The client verifies locally, then accepts the authenticated invite with the trader's profile key. The second request carries the signed invite response and a double-ratchet message. The reply returns through the ratchet. Every operation starts over with a new challenge.
3. Only Nostr crosses the application boundary. The attestation socket and vLLM request are inside one VM. Infrastructure provisioning and boot-time collateral retrieval are separate. Relays can see timing, IPs, provider keys, sizes and public attestation material. Even a single outcome or timing may leak information. Never submit money, keys, payment codes or unrelated private data.
4. Requests are online-only. Retry a lost reply using status. Cases expire after one hour in memory. Restarting loses cases and rotates the provider key. The operator can deny service. There is no durable anti-rollback mechanism, abuse protection for a public paid service, or authority to settle a payment.

## Prepare a Haps release

1. After independently reproducing the deployment inputs, run `node package-escrow.mjs prepare "$POLICY/policy.json" "$NEW_DIRECTORY"`. This creates a fresh deployment source directory with the judge, `haps.toml`, the build script and `workload.json`. Inspect the result. It omits the expiry, local audit choices, identities and raw policy files.
2. Select a unique package version and commit the prepared directory as the root of the deployment source repository. In a clean checkout run `node package-escrow.mjs build`. The output is a data package in `payload/`. For signing, make a **separate copy** of `haps.toml` with a `[package.source]` section containing `git` and the full committed `rev`. Haps fills in this source when an auditor rebuilds the committed recipe.
3. After checking publisher identity and release gates, use `haps pack "$SIGNING_MANIFEST" --target x86_64-unknown-linux-gnu --payload payload --out "$CATALOG" > release.json`. Pin the resulting event ID. Independent reviewers can use the Haps audit workflow on Linux x86-64 with Node 26. They must review the source and verify the external deployment inputs before publishing rebuild evidence on the chosen relay. Any change to those inputs requires a new release and audits.

## Operator and tests

Build with `docker build --platform linux/amd64 .`. Adapt [config.example.json](config.example.json) for a single confidential Hopper GPU. Use separately reproducible and pinned image digests, a GPU runtime with v3 config collateral, a reviewed vLLM image, and a model that fits. Provide ephemeral scratch space as required by that model image. Only the judge can reach the allowlisted relay. The required shim points at an unused port. No public HTTP listener is needed by the protocol. Starting the judge runs `node cli.mjs serve "$RELAY"` and answers Nostr challenges. It requires the real attestation socket and private key mount. There is no test mode in the executable.

`cargo test --locked --manifest-path audit/Cargo.toml` exercises the package recipe and signed Haps events over a local relay with temporary test keys. Run it after installing the Node dependencies. `npm test` exercises both sides over a loopback Nostr relay with synthetic attestation and inference, plus policy rejection and manufacturer pins. To also check the [NVIDIA SDK Hopper fixture](https://raw.githubusercontent.com/NVIDIA/attestation-sdk/a67d0552f640d286d458bd30e56bff29bd96ecf1/common-test-data/serialized_test_evidence/hopper_evidence.json), set `HOPPER_VECTOR` to a local copy. The test checks its SHA-256 before use. A live acceptance run still requires an independently measured GPU deployment, both traders verifying it, and a model evaluation on representative disputes.

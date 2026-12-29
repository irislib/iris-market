# Private escrow review over Nostr

Experimental command-line tool. Both traders opt in. Each gets a fresh hardware proof before sending a statement. The result is advice only. The bot has no wallet, cannot join a funded trade or cosign, and has no access to Market chat history. Use test identities and fictional disputes until the complete deployment has been independently reviewed and tested.

## What to trust

The client uses the locked verifier library locally and offline. It accepts no registry, host or relay as an authority for code, keys or measurements. The two traders must agree independently on a trusted policy directory and the same provider key. Never generate that policy from the server's reply.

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
  "expires": 0
}
```

This example deliberately expires immediately. The other CPU choice is `tdx`. Keep pins with the trusted client installation, outside the writable case data and relay.

The verifier uses embedded config, runtime and platform together. Its registry provenance step is skipped because all references are local. The hardware quote, nonce, register checks, config hash, attested key and device evidence are mandatory. AMD SEV-SNP or Intel TDX certificates and revocation material are checked against the vendor roots. Tests pin those embedded public keys. The client also checks the signature on the same nonce in a single Hopper SPDM 1.1 report against [NVIDIA's device and GH100 fingerprints](https://docs.ndis.nvidia.com/NDIS%20Certificate%20Chains/NDIS%20Device%20Identity.html).

That last check proves a fresh device signature. GPU firmware reference measurements, revocation and confidential-mode enforcement still depend on the independently approved runtime's [NVIDIA verification at boot](https://docs.tinfoil.sh/verification/attestation-architecture). Review that path, the pinned verifier code and its dependencies. Attestation cannot guarantee fair judgments, truthful evidence, uptime or resistance to every hardware or side-channel attack.

## Run a review

Use Node 26 from this directory. The relay must carry live ephemeral events and support messages of at least 25 KiB.

```sh
npm ci --ignore-scripts
node cli.mjs verify "$RELAY" auto "$POLICY"
node cli.mjs verify "$RELAY" "$PROVIDER" "$POLICY"
node cli.mjs submit "$RELAY" "$PROVIDER" "$POLICY" < private-input.json
node cli.mjs status "$RELAY" "$PROVIDER" "$POLICY" < agreement.json
```

`RELAY` is a wss URL. `auto` tries the first responder. Compare the verified provider hex key and configuration with the other party via private chat. A relay can withhold responses or choose among verified instances. Both parties must use the same instance. Each submission or status check requires an explicit `IRIS_MARKET_SECRET_KEY` (hex or nsec) from secure storage. Supply JSON on stdin, preferably by pipe. Keep statements out of shell arguments, logs and source control.

```json
{
  "trade_id": "<trade ID>",
  "terms_hash": "<agreed terms digest>",
  "buyer": "<buyer profile>",
  "seller": "<seller profile>",
  "agreement": "The seller will deliver one blue teapot by Friday.",
  "evidence": "My private statement"
}
```

IDs, digest and profiles are 64 lowercase hex characters. For a Market trade use its existing `terms_hash`. Both sides supply exactly the same four identifiers and agreement text. The tool does not read or authenticate an existing wallet contract. Omit evidence for status. Each text field has a 3000-byte limit. The authenticated trader key determines the role. The first statement per side is final. A different agreement creates a separate case. No inference runs until both submit. Only buyer, seller or abstain can come from the model. The first trader can poll for the outcome. Unknown, waiting, reviewing and unavailable are service states.

## Transport and operation

1. A disposable key signs an ephemeral challenge (experimental kind 21091). The bot obtains a fresh [v3 document from the local socket](https://docs.tinfoil.sh/containers/attestation). It signs the challenge event ID and a fresh double-ratchet invite ID with the [attested Ed25519 key](https://docs.tinfoil.sh/containers/attested-keys). The signature binds the Nostr provider and session to the enclave.
2. Signed replies (21092) reference the request ID. Each carries up to 24,000 base64 characters, at most 64 parts. The client verifies locally, then accepts the authenticated invite with the trader's profile key. The second request carries the signed invite response and a double-ratchet message. The reply returns through the ratchet. Every operation starts over with a new challenge.
3. Only Nostr crosses the application boundary. The attestation socket and vLLM request are inside one VM. Infrastructure provisioning and boot-time collateral retrieval are separate. Relays can see timing, IPs, provider keys, sizes and public attestation material. Even a single outcome or timing may leak information. Never submit money, keys, payment codes or unrelated private data.
4. Requests are online-only. Retry a lost reply using status. Cases expire after one hour in memory. Restarting loses cases and rotates the provider key. The operator can deny service. There is no durable anti-rollback mechanism, abuse protection for a public paid service, or authority to settle a payment.

## Operator and tests

Build with `docker build --platform linux/amd64 .`. Adapt [config.example.json](config.example.json) for a single confidential Hopper GPU. Use separately reproducible and pinned image digests, a GPU runtime with v3 config collateral, a reviewed vLLM image, and a model that fits. Provide ephemeral scratch space as required by that model image. Only the judge can reach the allowlisted relay. The required shim points at an unused port. No public HTTP listener is needed by the protocol. Starting the judge runs `node cli.mjs serve "$RELAY"` and answers Nostr challenges. It requires the real attestation socket and private key mount. There is no test mode in the executable.

`npm test` exercises both sides over a loopback Nostr relay with synthetic attestation and inference, plus policy rejection and manufacturer pins. To also check the [NVIDIA SDK Hopper fixture](https://raw.githubusercontent.com/NVIDIA/attestation-sdk/a67d0552f640d286d458bd30e56bff29bd96ecf1/common-test-data/serialized_test_evidence/hopper_evidence.json), set `HOPPER_VECTOR` to a local copy. The test checks its SHA-256 before use. A live acceptance run still requires an independently measured GPU deployment, both traders verifying it, and a model evaluation on representative disputes.

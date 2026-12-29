import { createHash, X509Certificate, verify } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Verifier, NVIDIA_GPU_EVIDENCE_V1_FORMAT, parseExpectedSevSnp, parseExpectedTdx, toHex } from '@tinfoilsh/verifier'
import { check, hex } from './nostr.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

// NVIDIA NDIS Device Identity, SHA-256 certificate fingerprints. Only the
// GH100 branch under this root is supported, not other NVIDIA device types.
const ROOT = '10:2B:F6:59:D5:41:96:14:C9:D8:E6:AE:CE:BC:80:45:4E:B2:6B:1D:F6:A7:69:AC:72:0B:9A:69:0B:16:7B:48'
const GH100 = '24:71:35:55:DF:10:FC:FD:2C:B8:94:1E:94:A0:64:ED:D1:E1:4E:02:8B:E1:2C:65:23:B2:13:66:94:BB:E5:F5'

// Supplemental direct proof of a fresh device signature. GPU firmware/RIM,
// revocation and confidential-mode appraisal still require the audited
// nvattest boot path in the independently measured runtime.
export function checkHopper(gpu, nonce) {
  check(gpu.arch === 'HOPPER' && gpu.nonce === toHex(nonce) && nonce.length === 32)
  const pem = Buffer.from(gpu.certificate, 'base64').toString('ascii')
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)
  check(blocks?.length === 5)
  const chain = blocks.map(block => new X509Certificate(block))
  check(chain[4].fingerprint256 === ROOT && chain[3].fingerprint256 === GH100)
  for (const [i, cert] of chain.entries()) {
    const issuer = chain[i + 1] ?? cert
    check(cert.ca === (i > 0) && cert.validFromDate <= Date.now() && cert.validToDate > Date.now() &&
      cert.checkIssued(issuer) && cert.verify(issuer.publicKey), 'Invalid NVIDIA certificate chain')
  }
  const key = chain[0].publicKey
  check(key.asymmetricKeyDetails?.namedCurve === 'secp384r1')
  // Hopper SPDM 1.1 GET_MEASUREMENTS (37 bytes including the challenge),
  // MEASUREMENTS (header, records, nonce, opaque data), raw P-384 signature.
  const data = Buffer.from(gpu.evidence, 'base64')
  check(data.readUInt32BE(0) === 0x11e001ff && data.subarray(4, 36).equals(nonce) &&
    data.readUInt16BE(37) === 0x1160 && data[41] > 0, 'Wrong GPU challenge or protocol')
  const lengthOffset = 37 + 8 + data.readUIntLE(42, 3) + 32
  const end = lengthOffset + 2 + data.readUInt16LE(lengthOffset)
  check(data.length === end + 96 && verify('sha384', data.subarray(0, end),
    { key, dsaEncoding: 'ieee-p1363' }, data.subarray(end)), 'Invalid GPU signature')
}

export function workload(config) {
  const { models, containers, security, shim } = config
  check(config.gpus === 1 && shim?.['upstream-container'] === 'judge' && !security?.['allow-unencrypted-nvlink'] &&
    !shim?.['dummy-attestation'] && !shim?.dummy_attestation &&
    containers.length === 2 && containers.every(c => !c.cvm_admin && /@sha256:[0-9a-f]{64}$/.test(c.image)),
    'Require a pinned single-GPU escrow workload')
  const judge = containers.find(c => c.name === 'judge')
  const model = containers.find(c => c.name === 'model')
  check(judge?.networks.includes('internal') && judge.networks.length === 2 &&
    judge.networks.includes('relay') && config.networks.relay.egress === 'allowlist' &&
    judge.attestation === true && judge.keys.includes('escrow-signing') &&
    config['attested-keys'].some(k => k.id === 'escrow-signing' && k.key === 'ed25519'))
  check(models.length === 1 && model?.runtime === 'nvidia' && model.gpus === 'all' &&
    model.networks.length === 1 && model.networks[0] === 'internal' &&
    (config.networks.internal.egress ?? 'closed') === 'closed' &&
    model.models.length === 1 && model.models[0] === models[0].name &&
    model.command.includes('/tinfoil/models/' + models[0].name) &&
    model.command.includes('--disable-log-requests'), 'Require isolated local inference')
  const { repo, mpk } = models[0]
  const root = mpk.split('_')[0]
  check(hex(root) && /^[^@]+@[0-9a-f]{40}$/.test(repo), 'Pin model commit and weight root')
  return { repo, root }
}

// All three inputs come from the trader, never the relay. The local manifest
// fixes the expected CPU launch measurement. Supplying only some artifacts
// would silently delegate the remainder to registry or freshness authorities.
export async function verifierFor(directory) {
  const [config, runtime, platform, policy] = await Promise.all(
    ['config.json', 'runtime.json', 'platform.json', 'policy.json'].map(name => readFile(join(directory, name))))
  const pins = JSON.parse(policy)
  check(pins.config === sha256(config) && pins.runtime === sha256(runtime) && pins.platform === sha256(platform) &&
    Number.isSafeInteger(pins.expires) && pins.expires * 1000 > Date.now(), 'Missing, changed or expired local policy')
  const model = workload(JSON.parse(config))
  check(['sev-snp', 'tdx'].includes(pins.cpu) && /^[a-f0-9]{96}$/.test(pins.measurement),
    'Pin the independently reproduced CPU launch measurement')
  const { snp_launch, tdx_launch } = JSON.parse(runtime).igvm
  check(pins.measurement === (pins.cpu === 'sev-snp' ? snp_launch.measurement : tdx_launch.mrtd),
    'Runtime differs from the independently reproduced measurement')
  const pinnedRegisters = pins.cpu === 'sev-snp'
    ? parseExpectedSevSnp(pins.measurement)
    : parseExpectedTdx(pins.measurement, ...Array(4).fill('0'.repeat(96)))
  const verifier = await Verifier.create({ kind: 'embeddedConfig', bytes: config },
    { pinnedRegisters, artifacts: { kind: 'embeddedArtifacts', runtime, platform } })
  const verify = async (document, nonce) => {
    const bytes = Buffer.from(document, 'base64')
    const { steps, verifiedFacts: facts } = await verifier.verifyV3(bytes, nonce, {})
    check(['envelope', 'quote', 'policy'].every(layer =>
      steps.some(s => s.layer === layer && s.status === 'passed')), 'Missing hardware verification')
    for (const name of ['config', 'runtime', 'platform']) {
      check(facts[name]?.source === 'embedded' && facts[name].digest === pins[name], 'Unexpected trust source')
    }
    // verifyV3 has authenticated the exact device_evidence bytes via REPORT_DATA.
    const devices = JSON.parse(Buffer.from(JSON.parse(bytes).device_evidence, 'base64')).items
    check(devices.length === 1 && devices[0].kind === 'gpu' && devices[0].vendor === 'nvidia' &&
      devices[0].format === NVIDIA_GPU_EVIDENCE_V1_FORMAT, 'Missing GPU evidence')
    checkHopper(devices[0].evidence, nonce)
    return { facts, model, expires: pins.expires }
  }
  return { verify, pins }
}

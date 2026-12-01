// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-audit` — the tamper-evident audit ledger.
 *
 * Decision **D21**: the plan named `@pametan/audit-log`, which is not
 * published (404 on npm). Consistent with D12, D17, and D20, the chain is
 * built in-house; the package has no runtime dependency beyond `node:crypto`.
 *
 * | Concern | Module |
 * |---|---|
 * | Deterministic serialization and the SHA-256 primitive | {@link canonical.ts} |
 * | The append-only hash chain and verification | {@link chain.ts} |
 * | Head checkpoints and expected-head verification | {@link checkpoint.ts} |
 * | Ed25519 signing and the trusted-key keyring | {@link signing.ts} |
 * | The append-only anchor store and the verifier's high-water mark | {@link anchor.ts} |
 * | `metadata_only` / `full_payload` and the event shape | {@link mode.ts} |
 * | The SIEM sink seam and the NDJSON-over-HTTP sink | {@link export.ts} |
 * | The rebuildable query index and the v1 store | {@link query.ts} |
 */

export { CanonicalJsonError, canonicalBytes, canonicalHash, canonicalJson, sha256Hex } from './canonical.ts'

export {
  AuditChain,
  AuditRecordError,
  ChainWalk,
  GENESIS_HASH,
  parseRecord,
  recordHash,
  recordPayload,
  verifyChain,
  verifyChainAsync,
} from './chain.ts'
export type {
  AuditChainOptions,
  AuditRecord,
  ChainHead,
  HashedRecord,
  VerificationReason,
  VerificationResult,
  VerifyOptions,
} from './chain.ts'

export {
  AUDIT_MODES,
  DEFAULT_AUDIT_MODE,
  AuditRedactionError,
  applyMode,
  isAuditMode,
  redactEventFields,
  redactText,
  redactionPolicyHash,
} from './mode.ts'
export type {
  AuditEvent,
  AuditMode,
  AuditOutcome,
  AuditRedactionPolicy,
  DetectorRedactionRule,
  RedactedField,
  RedactedFields,
  RedactedText,
  RedactionDecision,
  RedactionDetector,
  RedactionRule,
  RegexRedactionRule,
} from './mode.ts'

export {
  AuditCheckpointError,
  CHECKPOINT_VERSION,
  checkpointPayload,
  parseCheckpoint,
  publishCheckpoint,
  verifyAgainstCheckpoint,
  verifyCheckpointLog,
} from './checkpoint.ts'
export type {
  AuditCheckpoint,
  CheckpointAlgorithm,
  CheckpointLogReason,
  CheckpointLogResult,
  CheckpointSigner,
  CheckpointVerifier,
  PublishCheckpointOptions,
  VerifyAgainstCheckpointOptions,
} from './checkpoint.ts'

export {
  AuditSigningError,
  CheckpointKeyring,
  Ed25519Signer,
  Ed25519Verifier,
  generateEd25519KeyPair,
  publicKeyFingerprint,
} from './signing.ts'
export type { CheckpointKeyringOptions, Ed25519KeyPair, TrustedKey } from './signing.ts'

export { FileHighWaterMark, JsonlAnchorStore, keyringFromVerifyKeys, loadTrustedAnchor } from './anchor.ts'
export type { AnchorStore, HighWaterMark, HighWaterMarkOutcome } from './anchor.ts'

export {
  AuditExportError,
  MemorySink,
  JsonlAuditSink,
  RotatingJsonlSink,
  NdjsonHttpSink,
  exportToSink,
  fromNdjson,
  streamNdjsonFile,
  toNdjson,
} from './export.ts'
export type {
  AuditSink,
  ExportOptions,
  FetchLike,
  FetchResponseLike,
  NdjsonHttpSinkOptions,
  RotatingJsonlSinkOptions,
} from './export.ts'

export {
  AuditExporter,
  AuditExportGapError,
  AuditLogExportSource,
  ChainExportSource,
  InMemoryExportCursorStore,
  JsonFileExportCursorStore,
  DEFAULT_EXPORT_BATCH_SIZE,
} from './exporter.ts'
export type {
  AuditExporterOptions,
  AuditExportSource,
  AuditLogExportSourceOptions,
  ExportCursor,
  ExportCursorStore,
  ExportWindow,
  JsonFileExportCursorStoreOptions,
} from './exporter.ts'

export {
  AuditPublisher,
  DEFAULT_CHECKPOINT_EVERY_RECORDS,
} from './publisher.ts'
export type { AuditPublisherOptions, CheckpointPolicy } from './publisher.ts'

export {
  SIEM_KID_HEADER,
  SIEM_SIGNATURE_HEADER,
  ElasticBulkSink,
  KafkaSink,
  LokiSink,
  SplunkHecSink,
  batchSignaturePayload,
  verifyBatchSignature,
} from './siem.ts'
export type {
  ElasticBulkSinkOptions,
  HttpSiemOptions,
  KafkaMessage,
  KafkaProducerLike,
  KafkaSinkOptions,
  LokiSinkOptions,
  SiemBatchSignatureOptions,
  SiemBatchSigner,
  SiemFetch,
  SiemResponse,
  SplunkHecSinkOptions,
} from './siem.ts'

export { InMemoryAuditStore, WindowedAuditStore, rebuild } from './query.ts'
export type { AuditFilter, AuditIndex, AuditWindowBoundary, WindowedAuditStoreOptions } from './query.ts'

// --- Streaming reader, segment rotation and their types ----------------------
export { AuditLogReader, listSegments } from './reader.ts'
export type { AuditLogReaderOptions, AuditSegment } from './reader.ts'
export {
  DEFAULT_ROTATION_DAYS,
  DEFAULT_ROTATION_MAX_BYTES,
  LEGACY_SEGMENT,
  MAX_SEGMENT_SUFFIX,
  RotationPolicy,
  parseSegmentName,
  periodOf,
  segmentName,
} from './rotation.ts'
export type { RotateDecision, RotationOptions, SegmentId } from './rotation.ts'

// --- The trusted-prefix startup verifier -------------------------------------
export {
  checkAnchorCoverage,
  trustedHeadFromCheckpoint,
} from './checkpoint.ts'
export type {
  AnchorCoverageOptions,
  AnchorCoverageResult,
  TrustedCheckpointOptions,
  TrustedCheckpointResult,
  UntrustedCheckpointReason,
} from './checkpoint.ts'
export type {
  LoadTrustedAnchorOptions,
  TrustedAnchorReason,
  TrustedAnchorResult,
} from './anchor.ts'

// --- Anchor retention, hold and key lifetime ---------------------------------
export {
  ANCHOR_RETENTION_EVENT_TYPE,
  DEFAULT_RETENTION,
  DEFAULT_RETENTION_STATE,
  RetentionError,
  assertVerifyKeyRetention,
  changeRetention,
  pruneAnchors,
  pruneAnchorsFromStore,
  referencedKids,
  refuseKeyRemoval,
  retentionAuditEvent,
} from './retention.ts'
export type {
  CreateSpine,
  PruneAnchorsOptions,
  PruneFromStoreOptions,
  PrunePlan,
  RetentionAction,
  RetentionChange,
  RetentionFailure,
  RetentionPolicy,
  RetentionReport,
  RetentionState,
  SpineRequest,
  VerifyKey,
} from './retention.ts'

// --- The signed portable evidence pack -------------------------------------
export {
  EVIDENCE_PACK_MANIFEST_PATH,
  EVIDENCE_PACK_VERSION,
  EvidencePackError,
  buildEvidencePack,
  evidencePackSigningPayload,
  verifyEvidencePackManifest,
  writeEvidencePack,
} from './pack.ts'
export type {
  BuildEvidencePackOptions,
  EvidencePack,
  EvidencePackManifest,
  EvidencePackMember,
  EvidencePackVerifyReason,
  EvidencePackVerifyResult,
} from './pack.ts'

// --- The external record ingest port (adapter deferred) --------------------
export {
  EXTERNAL_INGEST_EVENT_TYPE,
  EXTERNAL_INGEST_MARKER,
  EXTERNAL_METADATA_NAMESPACE,
  EXTERNAL_PROVENANCE_KEY,
  ExternalRecordError,
  ingestExternalRecords,
  mapExternalRecord,
} from './ingest.ts'
export type {
  ExternalAuditRecord,
  ExternalIngestOptions,
  ExternalProvenance,
  ExternalRecordRejection,
} from './ingest.ts'

// --- Clause-level control binding ------------------------------------------
export {
  COMPLIANCE_VERDICTS,
  ControlMapError,
  compileControlMap,
  controlMapHash,
  controlMapPayload,
  parseSignedControlMap,
  resolveControl,
  signControlMap,
  verifyControlMap,
} from './control-map.ts'
export type {
  CompiledControlMap,
  ComplianceVerdict,
  ControlFact,
  ControlMapDocument,
  ControlMapSignature,
  ControlMapSigner,
  ControlMapVerifyReason,
  ControlMapVerifyResult,
  ControlMapVerifier,
  ControlRequirement,
  ControlResolutionFacts,
  ControlRule,
  SignedControlMap,
} from './control-map.ts'

// --- The signed GatewayConfigBundle envelope ------------------
export {
  BUNDLE_SIGNATURE_PREFIX,
  BUNDLE_SECTION_APPLY_CLASS,
  DEFAULT_REQUIRED_BUNDLE_SECTIONS,
  GATEWAY_BUNDLE_FORMAT,
  GATEWAY_BUNDLE_SECTION_KEYS,
  compileGatewayBundle,
  gatewayBundleGeneration,
  gatewayBundleUnsignedPayload,
  sectionDigest,
  verifyGatewayBundle,
} from './gateway-bundle.ts'
export type {
  ApplyClass,
  ArtifactDependency,
  BundleRefusalCode,
  BundleSection,
  BundleSectionKey,
  BundleSectionStatus,
  GatewayBundleCheck,
  GatewayBundleSigner,
  GatewayBundleVerifier,
  GatewayConfigBundle,
  UnsignedGatewayConfigBundle,
  VerifyGatewayBundleOptions,
} from './gateway-bundle.ts'

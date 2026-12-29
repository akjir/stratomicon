# NOM Synchronization Specification

**Version:** 1.0.0
**Status:** Final (companion specification to [NOM Base 1.0.0](nom-base-spec.md))
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec.md))

This specification defines deterministic, rule-blind synchronization semantics for `NOM 1.0.0` files on top of [NOM Base](nom-base-spec.md). It is implementation-agnostic and specifies synchronization conformance roles, decoupled Entity and Top-Level Block sync boundaries, header `modified` revision advancement, `deleted` tombstone retention and save-time expiry pruning, the six-step commutative reconciliation pipeline, transport and storage independence, graceful degradation, and Layer 2 block-internal merge constraints.

Base lexical syntax, four-level structural framing, identifier generation, canonical addressing, resource bounds, and canonical byte serialization are defined in [NOM Base](nom-base-spec.md). Concrete entity schemas, domain field types, inline syntax, and transport or storage engines (such as WebDAV sync) are out of scope here.

## Table of Contents

- [1. Scope, Conformance, and Synchronization Boundaries](#1-scope-conformance-and-synchronization-boundaries)
  - [1.1 Design Principles](#11-design-principles)
  - [1.2 Normative Conventions, Base Dependency, and Rule Identifiers (`NOM-SYNC-001`)](#12-normative-conventions-base-dependency-and-rule-identifiers-nom-sync-001)
  - [1.3 Conformance Roles (`NOM-SYNC-002`)](#13-conformance-roles-nom-sync-002)
  - [1.4 Sync Boundaries and Strict Isolation Invariant (`NOM-SYNC-003`)](#14-sync-boundaries-and-strict-isolation-invariant-nom-sync-003)
- [2. Header `modified` Revision Rules](#2-header-modified-revision-rules)
  - [2.1 UTC Timestamp Arithmetic and Overflow Handling (`NOM-SYNC-004`)](#21-utc-timestamp-arithmetic-and-overflow-handling-nom-sync-004)
  - [2.2 Local Authoring and Mutation Revision Rules (`NOM-SYNC-005`)](#22-local-authoring-and-mutation-revision-rules-nom-sync-005)
  - [2.3 Deterministic Merge Revision Assignment (`NOM-SYNC-006`)](#23-deterministic-merge-revision-assignment-nom-sync-006)
- [3. `deleted` Tombstone Lifecycle and Save-Time Expiry Pruning](#3-deleted-tombstone-lifecycle-and-save-time-expiry-pruning)
  - [3.1 Retention Parameter and Recording Top-Level Block Deletions (`NOM-SYNC-007`)](#31-retention-parameter-and-recording-top-level-block-deletions-nom-sync-007)
  - [3.2 Expiry Evaluation, Save-Time Pruning, and Active Tombstone Protection (`NOM-SYNC-008`)](#32-expiry-evaluation-save-time-pruning-and-active-tombstone-protection-nom-sync-008)
- [4. Deterministic Reconciliation Pipeline](#4-deterministic-reconciliation-pipeline)
  - [4.1 Function Signature, Input Domains, and Algebraic Invariants (`NOM-SYNC-009`)](#41-function-signature-input-domains-and-algebraic-invariants-nom-sync-009)
  - [4.2 Step 1: Input Validation, Parameters, and Identity Gate (`NOM-SYNC-010`)](#42-step-1-input-validation-parameters-and-identity-gate-nom-sync-010)
  - [4.3 Step 2: Active Tombstones and `DeletionConflict` Screening (`NOM-SYNC-011`)](#43-step-2-active-tombstones-and-deletionconflict-screening-nom-sync-011)
  - [4.4 Step 3: Entity Metadata Reconciliation (`NOM-SYNC-012`)](#44-step-3-entity-metadata-reconciliation-nom-sync-012)
  - [4.5 Step 4: Independent Surviving Top-Level Block Content Reconciliation (`NOM-SYNC-013`)](#45-step-4-independent-surviving-top-level-block-content-reconciliation-nom-sync-013)
  - [4.6 Step 5: Surviving Top-Level Block Order Reconciliation and Entity Revision (`NOM-SYNC-014`)](#46-step-5-surviving-top-level-block-order-reconciliation-and-entity-revision-nom-sync-014)
  - [4.7 Step 6: Complete Candidate Validation and Canonical Serialization (`NOM-SYNC-015`)](#47-step-6-complete-candidate-validation-and-canonical-serialization-nom-sync-015)
- [5. Transport Independence, Graceful Degradation, and Layer 2 Merge Rules](#5-transport-independence-graceful-degradation-and-layer-2-merge-rules)
  - [5.1 Transport and Storage Independence (`NOM-SYNC-016`)](#51-transport-and-storage-independence-nom-sync-016)
  - [5.2 Graceful Degradation and Layer 2 Block-Internal Merge Contract (`NOM-SYNC-017`)](#52-graceful-degradation-and-layer-2-block-internal-merge-contract-nom-sync-017)
- [Appendix A: Synchronization Outcomes, Error Codes, and Rule ID Index](#appendix-a-synchronization-outcomes-error-codes-and-rule-id-index)
  - [A.1 Synchronization Outcomes and Reused Base Error Codes (`NOM-SYNC-ERR-001`)](#a1-synchronization-outcomes-and-reused-base-error-codes-nom-sync-err-001)
  - [A.2 Normative Rule ID Index (`NOM-SYNC-TRACE-001`)](#a2-normative-rule-id-index-nom-sync-trace-001)
- [Appendix B: Worked Synchronization Examples *(Informative)*](#appendix-b-worked-synchronization-examples-informative)

## 1. Scope, Conformance, and Synchronization Boundaries

`NOM Sync` defines how independent replicas create, mutate, tombstone, prune, and reconcile single-Entity `NOM 1.0.0` files without hidden metadata, external schemas, or transport coupling.

### 1.1 Design Principles

1. **Dual Sync Granularity:** Top-Level Blocks reconcile independently by `<block_id>` using per-block header `<modified_utc>` (covering directive, Top-Level Block header attributes, fields, and nested sub-blocks), while Entity header attributes, direct Entity Fields, and live Top-Level Block ordering reconcile separately under Entity `<modified_utc>`.
2. **Strict Boundary Isolation:** Editing content inside one Top-Level Block never advances Entity `modified` or sibling block timestamps; editing Entity metadata, reordering blocks, or pruning expired tombstones never advances unrelated block timestamps.
3. **Pure, Deterministic, Commutative Reconciliation:** Given identical inputs `(B?, L, R, now_utc, retention_days, resolutions?)`, any two conforming Reconcilers produce byte-for-byte identical canonical output regardless of `L`/`R` argument order.
4. **Explicit Time and Retention Parameters:** Reconciliation never reads ambient wall-clock time. Tombstone retention (`retention_days`) is supplied explicitly by the host or caller and is never persisted inside `.nom` files.
5. **Conservative Conflict Escalation:** Concurrent edit-versus-delete ambiguities escalate to explicit `DeletionConflict` resolution rather than silently discarding live edits; mismatched Entity identities abort with `EntityMismatch`; `NOM Base` validation or bound failures withhold publication atomically.
6. **Transport Independence and Graceful Degradation:** Synchronization operates purely on decoded `NOM Base` trees and degrades cleanly to rule-blind reconciliation whenever no Layer 2 Entity Specification is loaded.

### 1.2 Normative Conventions, Base Dependency, and Rule Identifiers (`NOM-SYNC-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, and `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec.md#12-normative-conventions-and-rule-identifiers-nom-meta-001). Sections marked `*(Informative)*` do not override normative rules.

This specification depends normatively on `NOM 1.0.0` as defined in [NOM Base](nom-base-spec.md), specifically:

- Decoded base model (`FileNode`, `EntityNode`, `BlockNode`, `FieldNode`) and Layer 1 structural equality ([`NOM-MODEL-002`](nom-base-spec.md#22-four-level-base-model-and-optional-deleted-block-nom-model-002), [`NOM-MODEL-003`](nom-base-spec.md#23-decoded-base-tree-and-structural-equality-nom-model-003));
- Read-only load neutrality ([`NOM-MODEL-001`](nom-base-spec.md#21-processing-stages-nom-model-001));
- Identifier syntax and intra-file uniqueness/disjointness ([`NOM-ID-001`](nom-base-spec.md#41-hybrid-identifiers-and-entity-id-generation-nom-id-001), [`NOM-ID-002`](nom-base-spec.md#42-uniqueness-scopes-nom-id-002));
- Base UTC timestamps and uniform `86_400`-second calendar arithmetic ([`NOM-TYPE-001`](nom-base-spec.md#51-base-value-primitives-nom-type-001));
- Validation contract, resource bounds, canonical serialization, and base error codes ([`NOM-VAL-001`](nom-base-spec.md#52-validation-contract-and-error-reporting-nom-val-001), [`NOM-VAL-002`](nom-base-spec.md#53-base-resource-bounds-nom-val-002), [`NOM-SER-001`](nom-base-spec.md#61-canonical-serialization-contract-nom-ser-001), [`NOM-SER-002`](nom-base-spec.md#62-byte-level-formatting-and-order-preservation-nom-ser-002), [`NOM-ERR-001`](nom-base-spec.md#a1-base-error-codes-nom-err-001)).

Cohesive normative rules carry chapter-independent identifiers of the form `NOM-SYNC-*`, indexed in [Appendix A.2](#a2-normative-rule-id-index-nom-sync-trace-001). Moving or renumbering sections MUST NOT alter locked Rule IDs, and Rule IDs MUST NOT be reassigned to unrelated semantics.

### 1.3 Conformance Roles (`NOM-SYNC-002`)

An implementation conforms to one or more roles below and MUST satisfy every normative section assigned to each claimed role without weakening mandatory checks, outcomes, error codes, or `NOM Base` bounds:

| Role | Responsibility | Required Normative Sections |
| :--- | :--- | :--- |
| **Sync-Aware Writer** | Create, mutate, tombstone, prune expired `deleted` entries, and save `NOM 1.0.0` files in accordance with dual sync granularity and revision isolation without implementing reconciliation. | `NOM Base` **Base Reader** and **Canonical Serializer** (`NOM-CONF-001`); Sections 1.2 to 1.4, 2.1, 2.2, 3, 5.2 (graceful degradation); Appendix A.1 |
| **Reconciler** | Execute the pure, deterministic, commutative six-step reconciliation pipeline over `(B?, L, R, now_utc, retention_days, resolutions?)` and validate canonical candidates before publication. | `NOM Base` **Base Reader** and **Canonical Serializer** (`NOM-CONF-001`); Sections 1.2 to 1.4, 2.1, 2.3, 3.1 (`retention_days` parameter), 3.2 (expiry and pruning), 4, 5; Appendix A.1 |
| **Layer 2 Merge Extension *(Extension Role)*** | Provide external Layer 2 block-internal merge rules for specific `<block_directive>` values invoked during Step 4 of reconciliation while preserving determinism and graceful degradation. | Sections 1.2, 1.4, 2.1, 5.2 |

An authoring application that both edits and reconciles `.nom` files claims both **Sync-Aware Writer** and **Reconciler**.

### 1.4 Sync Boundaries and Strict Isolation Invariant (`NOM-SYNC-003`)

Synchronization inside a single `.nom` file operates across three decoupled boundaries:

| Boundary | Model Scope (`NOM-MODEL-002`) | Tracking Metadata | Primary Sync Semantics |
| :--- | :--- | :--- | :--- |
| **1. Top-Level Block Content** | Each direct Block child of Entity (`depth == 2` body), its header `attributes`, and its entire Nested Sub-Block tree (`depth` `3..=8`). | Block header `<modified_utc>` | Primary content sync unit; reconciles independently by `<block_id>`. |
| **2. Entity Metadata and Block List** | Entity header `attributes`, direct Entity Fields (`depth == 1` Fields), and the ordered list of live Top-Level Block IDs (`Entity.blocks` membership and order). | Entity header `<modified_utc>` | Tracks Entity-level metadata and Top-Level Block additions, removals, and reordering. |
| **3. Tombstone Container (`deleted`)** | Trailing root `deleted { ... }` block listing `block <block_id> <deleted_at_utc>` records. | Per-entry `<deleted_at_utc>` | Propagates recent Top-Level Block deletions across offline replicas until expiry. |

All conforming implementations MUST enforce these invariants:

1. **Strict Isolation Invariant:**
   - Editing `<block_directive>`, Top-Level Block header `attributes`, direct Fields, or Nested Sub-Blocks (additions, edits, deletions, or reordering at `depth` `3..=8`) inside an existing Top-Level Block MUST advance ONLY that Top-Level Block's `modified` and MUST NOT advance `Entity.modified` or any other Top-Level Block's `modified`.
   - Editing Entity header `attributes`, direct Entity Fields, or adding, removing, or reordering Top-Level Blocks MUST advance `Entity.modified` and MUST NOT advance any other surviving live Top-Level Block's `modified`.
   - Save-time expiry pruning of `deleted` entries, or merging differing `deleted` sets without changing Entity header `attributes`, Entity Fields, or live Top-Level Block IDs, MUST NOT advance `Entity.modified` or any live Top-Level Block's `modified`.
2. **Cross-Boundary Timestamp Independence:** `NOM Sync` imposes no ordering constraint between `Entity.modified`, individual Top-Level Block `modified` timestamps, and `deleted` `<deleted_at_utc>` timestamps. Implementations MUST NOT reject a file or advance timestamps solely because a Top-Level Block or tombstone timestamp is later than `Entity.modified`, or vice versa.
3. **Synchronized Entity Identity Immutability:** `<entity_id>` is immutable (`NOM-ID-001`), and `<entity_directive>` is part of the reconciliation identity gate (`NOM-SYNC-010`). Sync-Aware Writers MUST NOT mutate `<entity_id>` or `<entity_directive>` in place on a synchronized file; changing Entity type requires creating a new Entity or performing an out-of-band migration.

## 2. Header `modified` Revision Rules

### 2.1 UTC Timestamp Arithmetic and Overflow Handling (`NOM-SYNC-004`)

Every header `<modified_utc>`, every `deleted` `<deleted_at_utc>`, and every caller-supplied `now_utc` parameter MUST be a valid proleptic Gregorian UTC instant in `0001-01-01T00:00:00Z..=9999-12-31T23:59:59Z` (`NOM-TYPE-001`). If a caller passes an invalid or out-of-range `now_utc` to any mutation, pruning, or reconciliation operation, the operation MUST fail with `InvalidTimestamp` without mutating state.

All timestamp comparisons, additions, and differences MUST operate on exact signed integer UTC seconds over uniform `86_400`-second days without leap seconds (`to_utc_seconds(ts)`):

- **Comparison:** `t1 < t2`, `t1 <= t2`, `t1 == t2`, `max(t1, t2)` compare `to_utc_seconds(t1)` and `to_utc_seconds(t2)`.
- **Difference:** `to_utc_seconds(t2) - to_utc_seconds(t1)` MUST use signed integer arithmetic capable of representing negative differences without underflow or wraparound (for example when `t1 > t2` due to device clock skew).
- **Advancement Overflow:** Any `+ 1 second` advancement whose result exceeds `9999-12-31T23:59:59Z` MUST fail with `InvalidTimestamp` without mutating state. Preserving `9999-12-31T23:59:59Z` unchanged when no `+ 1 second` advancement is required succeeds.

### 2.2 Local Authoring and Mutation Revision Rules (`NOM-SYNC-005`)

A **Sync-Aware Writer** performing an atomic creation or mutation transaction at explicit UTC instant `now_utc` MUST maintain header `modified` timestamps as follows:

1. **Creation:**
   - When creating a new Entity, set `Entity.modified = now_utc`.
   - When creating a new Top-Level Block (either inside a newly created Entity or added to an existing Entity), set `block.modified = now_utc`.
2. **Entity-Level Mutation:**
   - If the transaction modifies Entity header `attributes` or direct Entity Fields (by Layer 1 structural equality `NOM-MODEL-003`) or modifies the ordered list of live Top-Level Block IDs (adding, removing, or reordering one or more Top-Level Blocks), advance `Entity.modified` once for the transaction:
     ```text
     new_modified = max(now_utc, previous_entity_modified + 1 second)
     ```
   - Adding, removing, or reordering Top-Level Blocks MUST NOT advance any other existing Top-Level Block's `modified`.
3. **Top-Level Block Mutation:**
   - For each existing Top-Level Block whose payload `(directive, id, attributes, children)` changes (by Layer 1 structural equality `NOM-MODEL-003`, including changing `<block_directive>`, changing Top-Level Block header `attributes`, changing direct Fields, or adding, editing, deleting, or reordering any Nested Sub-Block at `depth` `3..=8`), advance that block's `modified` once for the transaction:
     ```text
     new_modified = max(now_utc, previous_block_modified + 1 second)
     ```
   - This mutation MUST NOT advance `Entity.modified` or any other Top-Level Block's `modified`.
4. **No-Op Preservation:**
   - If a save transaction leaves `(Entity.attributes, Entity.fields, live Top-Level Block ID order)` structurally unchanged (`NOM-MODEL-003`), the writer MUST preserve `Entity.modified` unchanged (for example during re-canonicalization, comment stripping, or save-time tombstone expiry pruning).
   - If a save transaction leaves a Top-Level Block's payload `(directive, id, attributes, children)` structurally unchanged (`NOM-MODEL-003`), the writer MUST preserve that Top-Level Block's `modified` unchanged.
5. **Nested Sub-Block Neutrality:**
   - Nested Sub-Blocks (`depth` `3..=8` body) carry no base `modified` header (`NOM-MODEL-002`). Any `modified` or `created` Field appearing inside an Entity or Block body is ordinary Layer 2 data and MUST NOT be treated as a base revision timestamp by Layer 1 sync logic.

### 2.3 Deterministic Merge Revision Assignment (`NOM-SYNC-006`)

During reconciliation (`NOM-SYNC-013` and `NOM-SYNC-014`), final `modified` assignment for reconciled two-sided units (the Entity, and each surviving Top-Level Block present in both `L` and `R`) is strictly **clock-free** (never consulting `now_utc`).

Given reconciled inputs `{L, R}` for the sync unit, let `M = max(L.modified, R.modified)` and define each unit's **normalized state** using Layer 1 structural equality (`NOM-MODEL-003`):

- **Entity unit:** Each input `X in {L, R}` has normalized state `(X.entity.attributes, X.entity.fields, live_ids(X))`, where `live_ids(X)` is the full ordered list of live Top-Level Block IDs in `X.entity.blocks` (not filtered to `S`). The reconciled target is `merged_state = (final_attributes, final_fields, final_order)`.
- **Two-sided Top-Level Block unit (`<block_id>` live in both `L` and `R`):** Each input `X in {L, R}` has normalized state `payload(X[id]) = (X[id].directive, X[id].id, X[id].attributes, X[id].children)`. The reconciled target is `merged_state = merged_payload`.

Assign the reconciled `modified` timestamp as follows:

1. **Idempotence and Unchanged-Winner Preservation:** If **every** input `X in {L, R}` satisfying `X.modified == M` has normalized state structurally equal (`NOM-MODEL-003`) to `merged_state`, preserve `M` unchanged.
2. **Divergence or Synthesis Advancement:** Otherwise (some input at timestamp `M` differs from `merged_state`, including equal-timestamp concurrent divergence, clock-skewed 3-way overrides, or synthesized merges), set:
   ```text
   merged_modified = M + 1 second
   ```
   (failing with `InvalidTimestamp` if `M == 9999-12-31T23:59:59Z`).

#### Merge Revision Cases *(Informative)*

| Input Timestamps (`L.modified`, `R.modified`) | Inputs at `M = max(L, R)` Matching `merged_state` | Assigned `merged_modified` | Typical Scenario |
| :--- | :--- | :--- | :--- |
| `L == R` (`M = L`), `state(L) == state(R) == merged_state` | Both `L` and `R` | `M` (preserved) | Identical states or fixed-point re-reconciliation. |
| `L < R` (`M = R`), `state(R) == merged_state` | `R` (the unique input at `M`) | `M` (preserved) | Fast-forward or clean LWW winner `R`. |
| `L == R` (`M = L`), `state(L) != state(R)` | At most one side matches `merged_state` | `M + 1 second` | Equal-timestamp concurrent divergence (tie-broken). |
| `L < R` (`M = R`), `state(R) != merged_state` | Neither matches at `M` (`R` differs) | `M + 1 second` | Synthesized Layer 2/order merge, or 3-way override under clock skew. |

## 3. `deleted` Tombstone Lifecycle and Save-Time Expiry Pruning

### 3.1 Retention Parameter and Recording Top-Level Block Deletions (`NOM-SYNC-007`)

Tombstone retention is configured as an explicit host or caller parameter `retention_days`:

- **Domain and Default:** `retention_days` MUST be an integer in `1..=3650` (inclusive), defaulting to `30` when omitted by a caller API. Any `retention_days` value outside `1..=3650` MUST fail with `InvalidRetentionDays` before mutating state.
- **Not Stored in `.nom`:** `retention_days` is never encoded inside `.nom` files (`NOM-MODEL-002`).

When a **Sync-Aware Writer** deletes a live Top-Level Block `<block_id>` at explicit UTC instant `now_utc`:

1. Remove `<block_id>` from `Entity.blocks`.
2. Advance `Entity.modified` per `NOM-SYNC-005` Step 2 (`max(now_utc, previous_entity_modified + 1 second)`).
3. Insert `block <block_id> <deleted_at>` into `deleted`, where:
   ```text
   deleted_at = max(now_utc, block.modified + 1 second)
   ```
   (failing with `InvalidTimestamp` if `block.modified + 1 second` overflows `9999-12-31T23:59:59Z`).
4. Do NOT advance any other live Top-Level Block's `modified`.
5. **Nested Sub-Block Deletions Excluded:** Deleting a Nested Sub-Block (`depth` `3..=8`) is an edit to its enclosing Top-Level Block (`NOM-SYNC-005` Step 3) and MUST NOT insert an entry into `deleted`.
6. **Active Tombstone Bound Preservation:** After pruning expired entries (`NOM-SYNC-008`), if the total number of active tombstones (including newly recorded deletions) exceeds `MAX_DELETED_RECORDS` (`4_096`, `NOM-VAL-002`), the save or mutation MUST fail with `LimitExceeded` without mutating storage. Implementations MUST NOT silently evict active tombstones to stay under `MAX_DELETED_RECORDS`.

### 3.2 Expiry Evaluation, Save-Time Pruning, and Active Tombstone Protection (`NOM-SYNC-008`)

1. **Read-Only Load Preservation:** Consistent with `NOM Base` (`NOM-MODEL-001`), read-only loading MUST preserve all `deleted` entries verbatim regardless of age and MUST NOT evaluate expiry or mutate storage.
2. **Expiry Predicate:** Given explicit `(now_utc, retention_days)`, a `deleted` entry `(block_id, deleted_at)` is **expired** if and only if (in exact signed proleptic Gregorian UTC seconds on uniform `86_400`-second days, `NOM-SYNC-004`):
   ```text
   to_utc_seconds(now_utc) - to_utc_seconds(deleted_at) >= retention_days * 86_400
   ```
   and **active** otherwise. When `deleted_at > now_utc` (negative difference due to clock skew), the entry is **active** and MUST NOT expire early.
3. **Save-Time and Reconciliation Pruning:** During save, mutation publication, or reconciliation at `(now_utc, retention_days)`, remove all expired entries from `deleted`. Pruning expired entries MUST NOT advance `Entity.modified` or any live Top-Level Block's `modified`. When zero entries remain after pruning, Canonical Serialization omits the `deleted` block (`NOM-SER-002`).
4. **Post-Expiry Semantics:** Once a tombstone expires and is pruned, the file retains no record of that `<block_id>`. If an offline replica that still carries that Top-Level Block later synchronizes, the block reconciles as a newly added Top-Level Block (Reconcilers never synthesize tombstones from baseline `B`, `NOM-SYNC-011`).
5. **Active Tombstone Protection (No ID Reuse):**
   - When creating a new Top-Level Block, a Sync-Aware Writer MUST NOT assign any `<block_id>` present in active `deleted` entries and MUST NOT remove an active tombstone to make its `<block_id>` available.
   - Expired tombstones pruned during save no longer occupy `deleted`; every persisted `FileNode` MUST satisfy `NOM Base` disjointness between live Top-Level Block IDs and `deleted` (`DuplicateIdentifier`, `NOM-ID-002`).

> [!NOTE]
> Hosts synchronizing the same Vault across multiple devices should configure consistent `retention_days` values so tombstones pruned on a shorter-retention device are not repeatedly reintroduced by a longer-retention device during the difference window.

## 4. Deterministic Reconciliation Pipeline

### 4.1 Function Signature, Input Domains, and Algebraic Invariants (`NOM-SYNC-009`)

Reconciliation is defined as a pure, side-effect-free function:

```text
reconcile(B?, L, R, now_utc, retention_days = 30, resolutions?)
    -> Reconciled(FileNode) | EntityMismatch | DeletionConflict(block_ids) | Error
```

**Input Domains:**

- `B?` *(optional)*: Common ancestor baseline `FileNode` (`None` for 2-way reconciliation, `Some(B)` for 3-way reconciliation).
- `L`, `R` *(required)*: Two `FileNode` snapshots (conventionally local and remote) to reconcile.
- `now_utc` *(required)*: Explicit UTC instant (`NOM-TYPE-001`) used for tombstone expiry evaluation (`NOM-SYNC-008`) and `DeletionConflict` resolution timestamps (`NOM-SYNC-011`).
- `retention_days` *(optional, default `30`)*: Integer in `1..=3650` (`NOM-SYNC-007`).
- `resolutions?` *(optional)*: Map `Map<block_id, Delete | Keep>` supplying explicit user decisions for conflicting `<block_id>`s from Step 2.

**Output Outcomes:**

- `Reconciled(FileNode)`: A complete `FileNode` validated against all `NOM Base` rules whose canonical UTF-8 serialization (`NOM-SER-001`, `NOM-SER-002`) satisfies every `NOM-VAL-002` bound.
- `EntityMismatch`: Inputs disagree on `<entity_id>` or `<entity_directive>`. Publication is withheld.
- `DeletionConflict(block_ids)`: One or more live-versus-tombstone conflicts lack entries in `resolutions`; returns the non-empty list of all unresolved `<block_id>`s sorted by ascending unsigned ASCII byte order. Publication is withheld.
- `Error`: Parameter error (`InvalidRetentionDays`) or reused `NOM Base` error code (`NOM-ERR-001`, such as `InvalidTimestamp`, `InvalidIdentifier`, or `LimitExceeded`). Publication is withheld.

**Mandatory Algebraic Invariants:** For all valid `NOM Base` inputs `B?`, `L`, `R` and valid parameters `(now_utc, retention_days, resolutions?)`, every conforming Reconciler MUST guarantee:

1. **Purity and Determinism:** Zero storage mutations, zero ambient wall-clock reads, zero randomness; repeated calls with equal inputs produce structurally equal `FileNode`s (`NOM-MODEL-003`) with byte-identical canonical UTF-8 output, or identical non-`Reconciled` outcomes.
2. **Commutativity:**
   ```text
   reconcile(B?, L, R, now_utc, retention_days, resolutions?)
       == reconcile(B?, R, L, now_utc, retention_days, resolutions?)
   ```
   Both calls MUST return the same variant, identical `DeletionConflict` lists or error codes, and byte-identical canonical UTF-8 output on `Reconciled`.
3. **Self-Reconciliation and Fixed-Point Idempotence:**
   - For any valid `FileNode` `X` (matching `B`'s identity when `B` is present, and canonically serializable within `NOM-VAL-002`), `reconcile(B?, X, X, now_utc, retention_days)` returns `Reconciled(X')` where `X'.entity` is structurally equal (`NOM-MODEL-003`) to `X.entity` (preserving `Entity.modified` and every `block.modified` verbatim) and `X'.deleted` equals `X.deleted` with expired entries removed.
   - Whenever `reconcile(B?, L, R, now_utc, retention_days, resolutions?)` returns `Reconciled(M)`, `reconcile(B?, M, M, now_utc, retention_days)` MUST return `Reconciled(M)` with byte-identical canonical UTF-8 output.

A conforming Reconciler MUST execute Steps 1 through 6 below in order.

### 4.2 Step 1: Input Validation, Parameters, and Identity Gate (`NOM-SYNC-010`)

Before running reconciliation logic, the Reconciler MUST validate parameters, snapshots, and identity in deterministic order and abort without mutating storage on any failure:

1. **Parameter Validity:**
   - Reject invalid or out-of-range `now_utc` with `InvalidTimestamp`.
   - Reject `retention_days` outside `1..=3650` with `InvalidRetentionDays`.
   - If `resolutions` is provided, verify every key against safe-ASCII `<block_id>` rules (`NOM-ID-001`, `NOM-VAL-002`): reject keys exceeding `MAX_IDENTIFIER_LENGTH` (`64` bytes) with `LimitExceeded` before allocating beyond the bound, and reject empty keys or keys of `1..=64` bytes containing characters outside `[0-9A-Za-z_-]` with `InvalidIdentifier`.
2. **Base Snapshot Validity:** Verify that `L`, `R`, and (when present) `B` are valid `NOM 1.0.0` `FileNode`s conforming to `NOM Base`. Implementations accepting raw UTF-8 byte streams directly MUST decode them with a conforming Base Reader (`NOM-COMPAT-001`, `NOM-MODEL-002`, `NOM-ID-001`, `NOM-ID-002`, `NOM-TYPE-001`, `NOM-VAL-001`, `NOM-VAL-002`). Implementations accepting pre-constructed in-memory `FileNode` values directly MUST validate them against the complete in-memory model rules of `NOM-SER-001` (`nomVersion == "1.0.0"`, valid directive names with `entity.directive != "deleted"`, valid IDs and intra-file uniqueness/disjointness, valid UTC timestamps, mandatory `modified` on Entity and Top-Level Blocks and absent on Nested Sub-Blocks, valid `0..=MAX_HEADER_ATTRS` `<attr-key>=<attr-value>` header attributes on Entity and Top-Level Blocks and empty `attributes` on Nested Sub-Blocks, non-empty Field argument lists, lexically valid `BareWord` tokens, and `QuotedString` values free of `NOM-LEX-001` forbidden scalars) and structural `NOM-VAL-002` bounds (`MAX_NESTING_DEPTH`, `MAX_BLOCKS_PER_FILE`, `MAX_STMTS_PER_BLOCK`, `MAX_DELETED_RECORDS`, `MAX_ARGS_PER_STMT`, `MAX_HEADER_ATTRS`, `MAX_HEADER_ATTR_VALUE_LENGTH`, `MAX_IDENTIFIER_LENGTH`, and unescaped `MAX_TOKEN_BYTES` where `BareWord` length `<= 65_536` and `QuotedString` decoded length `+ 2 <= 65_536`), while canonical serialized UTF-8 output byte bounds (`MAX_FILE_BYTES` and escape-expanded `MAX_TOKEN_BYTES`) are enforced on the final reconciled candidate in Step 6 (`NOM-SYNC-015`). On any invalid snapshot, fail with the applicable `NOM Base` error code (`NOM-ERR-001`).
3. **Entity Identity Gate:**
   - Verify `L.entity.id == R.entity.id` and `L.entity.directive == R.entity.directive`.
   - When `B` is present, also verify `B.entity.id == L.entity.id` and `B.entity.directive == L.entity.directive`.
   - On any mismatch, abort without mutating storage and return `EntityMismatch`.

### 4.3 Step 2: Active Tombstones and `DeletionConflict` Screening (`NOM-SYNC-011`)

1. **Filter Expired Tombstones:** Discard expired entries from `L.deleted` and `R.deleted` using `(now_utc, retention_days)` (`NOM-SYNC-008`), producing active tombstone maps `active_del(L)` and `active_del(R)`. Consult `B.deleted` (when `B` is present) read-only without mutating `B`.
2. **Union Active Tombstones:** Form `combined_deleted` as the union of `active_del(L)` and `active_del(R)` keyed by `<block_id>`. When both `active_del(L)` and `active_del(R)` contain `<block_id>`, retain `max(active_del(L)[id], active_del(R)[id])`.
   - **No Tombstone Synthesis:** Do NOT synthesize tombstones for any `<block_id>` live in `B` that is absent from one side's live blocks and absent from that side's active `deleted` map.
   - **Deferred Candidate Bound Enforcement:** Because both inputs passed Step 1, the intermediate unions `combined_deleted` (at most `2 * MAX_DELETED_RECORDS = 8_192` entries) and `live(L) ∪ live(R)` (at most `2 * MAX_BLOCKS_PER_FILE = 8_192` blocks) MAY temporarily exceed single-file `NOM-VAL-002` ceilings before Steps 2.3 and 2.4 remove entries via Rule 1, `Keep`, or deletion. Reconcilers MUST NOT reject intermediate Step 2 unions with `LimitExceeded`; `MAX_DELETED_RECORDS`, `MAX_BLOCKS_PER_FILE`, `MAX_STMTS_PER_BLOCK`, and `MAX_FILE_BYTES` are enforced strictly on the final candidate in Step 6 (`NOM-SYNC-015`).
3. **Screen Live-versus-Tombstone Pairs:** By `NOM-ID-002`, no single snapshot contains the same `<block_id>` in both live Top-Level Blocks and `deleted`. Therefore, every `<block_id>` in `(live(L) ∪ live(R)) ∩ keys(combined_deleted)` is live on exactly one side (call that live Top-Level Block `live_block`) and present in the opposing side's active `deleted` (call its tombstone timestamp `tombstone_at`). For every such `<block_id>`, apply the first matching rule:

   | Priority | Condition | Classification |
   | :--- | :--- | :--- |
   | **1** | `B` is present, `B.deleted` contains `<block_id>` with `B.deleted[id] == tombstone_at`, and `live_block.modified > tombstone_at` | **Live wins cleanly:** retain `live_block` verbatim in surviving live set; remove `<block_id>` from `combined_deleted`. |
   | **2** | `B` is present, `B` contains live `<block_id>`, `payload(live_block) == payload(B[id])` (`NOM-MODEL-003`), and `live_block.modified <= tombstone_at` | **Deletion wins cleanly:** exclude `<block_id>` from surviving live set; retain `tombstone_at` in `combined_deleted`. |
   | **3** | `B` is absent and `live_block.modified <= tombstone_at` | **Deletion wins cleanly:** exclude `<block_id>` from surviving live set; retain `tombstone_at` in `combined_deleted`. |
   | **4** | Otherwise | **`DeletionConflict`** for `<block_id>`. |

4. **Check and Apply Conflict Resolutions:**
   - Complete Step 2.3 screening across **all** live-versus-tombstone pairs before applying any resolution timestamp arithmetic.
   - Let `unresolved` be the list of all `<block_id>`s classified as `DeletionConflict` that do not have an entry in `resolutions`, sorted by ascending unsigned ASCII byte order of `<block_id>`.
   - If `unresolved` is non-empty, withhold publication and return `DeletionConflict(unresolved)`.
   - Otherwise, for every conflicting `<block_id>`, apply its decision from `resolutions`:
     - **`Delete`:** Exclude `<block_id>` from the surviving live set and set its tombstone timestamp in `combined_deleted` to:
       ```text
       deleted_at = max(now_utc, live_block.modified + 1 second, tombstone_at + 1 second)
       ```
       (failing with `InvalidTimestamp` on overflow).
     - **`Keep`:** Retain `live_block` in the surviving live set with updated header timestamp:
       ```text
       modified = max(now_utc, live_block.modified + 1 second, tombstone_at + 1 second)
       ```
       (failing with `InvalidTimestamp` on overflow) and remove `<block_id>` from `combined_deleted`.
   - Ignore any entry in `resolutions` whose `<block_id>` is not in the Step 2 `DeletionConflict` set (unused entries MUST NOT delete live blocks or alter tombstones).
5. **Finalize Tombstones and Surviving Live Set:**
   - Sort remaining `combined_deleted` entries by ascending unsigned ASCII byte order of `<block_id>` to produce `final_deleted`.
   - Let `S` be the set of surviving live Top-Level Block IDs (`(live(L) ∪ live(R))` minus all `<block_id>`s excluded by deletion in Step 2.3 or `Delete` in Step 2.4). By construction, `S` and `keys(final_deleted)` are disjoint.

### 4.4 Step 3: Entity Metadata Reconciliation (`NOM-SYNC-012`)

Define Entity metadata for snapshot `X` as `meta(X) = (X.entity.attributes, X.entity.fields)`. Reconcile `meta(L)`, `meta(R)`, and (when `B` is present) `meta(B)` using Layer 1 structural equality (`NOM-MODEL-003`) to determine `(final_attributes, final_fields)`:

1. If `meta(L) == meta(R)`: `(final_attributes, final_fields) = meta(L)`.
2. Else if `B` is present and `meta(L) == meta(B)`: `(final_attributes, final_fields) = meta(R)`.
3. Else if `B` is present and `meta(R) == meta(B)`: `(final_attributes, final_fields) = meta(L)`.
4. Else (concurrent divergence, or `B` absent with differing Entity metadata): select winner `W_E in {L, R}` by:
   1. Later `Entity.modified` UTC timestamp.
   2. Equal `Entity.modified`: lexicographically greater unsigned UTF-8 byte sequence (comparing unsigned byte values `0x00..=0xFF` at the earliest differing byte offset; if one sequence is a strict prefix of the other, the longer sequence is greater) of the `NOM Base` (`NOM-SER-002`) canonical formatting of the Entity block alone (`depth == 0` header including canonically sorted `attributes` through and including its `depth == 0` closing `}\n`, with `blocks = []`, preserving exact Layer 1 declared Field order and token forms without Layer 2 field reordering or premature `MAX_FILE_BYTES`/`MAX_TOKEN_BYTES` truncation).
   Set `(final_attributes, final_fields) = meta(W_E)`.

Because `L.entity.directive == R.entity.directive`, `L.entity.id == R.entity.id`, `L.entity.modified == R.entity.modified`, and `meta(L) != meta(R)` whenever tie-breaker 4.2 runs, `NOM-SER-001` injectivity guarantees distinct canonical byte sequences and a strict total order.

Step 3 does not assign final `Entity.modified`; `Entity.modified` is assigned in Step 5 after `final_order` is also determined.

### 4.5 Step 4: Independent Surviving Top-Level Block Content Reconciliation (`NOM-SYNC-013`)

For any Top-Level Block `b`, define its content payload as `payload(b) = (b.directive, b.id, b.attributes, b.children)`, compared by Layer 1 structural equality (`NOM-MODEL-003`).

Reconcile each surviving `<block_id> in S` independently:

1. **Single-Sided Surviving Block (`<block_id>` live on only one of `L` or `R`):**
   - This includes newly added blocks, blocks surviving after an opposing tombstone expired in Step 2.1, Step 2.3 Rule 1 live winners, and Step 2.4 `Keep`-resolved blocks.
   - Preserve the Top-Level Block verbatim (retaining its Step 2.4 `Keep`-updated `modified` when resolved via `Keep`).
2. **Two-Sided Surviving Block (`<block_id>` live in both `L` and `R`):**
   - Compute `merged_payload`:
     1. If `payload(L[id]) == payload(R[id])`: `merged_payload = payload(L[id])`.
     2. Else if `B` is present, `B` contains live `<block_id>`, and `payload(L[id]) == payload(B[id])`: `merged_payload = payload(R[id])`.
     3. Else if `B` is present, `B` contains live `<block_id>`, and `payload(R[id]) == payload(B[id])`: `merged_payload = payload(L[id])`.
     4. Else (concurrent modification on both sides, or `B` lacks live `<block_id>` with differing payloads):
        - Determine rule-blind winner `W in {L, R}` by:
          1. Later `block.modified` UTC timestamp.
          2. Equal `block.modified`: lexicographically greater unsigned UTF-8 byte sequence (comparing unsigned byte values `0x00..=0xFF` at the earliest differing byte offset; if one sequence is a strict prefix of the other, the longer sequence is greater) of the `NOM Base` (`NOM-SER-002`) canonical formatting of the Top-Level Block alone at `depth == 1` (`4`-space header including canonically sorted `attributes` through and including its `4`-space closing `}\n`, preserving exact Layer 1 declared child order and token forms without Layer 2 reordering or premature `MAX_FILE_BYTES`/`MAX_TOKEN_BYTES` truncation).
        - If an active Layer 2 Entity Specification matching `L.entity.directive` registers a block-internal merge rule for `L[id].directive` AND `L[id].directive == R[id].directive`:
          - Let `B_block = Some(B[id])` if `B` is present, contains live `<block_id>`, and `B[id].directive == L[id].directive`; otherwise `B_block = None`.
          - Invoke `merge_block(B_block, L[id], R[id])` (`NOM-SYNC-017`).
          - If the rule returns `Merged(children)`: set `merged_payload = (L[id].directive, id, W[id].attributes, children)`.
          - If the rule returns `Fallback`: set `merged_payload = payload(W[id])`.
        - Otherwise (no matching Layer 2 rule, directive mismatch `L[id].directive != R[id].directive`, or graceful degradation): set `merged_payload = payload(W[id])`.
   - Assign final `block.modified` using the clock-free merge revision rule (`NOM-SYNC-006`) over `{L[id], R[id]}` and `merged_payload`.

### 4.6 Step 5: Surviving Top-Level Block Order Reconciliation and Entity Revision (`NOM-SYNC-014`)

For any snapshot `X in {B, L, R}`:

- Let `live_ids(X)` be the full ordered list of Top-Level Block IDs in `X.entity.blocks`, and `live(X)` its element set.
- Let `X_S` be `live_ids(X)` filtered to IDs in `S`, preserving relative order.

Define two deterministic helper predicates:

- **`compare_order(A, C)`** on ordered `<block_id>` lists:
  - At the earliest index `i < min(len(A), len(C))` where `A[i] != C[i]`, compare `A[i]` and `C[i]` by unsigned ASCII lexicographical byte order (at the first differing byte position, the greater byte value is greater; if one `<block_id>` is a strict prefix of the other, the longer `<block_id>` is greater).
  - If one list is a strict prefix of the other, the longer list is greater.
- **`reordered(X, B)`** (defined when `B` is present):
  - `true` if and only if `(X_S filtered to live(B)) != (B_S filtered to live(X))`. Both filtered sequences contain the exact same set `S ∩ live(B) ∩ live(X)`, so `reordered(X, B)` detects whether `X` altered the relative order of surviving baseline blocks.

Execute Step 5 in three sub-steps:

1. **Select `base_order`:**
   1. If `L_S == R_S`: `base_order = L_S`.
   2. Else if `B` is present and `reordered(L, B) != reordered(R, B)`: `base_order = X_S` for the unique side `X in {L, R}` with `reordered(X, B) == true`.
   3. Else if `B` is present, `reordered(L, B) == false`, `reordered(R, B) == false`, and exactly one side `X in {L, R}` contains all IDs in `S` (`len(X_S) == |S|`): `base_order = X_S` (preserving that side's exact insertion positions for newly added or kept blocks).
   4. Else: select winner `W_ord in {L, R}` by later `Entity.modified` UTC timestamp, tie-breaking by greater `compare_order(L_S, R_S)`, and set `base_order = W_ord_S`.
2. **Append Remaining Surviving Blocks (`final_order`):**
   - Form `final_order` by starting with `base_order` and appending every `<block_id>` in `S` not yet present in `base_order`, sorted by ascending `(final_block[id].modified, id)` (earlier Step 4 reconciled `block.modified` first; equal `block.modified` ordered by ascending unsigned ASCII lexicographical byte order of `<block_id>`).
   - `final_order` is always a permutation of `S`.
3. **Assign Final `Entity.modified`:**
   - Assign final `Entity.modified` via the clock-free merge revision rule (`NOM-SYNC-006`) over `L`'s normalized Entity state `(L.entity.attributes, L.entity.fields, live_ids(L))`, `R`'s normalized Entity state `(R.entity.attributes, R.entity.fields, live_ids(R))`, and `merged_state = (final_attributes, final_fields, final_order)`.
   - Top-Level Block body or block header-attribute changes alone never alter `(final_attributes, final_fields, final_order)` and therefore never advance `Entity.modified`.

### 4.7 Step 6: Complete Candidate Validation and Canonical Serialization (`NOM-SYNC-015`)

Assemble the candidate `FileNode`:

```text
candidate = FileNode(
    nomVersion = "1.0.0",
    entity     = EntityNode(directive, id, final_entity_modified, final_attributes, final_fields, ordered_final_blocks),
    deleted    = final_deleted,
)
```

where `ordered_final_blocks` places each Step 4 reconciled Top-Level `BlockNode` in `final_order`.

Before returning `Reconciled(candidate)` or publishing bytes, the Reconciler MUST validate `candidate` and its canonical UTF-8 serialization (`NOM-SER-001`, `NOM-SER-002`) against every `NOM Base` rule (`NOM-MODEL-002`, `NOM-ID-001`, `NOM-ID-002`, `NOM-TYPE-001`, `NOM-VAL-001`, `NOM-VAL-002`), including `MAX_BLOCKS_PER_FILE`, `MAX_STMTS_PER_BLOCK`, `MAX_DELETED_RECORDS`, `MAX_NESTING_DEPTH`, `MAX_TOKEN_BYTES`, and `MAX_FILE_BYTES`. On any error (for example `LimitExceeded` when combined live blocks exceed `4_096`, combined active tombstones exceed `4_096`, or canonical UTF-8 bytes exceed `4_194_304`), abort without mutating storage and return the applicable `NOM Base` error code (`NOM-ERR-001`).

## 5. Transport Independence, Graceful Degradation, and Layer 2 Merge Rules

### 5.1 Transport and Storage Independence (`NOM-SYNC-016`)

Reconciliation (`NOM-SYNC-009`) is a pure, side-effect-free transformation over explicit in-memory values. Local file locking, atomic disk replacement, baseline snapshot storage and advancement, conflict resolution user interfaces, Vault-wide multi-file scheduling, and network transport protocols (such as WebDAV) are strictly external to this specification.

> [!NOTE]
> When a host publishes `Reconciled(M)` to both local and remote replicas after a successful sync cycle, recording `M` as the new baseline `B` enables clean 3-way reconciliation (including Step 2 Rule 1 propagation of resolved `Keep` decisions) in subsequent cycles.

### 5.2 Graceful Degradation and Layer 2 Block-Internal Merge Contract (`NOM-SYNC-017`)

1. **Graceful Degradation:**
   - Every **Sync-Aware Writer** and **Reconciler** MUST process and reconcile any `NOM Base`-valid `.nom` file even when no Layer 2 Entity Specification is loaded for its `<entity_directive>`, `<block_directive>`, or `<field_name>` directives.
   - Without a matching Layer 2 block-internal merge rule, reconciliation MUST fall back deterministically to the rule-blind Entity, Top-Level Block, block-order, and tombstone pipeline (`NOM-SYNC-010` to `NOM-SYNC-015`).
2. **Layer 2 Block-Internal Merge Rule Contract:**
   - An external Layer 2 Entity Specification MAY register a block-internal merge rule for a specific `<block_directive>` (scoped to that Entity Specification's `<entity_directive>`) invoked exclusively in Step 4 (`NOM-SYNC-013`) when `L[id].directive == R[id].directive`:
     ```text
     merge_block(B_block?, L_block, R_block) -> Merged(children) | Fallback
     ```
     where `L_block` and `R_block` are the full surviving Top-Level `BlockNode`s (including their `<modified_utc>` headers and header `attributes` for deterministic internal tie-breaking, with identical `<block_id>` and `<block_directive>`), and `B_block?` is `Some(B[id])` only when `B` contains live `<block_id>` with the same `<block_directive>` (otherwise `None`). The Reconciler always retains `(L_block.directive, L_block.id, W[id].attributes)` and computes final `block.modified` via `NOM-SYNC-006`.
   - Every conforming **Layer 2 Merge Extension** MUST satisfy all seven invariants below:
     1. **Purity and Clock-Freedom:** Pure, deterministic, side-effect-free, and wall-clock-free (never reading ambient time, randomness, filesystem state, or network state).
     2. **Commutativity:** `merge_block(B_block?, L_block, R_block) == merge_block(B_block?, R_block, L_block)` for both `Merged(children)` (by Layer 1 structural equality `NOM-MODEL-003`) and `Fallback`.
     3. **Idempotence:** `merge_block(B_block?, X, X)` MUST return either `Merged(X.children)` or `Fallback`.
     4. **Identity Preservation:** Preserves `<block_id>`, `<block_directive>`, and header `attributes` unchanged (the Reconciler retains `(L_block.directive, L_block.id, W[id].attributes)` and wraps `children`).
     5. **Layer 1 Validity:** Every `Merged(children)` output, when wrapped with `(L_block.directive, L_block.id, W[id].attributes)` and Reconciler-assigned `modified`, MUST conform to all `NOM Base` rules (`NOM-MODEL-002`, `NOM-ID-001`, `NOM-ID-002`, `NOM-VAL-001`, `NOM-VAL-002`, `NOM-SER-001`), including unique sibling `<block_id>`s on Nested Sub-Blocks, `depth <= 8`, and absence of base `modified` headers and header `attributes` on Nested Sub-Blocks.
     6. **Boundary and Equality Preservation:** MUST NOT violate `NOM-SYNC-003` isolation boundaries, alter `NOM-SYNC-006` `block.modified` assignment, mutate other blocks or Entity metadata, or alter Layer 1 structural equality (`NOM-MODEL-003`) or Layer 1 canonical byte tie-breaking (`NOM-SYNC-012`, `NOM-SYNC-013`).
     7. **Safe Fallback on Unrecognized Content:** If inputs contain unrecognized Layer 2 directives or fail Layer 2 domain expectations that the rule cannot safely merge, the rule MUST either preserve unknown Layer 1 children losslessly or return `Fallback` (delegating to rule-blind winner `W`), and MUST NOT abort Layer 1 reconciliation with a Layer 2 schema error.

## Appendix A: Synchronization Outcomes, Error Codes, and Rule ID Index

### A.1 Synchronization Outcomes and Reused Base Error Codes (`NOM-SYNC-ERR-001`)

Synchronization outcomes and sync-specific errors represent conflict states or invalid sync parameters rather than malformed `.nom` syntax; while unresolved or on any error, publication is withheld without mutating storage.

#### Sync-Specific Outcomes and Errors

| Code | `reconcile` Return Variant (`NOM-SYNC-009`) | Payload | Summary Meaning | Authoritative Rules |
| :--- | :--- | :--- | :--- | :--- |
| `EntityMismatch` | `EntityMismatch` | None | Inputs `(B?, L, R)` disagree in `<entity_id>` or `<entity_directive>`. | `NOM-SYNC-003`, `NOM-SYNC-010` |
| `DeletionConflict` | `DeletionConflict(block_ids)` | Sorted list of `<block_id>`s | One or more live Top-Level Blocks conflict with opposing active `deleted` records without matching entries in `resolutions`; lists all unresolved `<block_id>`s in ascending unsigned ASCII byte order requiring `Delete` or `Keep`. | `NOM-SYNC-008`, `NOM-SYNC-011` |
| `InvalidRetentionDays` | `Error` (also raised by Sync-Aware Writers) | None | Caller-supplied `retention_days` parameter is outside `1..=3650`. | `NOM-SYNC-007`, `NOM-SYNC-010` |

#### Reused `NOM Base` Error Codes

Format, timestamp, identifier, and resource-bound failures reuse error codes from [NOM Base Appendix A.1 (`NOM-ERR-001`)](nom-base-spec.md#a1-base-error-codes-nom-err-001):

| Reused Error Code | Typical Synchronization Triggers | Authoritative Rules |
| :--- | :--- | :--- |
| `InvalidTimestamp` | Invalid or out-of-range `now_utc`, invalid header/tombstone timestamp on input, or `+ 1 second` advancement overflowing `9999-12-31T23:59:59Z`. | `NOM-SYNC-004` to `NOM-SYNC-007`, `NOM-SYNC-010`, `NOM-SYNC-011`, `NOM-SYNC-013`, `NOM-SYNC-014` |
| `InvalidIdentifier` | Malformed `<block_id>` key in `resolutions` or malformed ID in input/Layer 2 candidate. | `NOM-SYNC-010`, `NOM-SYNC-015`, `NOM-SYNC-017` |
| `DuplicateIdentifier` | Duplicate sibling `<block_id>`, duplicate `deleted` entry, or live-versus-`deleted` collision in input or Layer 2 candidate. | `NOM-SYNC-008`, `NOM-SYNC-010`, `NOM-SYNC-015`, `NOM-SYNC-017` |
| `LimitExceeded` | `resolutions` key `> 64` bytes, active tombstones exceeding `MAX_DELETED_RECORDS` (`4_096`), combined blocks exceeding `MAX_BLOCKS_PER_FILE` (`4_096`), or any `NOM-VAL-002` bound exceeded on input or Step 6 canonical output. | `NOM-SYNC-007`, `NOM-SYNC-010`, `NOM-SYNC-015` |
| All other `NOM-ERR-001` codes | Invalid `NOM Base` snapshot passed to Step 1 or invalid Layer 2 candidate caught in Step 6. | `NOM-SYNC-010`, `NOM-SYNC-015` |

### A.2 Normative Rule ID Index (`NOM-SYNC-TRACE-001`)

| Rule ID | Normative Rule Title | Section |
| :--- | :--- | :--- |
| `NOM-SYNC-001` | Normative Conventions, Base Dependency, and Rule Identifiers | [Section 1.2](#12-normative-conventions-base-dependency-and-rule-identifiers-nom-sync-001) |
| `NOM-SYNC-002` | Conformance Roles | [Section 1.3](#13-conformance-roles-nom-sync-002) |
| `NOM-SYNC-003` | Sync Boundaries and Strict Isolation Invariant | [Section 1.4](#14-sync-boundaries-and-strict-isolation-invariant-nom-sync-003) |
| `NOM-SYNC-004` | UTC Timestamp Arithmetic and Overflow Handling | [Section 2.1](#21-utc-timestamp-arithmetic-and-overflow-handling-nom-sync-004) |
| `NOM-SYNC-005` | Local Authoring and Mutation Revision Rules | [Section 2.2](#22-local-authoring-and-mutation-revision-rules-nom-sync-005) |
| `NOM-SYNC-006` | Deterministic Merge Revision Assignment | [Section 2.3](#23-deterministic-merge-revision-assignment-nom-sync-006) |
| `NOM-SYNC-007` | Retention Parameter and Recording Top-Level Block Deletions | [Section 3.1](#31-retention-parameter-and-recording-top-level-block-deletions-nom-sync-007) |
| `NOM-SYNC-008` | Expiry Evaluation, Save-Time Pruning, and Active Tombstone Protection | [Section 3.2](#32-expiry-evaluation-save-time-pruning-and-active-tombstone-protection-nom-sync-008) |
| `NOM-SYNC-009` | Function Signature, Input Domains, and Algebraic Invariants | [Section 4.1](#41-function-signature-input-domains-and-algebraic-invariants-nom-sync-009) |
| `NOM-SYNC-010` | Step 1: Input Validation, Parameters, and Identity Gate | [Section 4.2](#42-step-1-input-validation-parameters-and-identity-gate-nom-sync-010) |
| `NOM-SYNC-011` | Step 2: Active Tombstones and `DeletionConflict` Screening | [Section 4.3](#43-step-2-active-tombstones-and-deletionconflict-screening-nom-sync-011) |
| `NOM-SYNC-012` | Step 3: Entity Metadata Reconciliation | [Section 4.4](#44-step-3-entity-metadata-reconciliation-nom-sync-012) |
| `NOM-SYNC-013` | Step 4: Independent Surviving Top-Level Block Content Reconciliation | [Section 4.5](#45-step-4-independent-surviving-top-level-block-content-reconciliation-nom-sync-013) |
| `NOM-SYNC-014` | Step 5: Surviving Top-Level Block Order Reconciliation and Entity Revision | [Section 4.6](#46-step-5-surviving-top-level-block-order-reconciliation-and-entity-revision-nom-sync-014) |
| `NOM-SYNC-015` | Step 6: Complete Candidate Validation and Canonical Serialization | [Section 4.7](#47-step-6-complete-candidate-validation-and-canonical-serialization-nom-sync-015) |
| `NOM-SYNC-016` | Transport and Storage Independence | [Section 5.1](#51-transport-and-storage-independence-nom-sync-016) |
| `NOM-SYNC-017` | Graceful Degradation and Layer 2 Block-Internal Merge Contract | [Section 5.2](#52-graceful-degradation-and-layer-2-block-internal-merge-contract-nom-sync-017) |
| `NOM-SYNC-ERR-001` | Synchronization Outcomes and Reused Base Error Codes | [Appendix A.1](#a1-synchronization-outcomes-and-reused-base-error-codes-nom-sync-err-001) |
| `NOM-SYNC-TRACE-001` | Normative Rule ID Index | [Appendix A.2](#a2-normative-rule-id-index-nom-sync-trace-001) |

## Appendix B: Worked Synchronization Examples *(Informative)*

All inputs and outputs below are valid canonical `NOM 1.0.0` files (`NOM Base` `NOM-SER-002`) using domain-neutral directives.

### B.1 Independent Top-Level Block Edits (Strict Isolation)

Baseline `B` has `Entity.modified = 2026-12-05T10:00:00Z` and two Top-Level Blocks `intro` (`2026-12-05T10:00:00Z`) and `notes` (`2026-12-05T10:00:00Z`). `L` edits `intro` at `2026-12-05T10:05:00Z`; `R` edits `notes` at `2026-12-05T10:08:00Z`. Per `NOM-SYNC-003` and `NOM-SYNC-005`, neither side advances `Entity.modified`.

**Reconciled output** (`now_utc = 2026-12-05T10:15:00Z`, `retention_days = 30`):

```text
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:00:00Z {
    version 1.0.0

    block_type intro 2026-12-05T10:05:00Z {
        text "Edited on L."
    }

    block_type notes 2026-12-05T10:08:00Z {
        text "Edited on R."
    }
}
```

- Step 4 takes `intro` from `L` (`2026-12-05T10:05:00Z`) and `notes` from `R` (`2026-12-05T10:08:00Z`) via 3-way fast paths.
- Step 5 sees `L_S == R_S == [intro, notes]` and unchanged `fields`, so `Entity.modified` stays `2026-12-05T10:00:00Z` (`NOM-SYNC-006`).

### B.2 Concurrent Edit Versus Deletion (`DeletionConflict` and `Keep` Resolution)

From baseline `B` (`Entity.modified = 2026-12-05T10:00:00Z`, blocks `[intro, notes]`, both `2026-12-05T10:00:00Z`):

- `L` edits `intro` at `2026-12-05T10:05:00Z` (`L.entity.modified` remains `2026-12-05T10:00:00Z`).
- `R` deletes `intro` at `2026-12-05T10:02:00Z` (`R.entity.modified = 2026-12-05T10:02:00Z`, `R.deleted` contains `block intro 2026-12-05T10:02:00Z`, live blocks `[notes]`).

1. **First call (`resolutions` omitted, `now_utc = 2026-12-05T10:10:00Z`):**
   - Step 2 finds `intro` live in `L` and active in `R.deleted`. `B` had live `intro`, but `payload(L[intro]) != payload(B[intro])`, so Rule 2 does not match.
   - Returns `DeletionConflict(["intro"])` with publication withheld.
2. **Second call (`resolutions = { "intro": Keep }`, `now_utc = 2026-12-05T10:10:00Z`):**
   - Step 2 retains `L[intro]` with `modified = max(2026-12-05T10:10:00Z, 2026-12-05T10:05:01Z, 2026-12-05T10:02:01Z) = 2026-12-05T10:10:00Z` and removes `intro` from `final_deleted`.
   - Step 5 finds neither side reordered relative to `B` and only `L_S = [intro, notes]` contains all of `S = {intro, notes}`, so `final_order = [intro, notes]`.
   - `M = max(L.entity.modified, R.entity.modified) = 2026-12-05T10:02:00Z`. Only `R` has `Entity.modified == M`, and `R`'s normalized state `(attributes, fields, [notes])` differs from `(attributes, fields, [intro, notes])`, so `Entity.modified` advances to `M + 1 second = 2026-12-05T10:02:01Z` (`NOM-SYNC-006`).

**Reconciled output:**

```text
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T10:02:01Z {
    version 1.0.0

    block_type intro 2026-12-05T10:10:00Z {
        text "Edited on L."
    }

    block_type notes 2026-12-05T10:00:00Z {
        text "Unchanged."
    }
}
```

If a third replica `C` still holds `R`'s snapshot (`block intro 2026-12-05T10:02:00Z` in `C.deleted`) and later reconciles against this published file using `R` as baseline `B`, Step 2 Rule 1 (`B.deleted[intro] == C.deleted[intro]` and `2026-12-05T10:10:00Z > 2026-12-05T10:02:00Z`) resolves cleanly in favor of the kept `intro` block without a second conflict.

### B.3 Concurrent Block Additions With Equal Timestamps

From baseline `B` (`Entity.modified = 2026-12-05T10:00:00Z`, blocks `[a, b]`):

- `L` inserts `x` at `2026-12-05T10:05:00Z` (`L.entity.modified = 2026-12-05T10:05:00Z`, blocks `[a, x, b]`, `x.modified = 2026-12-05T10:05:00Z`).
- `R` inserts `y` at `2026-12-05T10:05:00Z` (`R.entity.modified = 2026-12-05T10:05:00Z`, blocks `[a, b, y]`, `y.modified = 2026-12-05T10:05:00Z`).

- Step 5 computes `S = {a, b, x, y}`, `L_S = [a, x, b]`, `R_S = [a, b, y]`. Neither side reordered `[a, b]`, and neither side contains all of `S`.
- `L.entity.modified == R.entity.modified`, so `compare_order(L_S, R_S)` compares index `1`: `"x"` (`0x78`) `>` `"b"` (`0x62`), selecting `W_ord = L` and `base_order = [a, x, b]`.
- Remaining ID `y` is appended, giving `final_order = [a, x, b, y]`.
- Both `L` and `R` have `Entity.modified == 2026-12-05T10:05:00Z`, and neither matches `[a, x, b, y]`, so `Entity.modified` advances to `2026-12-05T10:05:01Z` (`NOM-SYNC-006`).

### B.4 Save-Time Tombstone Expiry and Post-Expiry Offline Re-Addition

Suppose `R` deleted Top-Level Block `old-sec` on `2026-01-02T00:00:00Z` (recording `block old-sec 2026-01-02T00:00:00Z` inside `R.deleted`), while offline replica `L` still contains live `old-sec` (`modified = 2026-01-01T00:00:00Z`).

At `now_utc = 2026-02-01T00:00:00Z` with `retention_days = 30`:

- `to_utc_seconds(2026-02-01T00:00:00Z) - to_utc_seconds(2026-01-02T00:00:00Z) == 30 * 86_400 == 2_592_000` seconds.
- Because the difference is `>= 30 * 86_400`, `old-sec` is **expired** (`NOM-SYNC-008`).
- On save of `R` alone, `old-sec` is pruned and the empty `deleted` block is omitted without advancing `R.entity.modified` or any live `block.modified`.
- On reconciliation of `(B?, L, R, 2026-02-01T00:00:00Z, 30)`, Step 2 discards `R`'s expired tombstone (and synthesizes no tombstone from `B`), so `old-sec` from `L` survives cleanly as a newly added Top-Level Block.

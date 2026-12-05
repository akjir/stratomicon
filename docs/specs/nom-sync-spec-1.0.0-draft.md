# NOM Synchronization Specification (Working Draft)

**Version:** 1.0.0-draft
**Status:** Working draft (companion specification to [NOM Base 1.0.0-draft](nom-base-spec-1.0.0-draft.md))

This working draft defines deterministic synchronization semantics for `NOM 1.0.0` files on top of [NOM Base](nom-base-spec-1.0.0-draft.md): dual Entity and Top-Level Block sync granularity, header `modified` revision advancement, `deleted` tombstone retention and save-time expiry pruning, the six-step reconciliation pipeline, and Layer 2 block-internal merge constraints.

## Table of Contents

- [1. Scope, Conformance, and Dual Sync Granularity (`NOM-SYNC-001`)](#1-scope-conformance-and-dual-sync-granularity-nom-sync-001)
- [2. Header `modified` Revision Rules (`NOM-SYNC-002`)](#2-header-modified-revision-rules-nom-sync-002)
- [3. `deleted` Tombstone Lifecycle and Save-Time Expiry Pruning (`NOM-SYNC-003`)](#3-deleted-tombstone-lifecycle-and-save-time-expiry-pruning-nom-sync-003)
- [4. Deterministic Reconciliation Pipeline (`NOM-SYNC-004`)](#4-deterministic-reconciliation-pipeline-nom-sync-004)
- [5. Transport Independence, Graceful Degradation, and Layer 2 Merge Rules (`NOM-SYNC-005`)](#5-transport-independence-graceful-degradation-and-layer-2-merge-rules-nom-sync-005)
- [Appendix A: Synchronization Outcomes and Rule ID Index (`NOM-SYNC-ERR-001`)](#appendix-a-synchronization-outcomes-and-rule-id-index-nom-sync-err-001)

## 1. Scope, Conformance, and Dual Sync Granularity (`NOM-SYNC-001`)

Normative keywords (`MUST`, `MUST NOT`, `SHOULD`, `MAY`) follow `NOM-META-001` in [NOM Base](nom-base-spec-1.0.0-draft.md).

An implementation claiming the **Reconciler** conformance role MUST conform to both the **Base Reader** and **Canonical Serializer** roles in [NOM Base](nom-base-spec-1.0.0-draft.md) and satisfy every normative section in this specification.

Synchronization inside a `.nom` file operates across three decoupled boundaries:

1. **Top-Level Block Content (`depth == 2` body, Primary Content Sync Unit):** Each Top-Level Block reconciles independently by `<block_id>` using its header `<modified_utc>`. Direct Fields and Nested Sub-Blocks (`depth` `3..=8`) belong strictly to their enclosing Top-Level Block.
2. **Entity Metadata and Top-Level Block List (`depth == 1` body):** Direct Entity Fields and the ordered list of live Top-Level Block IDs (additions, removals, and reordering) are tracked by the Entity's header `<modified_utc>`.
   - **Strict Isolation Invariant:** Editing `<block_directive>`, Fields, or Nested Sub-Blocks inside an existing Top-Level Block MUST NOT advance `Entity.modified`. Editing direct Entity Fields or adding, removing, or reordering Top-Level Blocks advances `Entity.modified` and MUST NOT advance any other live Top-Level Block's `modified`.
3. **Tombstone Container (`deleted`):** Tracks recently deleted Top-Level Block IDs and `<deleted_at_utc>` timestamps across offline devices. Save-time expiry pruning of `deleted` entries MUST NOT advance `Entity.modified` or any live Top-Level Block's `modified`.

## 2. Header `modified` Revision Rules (`NOM-SYNC-002`)

Every Entity and Top-Level Block carries a mandatory header `<modified_utc>` (`YYYY-MM-DDTHH:MM:SSZ`, `NOM-TYPE-001`). Any timestamp advancement (`+ 1 second`) that overflows `9999-12-31T23:59:59Z` MUST fail with `InvalidTimestamp`.

1. **Creation:** When creating a new Entity or Top-Level Block, set `modified = now_utc`.
2. **Entity-Level Mutation:** Any change to direct Entity Fields or the Entity's ordered list of live Top-Level Block IDs (adding, removing, or reordering Top-Level Blocks) MUST advance `Entity.modified`:
   ```text
   new_modified = max(now_utc, previous_modified + 1 second)
   ```
3. **Top-Level Block Mutation:** Any change to a Top-Level Block's `<block_directive>`, direct Fields, or any Nested Sub-Block at any depth MUST advance that Top-Level Block's `modified`:
   ```text
   new_modified = max(now_utc, previous_modified + 1 second)
   ```
4. **Deterministic Merge Revision (Clock-Free):** Given reconciled inputs `{L, R}` (either the two Entity states or the two versions of a surviving Top-Level Block present in both `L` and `R`), let `M = max(L.modified, R.modified)`. For the Entity, each input `X`'s normalized state is `(X.entity.fields, live Top-Level Block IDs of X)` and `merged_state` is `(final_fields, final_order)`; for a Top-Level Block, each input `X`'s normalized state is `(X.directive, X.id, X.children)` and `merged_state` is the reconciled payload:
   - **Idempotence and Unchanged-Winner Preservation:** If every input `X in {L, R}` with `X.modified == M` has the same normalized state as `merged_state`, preserve `M` unchanged without reading wall-clock time.
   - **Divergence or Synthesis Advancement:** Otherwise, set `merged_modified = M + 1 second` without reading wall-clock time.
5. **Sub-Block Neutrality:** Nested Sub-Blocks carry no base `modified` header; any `modified` or `created` Field inside a Block body is ordinary Layer 2 data.

## 3. `deleted` Tombstone Lifecycle and Save-Time Expiry Pruning (`NOM-SYNC-003`)

Tombstone retention is configured as an explicit host or Reconciler parameter `retention_days` (integer in `1..=3650`, default `30`), never stored inside `.nom` files. Any `retention_days` value outside `1..=3650` MUST fail with `InvalidRetentionDays` before mutating state.

1. **Recording a Top-Level Block Deletion:** When a live Top-Level Block `<block_id>` is deleted, remove the block from the Entity, advance `Entity.modified` (`NOM-SYNC-002` Step 2), and insert `block <block_id> <deleted_at>` into `deleted`, where:
   ```text
   deleted_at = max(now_utc, block.modified + 1 second)
   ```
2. **Expiry Condition and Save-Time Pruning (Never on Read-Only Load):**
   - Read-only loading (`NOM-MODEL-001`) MUST preserve all `deleted` entries verbatim regardless of age.
   - At explicit instant `now_utc` and `retention_days`, a `deleted` entry is **expired** if and only if (in proleptic Gregorian UTC seconds on uniform `86_400`-second days):
     ```text
     now_utc - deleted_at >= retention_days * 86_400 seconds
     ```
     and **active** otherwise (including when `deleted_at > now_utc`).
   - During save, mutation, or reconciliation publication at `now_utc`, remove all expired entries without advancing `Entity.modified` or any live Block's `modified`. When zero entries remain, Canonical Serialization omits the `deleted` block (`NOM-SER-002`).
   - After an entry expires and is pruned, an older offline copy still carrying that Top-Level Block reconciles as a newly added block.
3. **No ID Reuse Against Active Tombstones:** Authoring tools creating a new Top-Level Block MUST NOT assign a `<block_id>` currently present in `deleted` (simultaneous live and tombstoned presence fails `NOM Base` with `DuplicateIdentifier`).

## 4. Deterministic Reconciliation Pipeline (`NOM-SYNC-004`)

Reconciliation is a pure, commutative function:

```text
reconcile(B?, L, R, now_utc, retention_days = 30, resolutions?)
    -> Reconciled(FileNode) | EntityMismatch | DeletionConflict(block_ids) | Error
```

Given an optional common baseline `B`, local snapshot `L`, remote snapshot `R`, explicit UTC instant `now_utc`, `retention_days` (default `30`), and optional user resolutions `resolutions` (unused entries for non-conflicting IDs are ignored), a conforming Reconciler MUST execute these six steps such that `reconcile(B, L, R, ...) == reconcile(B, R, L, ...)`:

1. **Step 1: Parameter and Identity Gate:**
   - Reject `retention_days` outside `1..=3650` with `InvalidRetentionDays`.
   - Verify `L.entity.id == R.entity.id` and `L.entity.directive == R.entity.directive` (and matching `B.entity.id` and `B.entity.directive` when `B` is present). Otherwise abort without mutating storage and return `EntityMismatch`.
2. **Step 2: Active Tombstones and `DeletionConflict` Screening:**
   - Discard expired tombstones from `L.deleted` and `R.deleted` using `(now_utc, retention_days)` (`NOM-SYNC-003` Step 2).
   - Union active tombstones of `L` and `R` by `<block_id>`, keeping the later `deleted_at` when both sides contain the same `<block_id>`. Do not synthesize tombstones for blocks present in `B` that are absent from one side's live blocks and absent from its active `deleted` list.
   - For every `<block_id>` live on one side (`S`) and present in the opposing side's active `deleted` (`T`, timestamp `T.deleted_at`):
     1. If `B` is present, `B.deleted` contains `<block_id>` with `B.deleted[id] == T.deleted_at`, and `S[id].modified > T.deleted_at` -> live block wins cleanly (retain `S[id]` and remove `<block_id>` from combined `deleted`).
     2. Else if `B` contains live `<block_id>`, `S[id]`'s payload `(directive, id, children)` equals `B[id]`'s payload, and `S[id].modified <= T.deleted_at` -> deletion wins cleanly (discard live copy, retain tombstone `T`).
     3. Else if `B` is absent and `S[id].modified <= T.deleted_at` -> deletion wins cleanly (discard live copy, retain tombstone `T`).
     4. Otherwise -> `<block_id>` is in **`DeletionConflict`**:
        - If `resolutions` supplies **`Delete`**: discard live copy and retain tombstone with `deleted_at = max(now_utc, S[id].modified + 1s, T.deleted_at + 1s)`.
        - If `resolutions` supplies **`Keep`**: retain live copy with `modified = max(now_utc, S[id].modified + 1s, T.deleted_at + 1s)` and remove `<block_id>` from combined `deleted`.
        - If one or more conflicting `<block_id>`s lack a resolution: finish screening all blocks, withhold publication, and return `DeletionConflict` listing all unresolved `<block_id>`s sorted by ascending ASCII `<block_id>`.
3. **Step 3: Entity Metadata Reconciliation (Direct Entity Fields):**
   - Compare `L.entity.fields` and `R.entity.fields` (and `B.entity.fields` when present) to set `final_fields`:
     - If `L.entity.fields == R.entity.fields`: `final_fields = L.entity.fields`.
     - Else if `B` is present and `L.entity.fields == B.entity.fields`: `final_fields = R.entity.fields`.
     - Else if `B` is present and `R.entity.fields == B.entity.fields`: `final_fields = L.entity.fields`.
     - Else (concurrent divergence, or `B` absent with differing fields): select winner `W_E` by:
       1. Later `Entity.modified` UTC timestamp.
       2. Equal `Entity.modified`: lexicographically greater unsigned UTF-8 bytes of the standard `NOM Base` (`NOM-SER-002`) canonical serialization of the Entity block alone (`depth == 0` header through and including its `depth == 0` closing `}\n`, with `blocks = []` and Layer 1 declared Field order).
       Set `final_fields = W_E.entity.fields`.
4. **Step 4: Independent Surviving Top-Level Block Content Reconciliation:**
   - For each surviving Top-Level Block `<block_id>` present on only one side (including blocks kept via `Keep` or surviving after tombstone expiry): preserve verbatim (with the `Keep`-updated `modified` if resolved in Step 2).
   - For each surviving Top-Level Block `<block_id>` present on both `L` and `R`, let `payload = (directive, id, children)`:
     - If `L[id].payload == R[id].payload`: keep `L[id].payload`.
     - Else if `B` contains live `<block_id>` and `L[id].payload == B[id].payload`: keep `R[id].payload`.
     - Else if `B` contains live `<block_id>` and `R[id].payload == B[id].payload`: keep `L[id].payload`.
     - Else (concurrent modification):
       - Determine rule-blind winner `W` by:
         1. Later `block.modified` UTC timestamp.
         2. Equal `block.modified`: lexicographically greater unsigned UTF-8 bytes of the standard `NOM Base` (`NOM-SER-002`) canonical serialization of the Top-Level Block alone at `depth == 1` (`4`-space header through and including its `4`-space closing `}\n`, using Layer 1 declared child order).
       - If an active Layer 2 Entity Specification defines a block-internal merge rule for `<block_directive>` and `L[id].directive == R[id].directive`, delegate payload merging to that rule (`NOM-SYNC-005`).
       - Otherwise (default, directive mismatch, or graceful degradation): keep `W`'s payload.
     - Assign final `block.modified` via `NOM-SYNC-002` Step 4.
5. **Step 5: Surviving Top-Level Block Order Reconciliation:**
   - Let `S` be the set of surviving live Top-Level Block IDs after Steps 2 and 4 (`S ⊆ L ∪ R`). For any snapshot `X`, let `X_S` be `X.entity.blocks` IDs filtered to `S`.
   - Define `compare_order(A, C)` as element-by-element unsigned ASCII comparison of ordered `<block_id>` lists (at the first differing index, compare unsigned ASCII bytes; if one list is a strict prefix of the other, the longer list is greater).
   - Select `base_order`:
     1. If `L_S == R_S`: `base_order = L_S`.
     2. Else if `B` is present and exactly one side reordered relative to `B` (`(X_S filtered to B) != (B_S filtered to X)`): `base_order = that side's X_S`.
     3. Else if `B` is present, neither side reordered relative to `B`, and exactly one side's `X_S` contains all IDs in `S`: `base_order = that side's X_S`.
     4. Else: select winner `W_ord` by later `Entity.modified` (tie-breaking by greater `compare_order(L_S, R_S)`), and set `base_order = W_ord_S`.
   - Build `final_order` from `base_order` by appending all remaining IDs in `S` not yet in `base_order`, sorted by ascending `(block.modified, block_id)`.
   - Assign final `Entity.modified` via `NOM-SYNC-002` Step 4 using normalized Entity state `(final_fields, final_order)` (never bumping `Entity.modified` solely because Top-Level Block content changed).
6. **Step 6: Complete Candidate Validation:**
   - Validate the complete reconciled `FileNode` and its canonical serialized UTF-8 output against all `NOM Base` (`NOM-VAL-001`, `NOM-VAL-002`) rules before publication; abort without mutation on any error (for example `LimitExceeded`).

## 5. Transport Independence, Graceful Degradation, and Layer 2 Merge Rules (`NOM-SYNC-005`)

- **Transport and Storage Independence:** Reconciliation is a pure, side-effect-free function over explicit inputs. Local file locking, atomic disk writes, baseline persistence, and network transport protocols are external to this specification.
- **Graceful Degradation:** Every Reconciler MUST reconcile any `NOM Base`-valid `.nom` file even when no Layer 2 Entity Specification is loaded, falling back to rule-blind Entity, Top-Level Block, block-order, and tombstone reconciliation (`NOM-SYNC-004`).
- **Layer 2 Block-Internal Merge Rules:** An external Layer 2 Entity Specification MAY define a block-internal merge rule for a specific `<block_directive>` (invoked in `NOM-SYNC-004` Step 4). Every such rule MUST:
  1. Be pure, deterministic, clock-free, commutative (`merge_block(B, L, R) == merge_block(B, R, L)`), and idempotent (`merge_block(B, X, X) == X`).
  2. Preserve `<block_id>` and produce a `BlockNode` conforming to `NOM-VAL-001` and `NOM-VAL-002`.
  3. Never violate `NOM-SYNC-001` isolation boundaries or alter Layer 1 structural equality or Layer 1 canonical byte tie-breaking.

## Appendix A: Synchronization Outcomes and Rule ID Index (`NOM-SYNC-ERR-001`)

### A.1 Synchronization Outcomes

These outcomes represent synchronization conflicts or invalid sync parameters rather than malformed `.nom` file syntax; while unresolved, publication is withheld. Format and limit failures during reconciliation (such as timestamp overflow `InvalidTimestamp` or Step 6 `LimitExceeded`) reuse error codes from [NOM Base Appendix A.1](nom-base-spec-1.0.0-draft.md#a1-base-error-codes-nom-err-001).

| Outcome Code | Summary Meaning | Authoritative Rules |
| :--- | :--- | :--- |
| `EntityMismatch` | Reconciler inputs differ in `<entity_id>` or `<entity_directive>` across `(B?, L, R)`. | `NOM-SYNC-004` |
| `DeletionConflict` | One or more live Top-Level Blocks conflict with opposing active `deleted` records; returns all unresolved `<block_id>`s in ascending ASCII order requiring `Delete` or `Keep` resolution. | `NOM-SYNC-003`, `NOM-SYNC-004` |
| `InvalidRetentionDays` | Caller-supplied `retention_days` parameter is outside `1..=3650`. | `NOM-SYNC-003`, `NOM-SYNC-004` |

### A.2 Normative Rule ID Index

| Rule ID | Normative Rule Title | Section |
| :--- | :--- | :--- |
| `NOM-SYNC-001` | Scope, Conformance, and Dual Sync Granularity | [Section 1](#1-scope-conformance-and-dual-sync-granularity-nom-sync-001) |
| `NOM-SYNC-002` | Header `modified` Revision Rules | [Section 2](#2-header-modified-revision-rules-nom-sync-002) |
| `NOM-SYNC-003` | `deleted` Tombstone Lifecycle and Save-Time Expiry Pruning | [Section 3](#3-deleted-tombstone-lifecycle-and-save-time-expiry-pruning-nom-sync-003) |
| `NOM-SYNC-004` | Deterministic Reconciliation Pipeline | [Section 4](#4-deterministic-reconciliation-pipeline-nom-sync-004) |
| `NOM-SYNC-005` | Transport Independence, Graceful Degradation, and Layer 2 Merge Rules | [Section 5](#5-transport-independence-graceful-degradation-and-layer-2-merge-rules-nom-sync-005) |
| `NOM-SYNC-ERR-001` | Synchronization Outcomes and Rule ID Index | [Appendix A](#appendix-a-synchronization-outcomes-and-rule-id-index-nom-sync-err-001) |

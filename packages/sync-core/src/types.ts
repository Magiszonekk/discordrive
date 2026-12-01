// discordrive-next sync core: data model.

export type NodeId = string;
export type OpId = string;
export type UploadId = string;
export type VersionId = string;
export type NodeKind = "file" | "folder";

/**
 * Rules version implemented by this build. Recorded in every log entry.
 *
 * History:
 *  1 - first stage-1 rules (provisional answers to the stage-1 questions).
 *  2 - owner decisions of 2026-10-05 (DECISIONS.md): folder trash takes unseen
 *      nodes along (Q1), silent trash skip (Q2), partial purge keeping unseen
 *      nodes (Q3), conflict copy in the author's local time (Q6), identical
 *      content is not a conflict (Q7), group ops skip only "skipped" members (Q9).
 *  3 - `relocate` (the same content of a version moved
 *      to other storage locations: new manifestRef, no conflict, no content change)
 *      and optional piece locations (`pieces`) in content. Entries of rules 2 replay
 *      exactly as before (applyEntry branches on entry.rulesVersion).
 *  4 - spaces: a third system root `gallery` (the account's photo space, apart from the
 *      Drive). It is made by the first applied entry of rules 4. A node's space is the root its
 *      parent chain ends in; a move between spaces is a plain move. Where rules 3, 3b and
 *      4 put a node into „Odzyskane”, a node of the Gallery goes to the Gallery's root
 *      instead (the intended parent's space, else the op's optional `space`). Logs of
 *      rules 2 and 3 replay exactly as before ("gallery" is never a client ID: 7 chars).
 *  5 - node attributes: `set_attr` sets or clears a display attribute of a file (`thumbHidden`: show the
 *      file-type icon instead of its thumbnail on every device). The later op wins; no conflict, no
 *      notice. Kept through renames, moves, the trash and new versions; a rule-7 copy keeps it too.
 *      Nodes without attributes keep exactly their old state (the field is absent).
 *  6 - two more display attributes of a file: `favorite` (the account's favourites) and `archived`
 *      (hidden from the Gallery's timeline, kept in albums and search). Same `set_attr` op and the same
 *      rules as `thumbHidden` (the later op wins, no conflict, kept through renames, moves, the trash and
 *      new versions); only the attribute name is new, so a log of rules 5 replays exactly as before and a
 *      device writes 6 only once someone uses one of the new attributes.
 */
export const RULES_VERSION = 6;
/**
 * Rules version clients write. Lags RULES_VERSION while a new version rolls out: every reader
 * (web, desktop, phone, the plain server) learns to replay it first, writers switch later, so a
 * client that has not updated yet stops with "update the client" only once data needs it.
 */
export const WRITE_RULES_VERSION = 3;
/**
 * Oldest rules version this build can still replay. Version 1 logs are not
 * replayable: no v1 log exists outside tests (stage 1 never ran against a
 * real server), so keeping a second rule set would be cost without data.
 * Version 2 logs exist (previews since 2026-10-06) and replay unchanged.
 */
export const MIN_REPLAY_RULES_VERSION = 2;

/** Fixed system node IDs. Both are roots (parentId = null) and can never be deleted. */
export const ROOT_ID: NodeId = "root";
/** System folder „Odzyskane” (rule 3b/4). Separate root, so its name never collides with user folders. */
export const RECOVERED_ID: NodeId = "recovered";
export const SYSTEM_IDS: ReadonlySet<NodeId> = new Set([ROOT_ID, RECOVERED_ID]);
/**
 * Rules 4: root of the Gallery space. Made by the first applied rules-4 entry (not by initIndex, so a log
 * of rules 2-3 keeps its exact state); a system node from then on. Not a valid client ID (too short).
 */
export const GALLERY_ID: NodeId = "gallery";
/** The two spaces of an account: the Drive (Files, the disk in the system) and the Gallery. */
export type Space = "drive" | "gallery";

export interface DeviceInfo {
  /** Stable device ID (random). */
  id: string;
  /** Human label shown in conflict copies (rule 7). */
  name: string;
}

// ---------------------------------------------------------------------------
// Content (tree layer only keeps a pointer; the chunk list lives in the manifest layer)

/**
 * Where the pieces (fragments + manifest) of one version are, summed per location:
 * per-channel stats, unavailable files and the remove-channel impact come from the local index, without loading
 * manifests). Backend-neutral: `loc` is the placement's locationId (the webhook ID on Discord). Sorted by `loc`,
 * unique. Optional: versions written before rules v3 have none (a device backfills them locally from the manifests).
 */
export interface PieceLoc {
  loc: string;
  /** Pieces stored there (fragments, plus 1 for the manifest when it is there). */
  n: number;
  /** Their stored (ciphertext) bytes. */
  bytes: number;
}

/** Content payload carried by create/new_content_version. */
export interface ContentRef {
  /** Random, client-generated. Identifies this version of this file. */
  versionId: VersionId;
  /** Upload whose fragments hold this version (rule 8). Must be committed and unused. */
  uploadId: UploadId;
  /** Plaintext size in bytes (display). */
  sizeBytes: number;
  /**
   * Opaque locator of the (encrypted) manifest in the manifest layer.
   * The tree never contains chunk lists.
   */
  manifestRef: string;
  chunkCount: number;
  /**
   * SHA-256 of the file plaintext, lowercase hex (Q7). The uploading client
   * computes it while streaming the plaintext through the chunker, before
   * encryption; it travels only inside the (encrypted) op payload and the
   * (encrypted) tree, so the server never sees it in metadata only. Optional:
   * without it a concurrent version is always a conflict.
   */
  plaintextSha256?: string;
  /** Rules v3: piece locations (see PieceLoc). */
  pieces?: PieceLoc[];
}

/** A version as stored in the tree. */
export interface FileVersion extends Omit<ContentRef, "plaintextSha256" | "pieces"> {
  plaintextSha256: string | null;
  /** Rules v3: piece locations; absent for versions written before (or by a client that did not send them). */
  pieces?: PieceLoc[];
  /** Who wrote it and when (device clock, display only: rule 7 copy label). */
  device: DeviceInfo;
  createdAt: number;
  /** Author's UTC offset in minutes at createdAt (envelope tzOffsetMin, Q6). */
  tzOffsetMin: number;
  /** Log position that made it current. */
  seq: number;
}

export interface ChangeMark {
  seq: number;
  deviceId: string;
}

export interface NodeRecord {
  id: NodeId;
  kind: NodeKind;
  /** Effective name (after rule-2 suffixing). Unique among non-trashed siblings (case-folded). */
  name: string;
  /** null only for the two system roots. */
  parentId: NodeId | null;
  /**
   * Set when the node itself was trashed (not when an ancestor was).
   * seq: the trash op. at: start of the 30-day retention clock (server time of
   * the trash op; reset by a purge that had to keep unseen nodes, Q3).
   */
  trashed: { seq: number; at: number } | null;
  created: ChangeMark;
  nameChanged: ChangeMark;
  /** Last time the node was put where it is now: create, move, restore, recovery. */
  placed: ChangeMark;
  /** Files only. */
  content: FileVersion | null;
  /** Set when the node landed in „Odzyskane” by a rule (3, 3b, 4). */
  recoveredFrom: { parentId: NodeId | null; path: string[] | null; seq: number } | null;
  /** Set on rule-7 conflict copies. */
  conflictOf: { nodeId: NodeId; seq: number } | null;
  /** Rules 5: display attributes (files only). Absent = none set (a node of older rules never has it). */
  attrs?: NodeAttrs;
}

/** Rules 5/6: attributes a `set_attr` op can set. Only set ones are stored (`true`); clearing removes the key. */
export interface NodeAttrs {
  /** Show the file-type icon instead of the thumbnail (every device of the account). Rules 5. */
  thumbHidden?: true;
  /** The account's favourite (Gallery). Rules 6. */
  favorite?: true;
  /** Hidden from the Gallery's timeline, kept in albums and search (Gallery only). Rules 6. */
  archived?: true;
}
export type NodeAttr = keyof NodeAttrs;
export const NODE_ATTRS: readonly NodeAttr[] = ["thumbHidden", "favorite", "archived"];
/** Rules 6 added `favorite` and `archived`; a `set_attr` of one of them needs rules 6. */
export const RULES6_ATTRS: readonly NodeAttr[] = ["favorite", "archived"];
/** The lowest rules version an instance must replay for a client to write `attr` (older ones refuse the op). */
export function minRulesForAttr(attr: NodeAttr): number {
  return RULES6_ATTRS.includes(attr) ? 6 : 5;
}
/** Whether an instance replaying rules `instanceRules` accepts a `set_attr` of `attr` from this client. */
export function canWriteAttr(instanceRules: number, attr: NodeAttr): boolean {
  return Number(instanceRules) >= minRulesForAttr(attr);
}

export type UploadStatus =
  /** upload_begin applied, fragments may be in flight. */
  | "open"
  /** upload_commit applied: fragments final, not yet referenced by a file. */
  | "committed"
  /** Referenced by exactly one file version. */
  | "bound"
  /** Was bound, the version is gone (purged or superseded). Fragments deletable after retention. */
  | "released"
  /** upload_abort applied. Fragments deletable right away. */
  | "aborted";

export interface UploadRecord {
  id: UploadId;
  status: UploadStatus;
  began: ChangeMark;
  /** For bound/released: the version that uses (used) the fragments. */
  boundTo: { nodeId: NodeId; versionId: VersionId; seq: number; deviceId: string } | null;
  /** For released/aborted. */
  ended: { seq: number; at: number; reason: "purged" | "superseded" | "aborted"; opId: OpId } | null;
  /**
   * Rules v3: last `relocate` applied to the bound version (its entry holds the manifestRef the
   * version had when it was released; cleanup reads it from there). Absent = never relocated.
   */
  relocated?: { seq: number; at: number };
}

export interface IndexMeta {
  /** Last applied log position (0 = empty log). */
  headSeq: number;
  /** Highest rules version seen in the applied log. */
  rulesVersion: number;
}

// ---------------------------------------------------------------------------
// Operations. All reference node IDs, never paths.

export interface CreateOp {
  type: "create";
  nodeId: NodeId;
  kind: NodeKind;
  parentId: NodeId;
  name: string;
  /** Required for files, forbidden for folders. */
  content?: ContentRef;
  /**
   * Rules 4: the space the author meant (default "drive"). Read only when the parent is gone
   * (purged): rule 4 then puts the node into that space's recovery place.
   */
  space?: Space;
}
export interface RenameOp {
  type: "rename";
  nodeId: NodeId;
  name: string;
}
export interface MoveOp {
  type: "move";
  nodeId: NodeId;
  parentId: NodeId;
}
export interface TrashOp {
  type: "trash";
  nodeId: NodeId;
}
export interface RestoreOp {
  type: "restore";
  nodeId: NodeId;
}
export interface PurgeOp {
  type: "purge";
  nodeId: NodeId;
}
export interface NewContentVersionOp {
  type: "new_content_version";
  nodeId: NodeId;
  /** Version the author edited (null if the author never saw any version). */
  baseVersionId: VersionId | null;
  content: ContentRef;
  /** Name the author knew; used when the file was purged meanwhile (rule 3b). */
  nameHint: string;
  /** Rules 4: the space of the file as the author knew it (rule 3b, default "drive"). */
  space?: Space;
}
export interface UploadBeginOp {
  type: "upload_begin";
  uploadId: UploadId;
}
export interface UploadCommitOp {
  type: "upload_commit";
  uploadId: UploadId;
}
export interface UploadAbortOp {
  type: "upload_abort";
  uploadId: UploadId;
}
/**
 * Rules v3: the version bound to `uploadId` now lives elsewhere (same bytes, copied to other
 * storage locations: a channel was moved away). Replaces its manifestRef (and pieces). Not a
 * content change: no conflict, no "unseen content" mark, the version ID and seq stay. Applies
 * only while the upload is bound to that version (current version of a file, trash included);
 * otherwise skipped silently (the version was purged or superseded meanwhile: the copies are
 * garbage the mover deletes). Not in leaseGuard: it does not change the upload's state (rule 8).
 */
export interface RelocateOp {
  type: "relocate";
  uploadId: UploadId;
  versionId: VersionId;
  /**
   * The manifestRef the mover copied from. Compare-and-swap: when the version has another one by
   * now (a concurrent relocate won), this one is stale. Also what cleanup deletes later: the old
   * copies (pieces of `from` not reused by `manifestRef`), once no kept snapshot base predates it.
   */
  from: string;
  manifestRef: string;
  pieces?: PieceLoc[];
}
/** Rules 5: set (`value` true) or clear a display attribute of a file. The later op wins. */
export interface SetAttrOp {
  type: "set_attr";
  nodeId: NodeId;
  attr: NodeAttr;
  value: boolean;
}
/**
 * Group operation (Q9): members skipped by a conflict rule are left out and
 * the rest applies; a rejected (invalid) member rolls back the whole group.
 */
export interface GroupOp {
  type: "group";
  ops: SingleOp[];
}

export type SingleOp =
  | CreateOp
  | RenameOp
  | MoveOp
  | TrashOp
  | RestoreOp
  | PurgeOp
  | NewContentVersionOp
  | UploadBeginOp
  | UploadCommitOp
  | UploadAbortOp
  | RelocateOp
  | SetAttrOp;

export type Operation = SingleOp | GroupOp;

/** What a client submits (op payload is encrypted in the real system; opId/rulesVersion/baseSeq/leaseGuard are plaintext for the server). */
export interface OpEnvelope {
  opId: OpId;
  rulesVersion: number;
  /** Last log position the author had applied when it created the op. */
  baseSeq: number;
  device: DeviceInfo;
  /** Device clock, display only. */
  createdAt: number;
  /**
   * Author's UTC offset in minutes at createdAt (CEST = 120). Display only:
   * the rule-7 conflict copy name shows the author's local time (Q6).
   * Integer in [-1080, 1080]; missing = 0. Encrypted with the payload, like
   * createdAt and device (not in the server's plaintext list).
   */
  tzOffsetMin?: number;
  /**
   * Rule 8: uploads this op touches (begin/commit/abort, or content bound by
   * create/new_content_version). Plaintext, like the leases themselves.
   * The server accepts the op only while the submitting device holds an
   * unexpired lease on each of them; apply() rejects upload-touching ops
   * that do not list their upload here.
   */
  leaseGuard?: UploadId[];
  op: Operation;
}

/** A log entry: envelope + position assigned by the server (arbiter). */
export interface LogEntry extends OpEnvelope {
  seq: number;
  /** Server clock at sequencing. Used for retention timers only, never for ordering. */
  serverTime: number;
}

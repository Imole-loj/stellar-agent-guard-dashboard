"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useFormValidation } from "../lib/guard/useFormValidation.ts";
import type { PolicyDraft } from "../lib/guard/policyForm.ts";
import {
  EMPTY_DRAFT,
  POLICY_DEFAULT_NOTES,
  POLICY_FIELD_LABELS,
  buildPolicyConfig,
  describeDraft,
  draftFromConfig,
  policyDraftsEqual,
  policyFieldInputId,
  validatePolicyDraftFields,
  type PolicyDefaultNote,
} from "../lib/guard/policyForm.ts";
import { useUnsavedChangesWarning } from "../lib/guard/useUnsavedChangesWarning.ts";
import {
  POLICY_PRESETS,
  SECURITY_PROFILES,
  draftFromPreset,
  policyPresetById,
  type PolicyPreset,
  type SecurityProfile,
} from "../lib/guard/presets.ts";
import { installPolicy, revokePolicy } from "../lib/guard/guardOps.ts";
import { readTokenBalance, validatePolicy } from "../lib/guard/chain.ts";
import {
  assessAssetCapBalance,
  ASSET_BALANCE_FRESHNESS_MS,
  isAssetBalanceFresh,
  type AssetBalanceReading,
} from "../lib/guard/assetBalance.ts";
import {
  preflightDecision,
  type PolicyRuleGuidance,
  type PreflightDecision,
} from "../lib/guard/policyPreflight.ts";
import { historyShortcut, useHistoryState } from "../lib/guard/useHistoryState.ts";
import { usePwaActivity } from "../lib/guard/usePwaActivity.ts";
import { useModalFocus } from "../lib/guard/useModalFocus.ts";
import { computePolicyDiff, type PolicyDiff } from "../lib/guard/policyDiff.ts";
import { PolicyDiffModal } from "./PolicyDiffModal.tsx";
import { PolicyComparisonModal } from "./PolicyComparisonModal.tsx";
import { PolicyReviewPrintView } from "./PolicyReviewPrintView.tsx";
import type { InvokeResult } from "../lib/guard/submit.ts";
import { previewAuthorizationSummary } from "../lib/guard/submit.ts";
import type { AuthorizationContext } from "../lib/guard/authorizationSummary.ts";
import { NETWORK } from "../lib/guard/network.ts";
import {
  policyConfirmed,
  policyFailed,
  writeFailureReason,
  type PolicyOperation,
} from "../lib/guard/announceCopy.ts";
import { announce } from "../lib/guard/useAnnounce.ts";
import { noteVerifiedOutcome } from "../lib/guard/statusTransitions.ts";
import { refusedEventsFromDiagnostics } from "../lib/guard/telemetry.ts";
import { NO_POLICY_CONSEQUENCE, policyStateFrom } from "../lib/guard/policyState.ts";
import {
  exportAssetCapsCsv,
  exportAssetCapsJson,
  previewAssetCapImport,
  type AssetCapChange,
  type AssetCapImportPreview,
} from "../lib/guard/assetCapsCsv.ts";
import { screenDraft, screenKey } from "../lib/guard/securityChecker.ts";
import { useGuard } from "./GuardProvider.tsx";
import { MaliciousAddressModal } from "./MaliciousAddressModal.tsx";
import { ErrorBlock, ScopeNotice, WarningBanner, short, starLink } from "./bits.tsx";
import { ProtocolFunctionSelector } from "./ProtocolFunctionSelector.tsx";
import { CsvImportPreview } from "./CsvImportExport.tsx";
import { PolicySimulationView } from "./PolicySimulationView.tsx";
import {
  compareTokenMetadata,
  describeAssetCapMetadata,
  fetchTokenMetadata,
  formatTokenAmount,
  type TokenMetadata,
} from "../lib/guard/tokenMetadata.ts";
import { classifyFailure } from "../lib/guard/recoveryGuidance.ts";
import { RecoveryGuidanceBlock } from "./RecoveryGuidance.tsx";
import { writeControlState } from "../lib/guard/observerMode.ts";
import {
  bindToScope,
  guardScope,
  runScopedWrite,
  sameGuardScope,
  valueInScope,
  type GuardScope,
  type ScopeBound,
} from "../lib/guard/guardScoped.ts";
import { useToast } from "../lib/guard/useToast.ts";
import { exportPolicyDraft, importPolicyFromJson } from "../lib/guard/policySchema.ts";
import {
  allowlistNoteEntries,
  allowlistNoteKey,
  loadAllowlistNotes,
  saveAllowlistNotes,
  type AllowlistNoteKind,
  type AllowlistNotes,
} from "../lib/guard/policyNotes.ts";

/**
 * The no-code configurator.
 *
 * The form is validated locally before a wallet is ever prompted, and the policy
 * is encoded by the SDK's `policyToScVal` rather than by a hand-rolled encoder —
 * the host converts the map into a typed struct by walking entries in a required
 * order, so a second encoder would be a second place to get the field order wrong.
 */
type PolicyOutcome =
  { kind: "invalid"; issues: string[] } | { kind: "invoked"; result: InvokeResult };

/**
 * What an operator approved: the draft as it stood, the diff they were shown
 * (none for an export, which writes nothing), and the authorization copy they
 * confirmed next to it. It is bound to the guard it was produced for, so it can
 * only ever be spent on that guard.
 *
 * The authorization travels inside the approval instead of being re-read from the
 * panel's props when the write runs (issue #343), so what the pipeline checks is
 * literally what was on screen. A guard, wallet or network that moved while the
 * dialog was open produces a transaction that no longer matches that copy, and the
 * write is refused before the wallet is prompted.
 */
type PolicyApproval = ScopeBound<{
  draft: PolicyDraft;
  diff: PolicyDiff | null;
  authorization: AuthorizationContext | null;
}>;
type PolicyImportApproval = ScopeBound<PolicyDraft>;
type AssetBalanceState =
  { kind: "success"; reading: AssetBalanceReading } | { kind: "error"; error: string };
type ScopedPolicyNotes = { scope: GuardScope; notes: AllowlistNotes };

/** Speak a policy write's outcome, with the reason when it did not land. */
function speakPolicy(operation: PolicyOperation, reason: string, guard?: string): void {
  const spoken = policyFailed(operation, reason, guard);
  announce(spoken.message, spoken.priority);
}

/**
 * The announcement for a finished policy write.
 *
 * A draft that never passed local validation is not a failed write — nothing was
 * signed and nothing can have changed — so it is announced as what it is, the
 * issues, instead of as a chain error the operator would read as a failed
 * transaction. `exportOnly` is likewise not a failure but not a change either:
 * the XDR is in the operator's hands and the account's policy is exactly as it
 * was, so that is what is said.
 */
function speakPolicyOutcome(
  operation: PolicyOperation,
  outcome: PolicyOutcome,
  exportOnly: boolean,
  guard?: string,
): void {
  if (outcome.kind === "invalid") {
    speakPolicy(
      operation,
      `the policy was not valid, so nothing was sent: ${outcome.issues.join("; ")}`,
      guard,
    );
    return;
  }
  if (outcome.result.kind === "submitted") {
    const spoken = policyConfirmed(operation, guard);
    announce(spoken.message, spoken.priority);
    // The write landed, so the next poll should not repeat it. Recorded here
    // because this is the only place that knows what the operator just did;
    // a policy that appears or vanishes from anywhere else is still announced.
    noteVerifiedOutcome({ hasPolicy: operation === "set_policy" });
    return;
  }
  speakPolicy(
    operation,
    writeFailureReason(
      outcome.result,
      exportOnly
        ? "the transaction was only exported, so nothing was submitted"
        : "the write did not complete",
    ),
    guard,
  );
}

export function PolicyForm() {
  const { signer, guard, server, refresh, snapshot, pushEvents, wallet, notifyTabs } = useGuard();
  // `null` means "not edited yet", which is what lets the form seed itself from
  // the installed policy without an effect: the seed is derived during render and
  // the operator's first keystroke takes over from it.
  const {
    state: draft,
    push: pushDraft,
    edit: editDraftRaw,
    undo,
    redo,
    canUndo,
    canRedo,
  } = useHistoryState<PolicyDraft | null>(null);
  const [busy, setBusy] = useState(false);
  // Unsaved work a service-worker update must not discard (#398): an edited
  // policy draft, and the write itself while the wallet is approving it.
  usePwaActivity(draft !== null, "draft");
  usePwaActivity(busy, "write");
  const [outcome, setOutcome] = useState<PolicyOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The contract's own verdict on the draft at the last install attempt (issue
  // #259): nothing until a preflight has run, then the failing §8 rule's copy.
  // Any edit clears it, because an edited draft is a new question to ask.
  const [preflightIssue, setPreflightIssue] = useState<
    (PolicyRuleGuidance & { rule: string }) | null
  >(null);
  // The approval behind the open diff dialog, bound to the guard it was computed
  // for. A stale one is unreachable (see `approval` below), and is cleared outright
  // when the active guard changes.
  const [pendingApproval, setPendingApproval] = useState<PolicyApproval | null>(null);
  const [assetCapChanges, setAssetCapChanges] = useState<Record<string, AssetCapChange>>({});
  // A parsed file waiting for the operator's explicit confirmation. Holding it
  // here (and not in the draft) is what makes the import a review step: cancel
  // discards the proposal, and the form is never half-applied.
  const [pendingAssetImport, setPendingAssetImport] = useState<AssetCapImportPreview | null>(null);
  // Token metadata is display-only state, keyed by canonical contract address so
  // a metadata refresh can never write into the draft or be mistaken for the
  // asset identity. Reads start when an address looks complete.
  const [assetMetadata, setAssetMetadata] = useState<Record<string, TokenMetadata | null>>({});
  const [metadataRefreshing, setMetadataRefreshing] = useState<Record<string, boolean>>({});
  const [metadataNotice, setMetadataNotice] = useState<string | null>(null);
  const [assetBalances, setAssetBalances] = useState<Record<string, AssetBalanceState>>({});
  const [balanceRefreshing, setBalanceRefreshing] = useState<Record<string, boolean>>({});
  const [balanceFreshnessTick, setBalanceFreshnessTick] = useState(0);
  const assetMetadataRef = useRef(assetMetadata);
  useEffect(() => {
    assetMetadataRef.current = assetMetadata;
  }, [assetMetadata]);
  const metadataInFlight = useRef(new Set<string>());
  const balanceInFlight = useRef(new Set<string>());
  // A preset is applied in two steps: choosing one stages it here, and the
  // confirmation dialog applies it. The draft is never replaced by a stray
  // change event on the select.
  const [pendingPreset, setPendingPreset] = useState<PolicyPreset | null>(null);
  const [pendingPolicyImport, setPendingPolicyImport] = useState<PolicyImportApproval | null>(null);
  const [revealedIssueField, setRevealedIssueField] = useState<keyof PolicyDraft | null>(null);
  const [showProfileComparison, setShowProfileComparison] = useState(false);
  const [showPrintReview, setShowPrintReview] = useState(false);
  // ── Which guard everything on this form belongs to ──────────────────────
  // The active guard is shared application context: the operator, another tab or
  // a link can change it while a draft, an approval or a write is still live.
  // The scope is read through a ref wherever it must reflect "now" — inside an
  // async write — and through render values everywhere else.
  const activeScope = guardScope(guard);
  const guardRef = useRef(guard);
  useEffect(() => {
    guardRef.current = guard;
  }, [guard]);
  const nowScope = () => guardScope(guardRef.current);
  // The guard (and network) the unsaved draft was started for.
  const [draftScope, setDraftScope] = useState<GuardScope | null>(null);
  const [policyNotesState, setPolicyNotesState] = useState<ScopedPolicyNotes | null>(null);
  // An unsaved draft that belongs to a different guard than the one now selected.
  // It is held, not applied and not dropped: the operator discards it explicitly
  // or switches back to it.
  const draftForOtherGuard =
    draft !== null && draftScope !== null && !sameGuardScope(draftScope, activeScope);
  const [seenScope, setSeenScope] = useState<GuardScope>(activeScope);
  const activeGuard = activeScope.guard;
  const activeNetwork = activeScope.network;
  const policyNotes =
    policyNotesState !== null && sameGuardScope(policyNotesState.scope, activeScope)
      ? policyNotesState.notes
      : {};
  useEffect(() => {
    const timer = window.setTimeout(
      () =>
        setPolicyNotesState({
          scope: { guard: activeGuard, network: activeNetwork },
          notes: activeGuard ? loadAllowlistNotes(activeNetwork, activeGuard) : {},
        }),
      0,
    );
    return () => window.clearTimeout(timer);
  }, [activeGuard, activeNetwork]);

  useEffect(() => {
    const readings = Object.values(assetBalances).filter(
      (state): state is Extract<AssetBalanceState, { kind: "success" }> =>
        state.kind === "success" && isAssetBalanceFresh(state.reading),
    );
    if (readings.length === 0) return;
    const nextExpiry = Math.min(
      ...readings.map((state) => state.reading.fetchedAt + ASSET_BALANCE_FRESHNESS_MS - Date.now()),
    );
    if (nextExpiry <= 0) return;
    const timer = window.setTimeout(
      () => setBalanceFreshnessTick((tick) => tick + 1),
      nextExpiry + 1,
    );
    return () => window.clearTimeout(timer);
  }, [assetBalances, balanceFreshnessTick]);
  if (!sameGuardScope(seenScope, activeScope)) {
    // The guard changed. Everything that was produced for the previous one — the
    // open approval, its outcome and error, a staged preset — is invalidated
    // here, during the render that first sees the new guard, so none of it is ever
    // shown (or confirmable) against the new one, even if the operator switches back.
    setSeenScope(activeScope);
    setPendingApproval(null);
    setOutcome(null);
    setError(null);
    setPreflightIssue(null);
    setPendingPreset(null);
    setPendingPolicyImport(null);
    setShowPrintReview(false);
    setShowProfileComparison(false);
    setAssetCapChanges({});
  }
  const approval = valueInScope(pendingApproval, activeScope);
  const policyImportApproval = valueInScope(pendingPolicyImport, activeScope);

  /**
   * What was installed when the current draft was started, as a comparable key.
   * When the chain moves on underneath an open draft — another tab, or another
   * operator, installs a policy — the draft is kept as typed and the change is
   * reported, never silently merged or overwritten (issue #542).
   */
  const [draftBaseKey, setDraftBaseKey] = useState<string | null>(null);
  // Set when this tab's own install lands: the next chain read is the policy
  // this draft just installed, so it becomes the draft's new base rather than
  // being reported as a change made elsewhere.
  const [rebaseDraft, setRebaseDraft] = useState(false);

  /** Replace the draft. Refused while the draft belongs to another guard. */
  function setDraft(next: PolicyDraft | null) {
    if (draftForOtherGuard) return;
    if (next === null) setDraftBaseKey(null);
    else if (draft === null) setDraftBaseKey(installedKey);
    pushDraft(next);
    setDraftScope(next === null ? null : activeScope);
    setPreflightIssue(null);
  }

  /** Coalesced text edit. Refused while the draft belongs to another guard. */
  function editDraft(next: PolicyDraft) {
    if (draftForOtherGuard) return;
    if (draft === null) setDraftBaseKey(installedKey);
    editDraftRaw(next);
    setDraftScope(activeScope);
    setPreflightIssue(null);
  }

  /** The explicit discard: the only way an edit for another guard is dropped. */
  function discardOtherGuardDraft() {
    pushDraft(null);
    setDraftScope(null);
    setAssetCapChanges({});
  }

  const csvInput = useRef<HTMLInputElement>(null);
  const jsonInput = useRef<HTMLInputElement>(null);
  const policyJsonInput = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const presetSelect = useRef<HTMLSelectElement>(null);
  const presetDialog = useRef<HTMLDivElement>(null);

  const confirmingPreset = pendingPreset !== null;

  // Same focus discipline as the freeze dialog (shared hook): move focus into
  // the modal, keep Tab inside it, close on Escape, and return focus to the
  // select afterwards. The hook's dialog stack keeps this trap inert while a
  // dialog above it (e.g. the secret-key alert) owns the keyboard.
  useModalFocus({
    open: confirmingPreset,
    containerRef: presetDialog,
    returnFocusRef: presetSelect,
    onDismiss: () => setPendingPreset(null),
  });

  function applyPreset(preset: PolicyPreset) {
    setDraft(draftFromPreset(preset));
    setAssetCapChanges({});
    setOutcome(null);
    setError(null);
    setPendingPreset(null);
  }

  // The flagged-address gate (issue #146). A hit on the embedded warning registry
  // must not reach a signature prompt, so a submit is intercepted and turned into
  // the warning modal until the operator has cleared both of its gates.
  //
  // `clearedKey` rather than a boolean, because consent is to a specific list of
  // addresses: confirming the policy above and then appending another flagged
  // address re-arms the gate instead of riding in on the earlier approval.
  const [clearedKey, setClearedKey] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<null | { exportOnly: boolean }>(null);
  const submitRef = useRef<HTMLButtonElement>(null);

  // Editing starts from the policy that is actually installed, not from an empty
  // form that looks like a reset. With nothing installed yet, it starts empty.
  const installedDraft =
    snapshot?.policy.ok && snapshot.policy.value !== null
      ? draftFromConfig(snapshot.policy.value)
      : EMPTY_DRAFT;
  const installedKey = JSON.stringify(installedDraft);
  // A draft for another guard is never shown as this guard's form: the form falls
  // back to what is actually installed here.
  const effective = draft !== null && !draftForOtherGuard ? draft : installedDraft;
  if (rebaseDraft && snapshot?.policy.ok === true && draftBaseKey !== installedKey) {
    setDraftBaseKey(installedKey);
    setRebaseDraft(false);
  }
  // The installed policy changed since this draft was started.
  const chainChangedUnderDraft =
    !rebaseDraft &&
    draft !== null &&
    !draftForOtherGuard &&
    draftBaseKey !== null &&
    snapshot?.policy.ok === true &&
    draftBaseKey !== installedKey;

  // Metadata reads follow the addresses actually present in the draft. The key
  // is sorted and de-duplicated so reordering rows does not trigger a re-read.
  const assetMetadataKey = [
    ...new Set(
      effective.assetCaps.map((row) => row.assetContractAddress.trim()).filter(isContractAddress),
    ),
  ]
    .sort()
    .join(",");
  const assetBalanceContracts = [
    ...new Set(
      effective.assetCaps.map((row) => row.assetContractAddress.trim()).filter(isContractAddress),
    ),
  ];
  const assetBalanceKey = assetBalanceContracts.sort().join(",");

  useEffect(() => {
    const addresses = assetMetadataKey === "" ? [] : assetMetadataKey.split(",");
    const missing = addresses.filter(
      (address) => !(address in assetMetadataRef.current) && !metadataInFlight.current.has(address),
    );
    if (missing.length === 0) return;

    // Debounced so typing an address only reads its metadata once the value is
    // a complete contract id, not on each keystroke.
    const timer = window.setTimeout(() => {
      for (const address of missing) {
        metadataInFlight.current.add(address);
        void fetchTokenMetadata(NETWORK.rpcUrl, address)
          .then((metadata) => {
            setAssetMetadata((current) => ({ ...current, [address]: metadata }));
          })
          .finally(() => {
            metadataInFlight.current.delete(address);
          });
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [assetMetadataKey]);

  /**
   * Re-read one asset's metadata on demand and report display changes.
   *
   * The comparison is informational: a changed decimal or symbol is surfaced to
   * the operator, and the cap and symbol they typed stay exactly as they are.
   */
  async function refreshAssetMetadata(contractId: string) {
    const previous = assetMetadataRef.current[contractId] ?? null;
    setMetadataRefreshing((current) => ({ ...current, [contractId]: true }));
    try {
      const next = await fetchTokenMetadata(NETWORK.rpcUrl, contractId, { force: true });
      setAssetMetadata((current) => ({ ...current, [contractId]: next }));
      if (previous) {
        const changes = compareTokenMetadata(previous, next);
        if (changes.length > 0) {
          setMetadataNotice(
            `Token metadata for ${short(contractId)} changed (${changes
              .map((change) => `${change.field}: ${change.before} → ${change.after}`)
              .join(", ")}). The cap and symbol in the draft were not modified.`,
          );
        } else if (next.source === "fallback" || next.source === "unavailable") {
          setMetadataNotice(
            `Token metadata for ${short(contractId)} could not be read. The cap and symbol in the draft were not modified.`,
          );
        } else {
          setMetadataNotice(`Token metadata for ${short(contractId)} is unchanged.`);
        }
      }
    } finally {
      setMetadataRefreshing((current) => ({ ...current, [contractId]: false }));
    }
  }

  const refreshAssetBalance = useCallback(
    async (contractId: string) => {
      const key = scopedBalanceKey(NETWORK.name, guard, contractId);
      if (!guard || balanceInFlight.current.has(key)) return;
      balanceInFlight.current.add(key);
      setBalanceRefreshing((current) => ({ ...current, [key]: true }));
      try {
        const result = await readTokenBalance(server, contractId, guard);
        if (result.ok) {
          setAssetBalances((current) => ({
            ...current,
            [key]: {
              kind: "success",
              reading: { balanceStroops: result.value, fetchedAt: Date.now() },
            },
          }));
        } else {
          setAssetBalances((current) => ({
            ...current,
            [key]: { kind: "error", error: result.error },
          }));
        }
      } catch (caught) {
        const detail = caught instanceof Error ? caught.message : String(caught);
        setAssetBalances((current) => ({ ...current, [key]: { kind: "error", error: detail } }));
      } finally {
        balanceInFlight.current.delete(key);
        setBalanceRefreshing((current) => ({ ...current, [key]: false }));
      }
    },
    [guard, server],
  );

  useEffect(() => {
    if (!guard || assetBalanceKey === "") return;
    const contracts = assetBalanceKey.split(",");
    const timer = window.setTimeout(() => {
      for (const contractId of contracts) {
        const key = scopedBalanceKey(NETWORK.name, guard, contractId);
        const state = assetBalances[key];
        if (
          !balanceInFlight.current.has(key) &&
          (state === undefined || (state.kind === "success" && !isAssetBalanceFresh(state.reading)))
        ) {
          void refreshAssetBalance(contractId);
        }
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [assetBalanceKey, assetBalances, guard, refreshAssetBalance]);

  const validation = buildPolicyConfig(effective);
  const issues = validation.ok ? [] : validation.issues;

  // Screened during render, like the validation above it, so the warning and the
  // disabled state can never disagree about what the draft contains.
  const screen = screenDraft(effective);
  const screenFingerprint = screenKey(effective);
  const awaitingOverride = screen.flagged && clearedKey !== screenFingerprint;

  const fieldErrors = useFormValidation(effective, validatePolicyDraftFields);
  // A draft that has been typed back to exactly what is installed loses
  // nothing on navigation, so it is not unsaved work. Held drafts for another
  // guard always are: they are not shown here and would not be re-created.
  const isDirty = draft !== null && !policyDraftsEqual(draft, installedDraft);
  useUnsavedChangesWarning(isDirty);

  // Nothing installed is default-deny, not a blank slate: the form is where that
  // state gets named before the operator is asked to fill anything in.
  const policyState = policyStateFrom(snapshot?.status);

  // Every write here is inert for the same reason, in the same words as every
  // other write control in the console (issue #101).
  const installControl = writeControlState(wallet, {
    busy,
    // A failing preflight blocks submission (issue #259). The block is cleared
    // by the next edit, which is also the only thing that could change the
    // verdict — re-signing an unchanged config would fail the same rule.
    extraDisabled: issues.length > 0 || draftForOtherGuard || preflightIssue !== null,
    label: "install the policy",
  });
  const exportControl = writeControlState(wallet, {
    busy,
    extraDisabled: issues.length > 0 || draftForOtherGuard,
    label: "export the policy",
  });
  const revokeControl = writeControlState(wallet, { busy, label: "revoke the policy" });
  // Revoking a policy that is not installed spends a signature and changes
  // nothing, so the button is inert in exactly the state the banner warns about.
  // The observer and in-flight reasons still win — "connect a wallet" is the
  // more actionable sentence, and it is the one that stays true.
  const nothingInstalled = policyState === "default-deny";
  const revokeDisabled = revokeControl.disabled || nothingInstalled;
  const revokeTitle =
    !revokeControl.disabled && nothingInstalled
      ? "No policy is installed, so there is nothing to revoke."
      : revokeControl.title;

  // Text edits are coalesced into one history step (see useHistoryState); every
  // other change (toggles, row removal, clear, import) is a step of its own.
  function set<K extends keyof PolicyDraft>(
    key: K,
    value: PolicyDraft[K],
    mode: "commit" | "text" = "commit",
  ) {
    const next = { ...effective, [key]: value };
    if (mode === "text") editDraft(next);
    else setDraft(next);
  }

  function updateAssetCaps(next: PolicyDraft["assetCaps"], mode: "commit" | "text" = "commit") {
    set("assetCaps", next, mode);
  }

  function updateAllowlistNote(kind: AllowlistNoteKind, entry: string, note: string) {
    const currentNotes =
      policyNotesState !== null && sameGuardScope(policyNotesState.scope, activeScope)
        ? policyNotesState.notes
        : activeScope.guard
          ? loadAllowlistNotes(activeScope.network, activeScope.guard)
          : {};
    const next = { ...currentNotes, [allowlistNoteKey(kind, entry)]: note };
    setPolicyNotesState({ scope: activeScope, notes: next });
    if (activeScope.guard) saveAllowlistNotes(activeScope.network, activeScope.guard, next);
  }

  function renderAllowlistNotes(kind: AllowlistNoteKind, text: string, label: string) {
    const entries = allowlistNoteEntries(text, kind);
    if (entries.length === 0) return null;
    return (
      <div className="field allowlist-notes">
        <span className="lbl">{label} purpose notes (optional, local only)</span>
        {entries.map((entry) => {
          const noteKey = allowlistNoteKey(kind, entry);
          return (
            <label className="field" key={noteKey}>
              <span className="tiny mono breakable">{short(entry, 12, 8)}</span>
              <input
                aria-label={`Purpose note for ${kind} ${entry}`}
                value={policyNotes[noteKey] ?? ""}
                onChange={(event) => updateAllowlistNote(kind, entry, event.target.value)}
                placeholder="Why is this entry allowed?"
              />
            </label>
          );
        })}
        <span className="hint">
          Saved in this browser for this guard and network only. Notes are not policy data and are
          never submitted to the contract.
        </span>
      </div>
    );
  }

  /**
   * Read and validate a bulk file without changing the draft.
   *
   * A file-level problem (empty, wrong header, invalid JSON) is reported as an
   * error. Everything else opens the review dialog, including a file with some
   * rejected rows: the operator sees exactly what would land and what would not.
   */
  async function previewAssetCaps(file: File, format: "csv" | "json") {
    const result = previewAssetCapImport(effective.assetCaps, await file.text(), format);
    if (!result.ok) {
      setPendingAssetImport(null);
      setError(`Asset-cap import failed: ${result.error}`);
      return;
    }
    setError(null);
    setPendingAssetImport(result.preview);
  }

  /** The only place an import touches the draft: after explicit confirmation. */
  function applyAssetCapsImport() {
    const preview = pendingAssetImport;
    if (!preview || preview.totals.accepted === 0) return;
    updateAssetCaps(preview.mergedRows);
    setAssetCapChanges((current) => ({ ...current, ...preview.changes }));
    setPendingAssetImport(null);
    setError(null);
    if (preview.totals.rejected > 0) {
      toast.warning(
        "Asset-cap import applied with rejections",
        `${preview.totals.accepted} accepted, ${preview.totals.rejected} rejected. Nothing was staged for the rejected rows.`,
      );
    } else {
      toast.success(
        "Asset caps imported",
        `${preview.totals.added} added, ${preview.totals.updated} updated. Review the draft before signing.`,
      );
    }
  }

  function downloadAssetCaps(filename: string, content: string) {
    const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  }

  function exportPolicyJson() {
    const result = exportPolicyDraft(effective, NETWORK.name);
    if (!result.ok) {
      setError(`Policy export failed: ${result.issues.map((issue) => issue.message).join("; ")}`);
      return;
    }
    downloadAssetCaps(result.filename, result.json);
    toast.success("Policy exported", result.filename);
  }

  async function importPolicyJson(file: File) {
    try {
      const source = await file.text();
      const result = importPolicyFromJson(source, NETWORK.name);
      if (!result.ok) {
        const detail = result.issues
          .map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message))
          .join("; ");
        setError(`Policy import failed: ${detail}`);
        toast.error("Policy import failed", { message: detail });
        return;
      }
      setPendingPolicyImport(bindToScope(activeScope, result.draft));
      setError(null);
      toast.success(
        "Policy file validated",
        "Review the preview before applying it to the unsaved form.",
      );
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setError(`Policy import failed: ${message}`);
      toast.error("Policy import failed", { message });
    }
  }

  /**
   * The single entry point for both policy-write buttons.
   *
   * A draft carrying a flagged address is diverted to the warning modal instead
   * of reaching the wallet. XDR export is gated by the same path on purpose: an
   * exported envelope is a policy update too, and it is the one an operator
   * signs later on a hardware wallet, out of reach of this warning.
   */
  function requestSubmit(exportOnly: boolean) {
    if (awaitingOverride) {
      setPendingAction({ exportOnly });
      return;
    }
    void submit(exportOnly);
  }

  function proceedDespiteFlaggedAddresses() {
    const action = pendingAction;
    if (!action) return;
    setClearedKey(screenFingerprint);
    setPendingAction(null);
    void submit(action.exportOnly);
  }

  function cancelOverride() {
    setPendingAction(null);
  }

  /**
   * A signed `set_policy` is what the guard enforces from then on, so an install
   * stops here to show the operator the diff first. Exporting XDR writes nothing
   * and needs no confirmation.
   */
  async function submit(exportOnly = false) {
    if (draftForOtherGuard) return;
    if (!exportOnly) {
      if (!validation.ok) return;
      // Preflight before anything is shown for signing (issue #259): the
      // contract dry-runs these exact bytes against its own §8 rules, so the
      // operator sees which rule would reject the policy without spending a
      // signature to find out. It is a read — no auth, no events, no writes —
      // and an unavailable read leaves the verdict open rather than blocking:
      // `set_policy` still rejects with `invalid_config` on chain, which is the
      // guarantee clients running an older contract keep.
      let verdict: PreflightDecision = { kind: "allow" };
      setBusy(true);
      try {
        verdict = preflightDecision(await validatePolicy(server, guard, validation.scval));
      } catch {
        // No verdict is available; the write proceeds and the contract guards.
      } finally {
        setBusy(false);
      }
      if (verdict.kind === "block") {
        setPreflightIssue({ rule: verdict.rule, field: verdict.field, message: verdict.message });
        return;
      }
      setPreflightIssue(null);
      const installed =
        snapshot?.policy.ok && snapshot.policy.value !== null ? snapshot.policy.value : null;
      // The approval carries the draft it was shown for, the guard it is for, and
      // the authorization the operator read in the dialog. That summary is read out
      // of a transaction built by the same builder the write will use, so "this
      // account signs set_policy on this guard, on this network" is a fact about the
      // envelope rather than a restatement of what the form thinks it is sending.
      setPendingApproval(
        bindToScope(activeScope, {
          draft: effective,
          diff: computePolicyDiff(installed, validation.config),
          authorization: previewAuthorizationSummary({
            contract: guard,
            fn: "set_policy",
            admin: wallet?.address ?? "",
            passphrase: NETWORK.passphrase,
          }),
        }),
      );
      return;
    }
    await runInstall(
      true,
      bindToScope(activeScope, { draft: effective, diff: null, authorization: null }),
    );
  }

  /**
   * Spend an approval. The write is built for the guard the approval was made for,
   * never for whichever guard is selected by the time this runs, and it does not
   * start at all if that guard is no longer the active one.
   */
  async function runInstall(exportOnly: boolean, approved: PolicyApproval | null) {
    setPendingApproval(null);
    if (!approved) return;
    setBusy(true);
    setError(null);
    setOutcome(null);
    const approvedGuard = approved.scope.guard;
    try {
      const run = await runScopedWrite({
        approval: approved.scope,
        activeScope: nowScope,
        write: (target) =>
          installPolicy({
            server,
            signer: signer(),
            guard: target,
            draft: approved.value.draft,
            exportOnly,
            // An install carries the summary the operator confirmed, including when
            // that summary was `null` — nothing shown means nothing confirmed, and the
            // pipeline refuses it rather than signing. An XDR export asks the wallet
            // for no signature at all, so it has nothing to carry.
            ...(exportOnly ? {} : { authorization: approved.value.authorization }),
          }),
      });
      if (run.kind === "stale") {
        // The guard changed before anything was built: no transaction exists.
        const reason = "the active guard changed, so nothing was signed or submitted";
        setError(`The policy was not written: ${reason}. Review it again for this guard.`);
        speakPolicy("set_policy", reason, approvedGuard);
        return;
      }
      const result = run.result;
      if (run.stillActive) setOutcome(result);
      if (result.kind === "invoked" && result.result.kind === "refused") {
        pushEvents(refusedEventsFromDiagnostics(result.result.diagnosticEvents, approvedGuard));
      }
      // Announce only a write that reached the chain; a refused call changed
      // nothing, so there is nothing for the other tabs to re-read. The event
      // names the guard that was written, not the one now on screen.
      if (result.kind === "invoked" && result.result.kind === "submitted") {
        if (!exportOnly && sameGuardScope(approved.scope, nowScope())) setRebaseDraft(true);
        notifyTabs("POLICY_UPDATED", {
          guard: approvedGuard,
          payload: { operation: "set_policy" },
        });
      }
      speakPolicyOutcome("set_policy", result, exportOnly, approvedGuard);
      if (!exportOnly && run.stillActive) {
        await refresh();
      }
    } catch (caught) {
      const detail = caught instanceof Error ? caught.message : String(caught);
      // A failure belongs to the guard that was written; show it only there.
      if (sameGuardScope(approved.scope, nowScope())) setError(detail);
      speakPolicy("set_policy", detail, approvedGuard);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(exportOnly = false) {
    // A revoke is a single click on the guard in front of the operator, so the
    // approval is that guard, taken now.
    const approved = activeScope;
    setBusy(true);
    setError(null);
    setOutcome(null);
    try {
      const run = await runScopedWrite({
        approval: approved,
        activeScope: nowScope,
        write: (target) => revokePolicy({ server, signer: signer(), guard: target, exportOnly }),
      });
      if (run.kind === "stale") {
        const reason = "the active guard changed, so nothing was signed or submitted";
        setError(`The policy was not revoked: ${reason}.`);
        speakPolicy("revoke_policy", reason, approved.guard);
        return;
      }
      const result = run.result;
      if (run.stillActive) setOutcome({ kind: "invoked", result });
      if (result.kind === "submitted") {
        notifyTabs("POLICY_UPDATED", {
          guard: approved.guard,
          payload: { operation: "revoke_policy" },
        });
      }
      speakPolicyOutcome("revoke_policy", { kind: "invoked", result }, exportOnly, approved.guard);
      if (!exportOnly && run.stillActive) {
        await refresh();
      }
    } catch (caught) {
      const detail = caught instanceof Error ? caught.message : String(caught);
      if (sameGuardScope(approved, nowScope())) setError(detail);
      speakPolicy("revoke_policy", detail, approved.guard);
    } finally {
      setBusy(false);
    }
  }

  function undoEdit() {
    if (busy || !canUndo || draftForOtherGuard) return;
    undo();
    setAssetCapChanges({});
  }

  function redoEdit() {
    if (busy || !canRedo || draftForOtherGuard) return;
    redo();
    setAssetCapChanges({});
  }

  // Attached to the form container, so the shortcuts only act while focus is inside
  // it. preventDefault also stops the browser's own per-field undo fighting ours.
  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const action = historyShortcut(event);
    if (!action) return;
    event.preventDefault();
    if (action === "undo") undoEdit();
    else redoEdit();
  }

  function issueForField(field: keyof PolicyDraft): string | undefined {
    return issues.find((issue) => issue.field === field)?.message;
  }

  function visibleError(field: keyof PolicyDraft): string | undefined {
    return fieldErrors[field] ?? (revealedIssueField === field ? issueForField(field) : undefined);
  }

  function validationAttributes(field: keyof PolicyDraft) {
    const error = visibleError(field);
    return {
      "aria-invalid": error ? true : undefined,
      "aria-describedby": error ? `policy-error-${field}` : undefined,
    };
  }

  function fieldError(field: keyof PolicyDraft) {
    const error = visibleError(field);
    return error ? (
      <span className="field-error tiny" id={`policy-error-${field}`} role="status">
        {error}
      </span>
    ) : null;
  }

  function focusIssue(field: keyof PolicyDraft): void {
    const message = issueForField(field);
    if (!message) return;
    setRevealedIssueField(field);
    document.getElementById(policyFieldInputId(field))?.focus();
    announce(`${POLICY_FIELD_LABELS[field]}: ${message}`);
  }

  function defaultNote(field: keyof PolicyDraft) {
    const note = POLICY_DEFAULT_NOTES.find((candidate) => candidate.field === field);
    return note ? <PolicyDefaultNote note={note} /> : null;
  }

  return (
    <div className="panel" id="policy" onKeyDown={onKeyDown}>
      <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
        <h2 style={{ margin: 0 }}>Guardrail policy</h2>
        <div className="row">
          <button
            className="secondary"
            type="button"
            onClick={undoEdit}
            disabled={busy || !canUndo || draftForOtherGuard}
            title="Undo (Ctrl+Z / Cmd+Z)"
            aria-label="Undo"
          >
            Undo
          </button>
          <button
            className="secondary"
            type="button"
            onClick={redoEdit}
            disabled={busy || !canRedo || draftForOtherGuard}
            title="Redo (Ctrl+Shift+Z / Cmd+Shift+Z / Ctrl+Y)"
            aria-label="Redo"
          >
            Redo
          </button>
        </div>
      </div>
      <ScopeNotice />

      {draftForOtherGuard && draftScope && (
        <div className="notice danger" role="alert" data-testid="other-guard-draft">
          <strong>Unsaved edits belong to a different guard</strong>
          <span className="tiny">
            These edits were started for{" "}
            <span className="mono">{short(draftScope.guard, 8, 6)}</span> ({draftScope.network}).
            They have not been applied to the guard now selected (
            <span className="mono">{short(guard, 8, 6)}</span>) and cannot be installed on it. The
            form below shows what is installed on the selected guard. Switch back to continue
            editing, or discard the edits.
          </span>
          <div className="row" style={{ marginTop: 6 }}>
            <button className="secondary" onClick={discardOtherGuardDraft}>
              Discard unsaved edits
            </button>
          </div>
        </div>
      )}

      {chainChangedUnderDraft && (
        <div className="notice warn" role="status" data-testid="policy-changed-under-draft">
          <strong>The installed policy changed while you were editing</strong>
          <span className="tiny">
            A new policy was installed on this guard (from another tab or another operator) after
            you started this draft. Your edits are kept as you typed them and nothing was merged.
            Review them against what is installed now before signing, or load the installed policy.
          </span>
          <div className="row" style={{ marginTop: 6 }}>
            <button
              className="secondary"
              onClick={() => {
                setDraft(null);
                setAssetCapChanges({});
              }}
              disabled={busy}
            >
              Load the installed policy
            </button>
          </div>
        </div>
      )}

      {policyState === "default-deny" && (
        <WarningBanner
          title="Nothing is installed on this account yet"
          action={
            <a className="cta" href="#install-policy">
              Install the policy below
            </a>
          }
        >
          <span className="tiny">
            {NO_POLICY_CONSEQUENCE} The form below starts from a blank draft because there is
            nothing to edit; installing it is what brings this account out of default-deny, and
            revoking is the action that puts it back.
          </span>
        </WarningBanner>
      )}

      <fieldset
        disabled={draftForOtherGuard}
        style={{ border: 0, padding: 0, margin: 0, minInlineSize: 0 }}
      >
        <PolicySimulationView policy={validation.ok ? validation.config : null} />
        <p className="tiny muted">
          Installing a policy resets the rolling window and restarts the dead-man-switch clock, so a
          freshly installed policy always starts with full grace.
        </p>

        <div className="row" style={{ marginBottom: 14 }}>
          <button
            className="secondary"
            type="button"
            onClick={() => policyJsonInput.current?.click()}
            disabled={busy}
          >
            Import Policy JSON
          </button>
          <button className="secondary" type="button" onClick={exportPolicyJson} disabled={busy}>
            Export Policy JSON
          </button>
          <button
            className="secondary"
            type="button"
            onClick={() => setShowProfileComparison(true)}
            disabled={busy}
            title="Compare policy profiles side-by-side without applying"
          >
            Compare Profiles
          </button>
          <input
            ref={policyJsonInput}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void importPolicyJson(file);
            }}
          />
        </div>

        <div className="preset-picker">
          <label className="field" style={{ maxWidth: 420 }}>
            <span className="lbl">Policy presets</span>
            <select
              ref={presetSelect}
              value=""
              disabled={busy}
              aria-label="Apply a policy preset"
              onChange={(event) => {
                const preset = policyPresetById(event.target.value);
                if (preset) setPendingPreset(preset);
              }}
            >
              <option value="">Choose a vetted starting point…</option>
              {POLICY_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.name} — {SECURITY_PROFILES[preset.securityProfile].label}
                </option>
              ))}
            </select>
            <span className="hint">
              Fills every field from a vetted archetype. You will be asked to confirm before your
              current draft is replaced.
            </span>
          </label>
          <div className="preset-legend">
            {POLICY_PRESETS.map((preset) => (
              <div key={preset.id} className="tiny">
                <SecurityProfileBadge profile={preset.securityProfile} />{" "}
                <strong>{preset.name}</strong>
                <span className="muted"> — {preset.explanation}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="split" style={{ marginTop: 14 }}>
          <div>
            <label className="field">
              <span className="lbl">Per-transaction cap (blank = off)</span>
              <input
                {...validationAttributes("perTxCap")}
                id={policyFieldInputId("perTxCap")}
                value={effective.perTxCap}
                inputMode="numeric"
                onChange={(event) => set("perTxCap", event.target.value, "text")}
                placeholder="1000"
              />
              {fieldError("perTxCap")}
              <span className="hint">Largest single SAC transfer the account will authorize.</span>
              {defaultNote("perTxCap")}
            </label>

            <label className="field">
              <span className="lbl">Rolling-window cap (blank = off)</span>
              <input
                {...validationAttributes("windowCap")}
                id={policyFieldInputId("windowCap")}
                value={effective.windowCap}
                inputMode="numeric"
                onChange={(event) => set("windowCap", event.target.value, "text")}
                placeholder="150"
              />
              {fieldError("windowCap")}
              <span className="hint">
                Total spend allowed inside a genuinely rolling window — not a fixed bucket that
                resets.
              </span>
              {defaultNote("windowCap")}
            </label>

            <label className="field">
              <span className="lbl">Rolling-window length (seconds)</span>
              <input
                {...validationAttributes("windowSecs")}
                id={policyFieldInputId("windowSecs")}
                value={effective.windowSecs}
                inputMode="numeric"
                onChange={(event) => set("windowSecs", event.target.value, "text")}
                placeholder="86400"
              />
              {fieldError("windowSecs")}
              <span className="hint">How far back the rolling sum looks.</span>
              {defaultNote("windowSecs")}
            </label>

            <label className="field">
              <span className="lbl">Dead-man grace (seconds, blank = off)</span>
              <input
                {...validationAttributes("dmsGraceSecs")}
                id={policyFieldInputId("dmsGraceSecs")}
                value={effective.dmsGraceSecs}
                inputMode="numeric"
                onChange={(event) => set("dmsGraceSecs", event.target.value, "text")}
                placeholder="skip"
              />
              {fieldError("dmsGraceSecs")}
              <span className="hint">
                Freeze the account automatically if the agent has not heartbeated within this many
                seconds.
              </span>
              {defaultNote("dmsGraceSecs")}
            </label>

            <span className="lbl">Active from / until (unix seconds, blank = unrestricted)</span>
            <div className="row form-inline-row" style={{ marginBottom: 12 }}>
              <input
                {...validationAttributes("activeFrom")}
                id={policyFieldInputId("activeFrom")}
                value={effective.activeFrom}
                inputMode="numeric"
                onChange={(event) => set("activeFrom", event.target.value, "text")}
                placeholder="from"
                aria-label="Active from"
              />
              <input
                {...validationAttributes("activeUntil")}
                id={policyFieldInputId("activeUntil")}
                value={effective.activeUntil}
                inputMode="numeric"
                onChange={(event) => set("activeUntil", event.target.value, "text")}
                placeholder="until"
                aria-label="Active until"
              />
            </div>
            {fieldError("activeFrom")}
            {fieldError("activeUntil")}
            {defaultNote("activeFrom")}
            {defaultNote("activeUntil")}
          </div>

          <div>
            <label className="field">
              <span className="lbl">Assets — SAC token contracts (one per line)</span>
              <textarea
                {...validationAttributes("assets")}
                id={policyFieldInputId("assets")}
                rows={3}
                value={effective.assets}
                onChange={(event) => set("assets", event.target.value, "text")}
                placeholder="CDCYDGBGS5AZ5BZS6XY2SK2PHJHSOEGTN3N4INCK34KF6GU2BGC7Z6MB"
              />
              {fieldError("assets")}
              <span className="hint">
                Transfers of these tokens get full recipient and amount enforcement.
              </span>
              {defaultNote("assets")}
            </label>
            {renderAllowlistNotes("asset", effective.assets, "Asset")}

            <div className="field">
              <span className="lbl">Per-asset cap overrides</span>
              <span className="hint">
                Local advisory overrides in integer stroops; these rows are not included in the
                on-chain policy. Imported rows are merged by contract address.
              </span>
              {defaultNote("assetCaps")}
              {metadataNotice && (
                <div className="notice" role="status">
                  <strong>Token metadata</strong>
                  <span className="tiny">{metadataNotice}</span>
                </div>
              )}
              <div className="row" style={{ margin: "8px 0" }}>
                <button
                  className="secondary"
                  type="button"
                  onClick={() => csvInput.current?.click()}
                  disabled={busy}
                >
                  Import CSV
                </button>
                <button
                  className="secondary"
                  type="button"
                  onClick={() => jsonInput.current?.click()}
                  disabled={busy}
                >
                  Import JSON
                </button>
                <button
                  className="secondary"
                  type="button"
                  onClick={() =>
                    downloadAssetCaps(
                      "asset-cap-overrides.csv",
                      exportAssetCapsCsv(effective.assetCaps),
                    )
                  }
                  disabled={busy || effective.assetCaps.length === 0}
                >
                  Export CSV
                </button>
                <button
                  className="secondary"
                  type="button"
                  onClick={() =>
                    downloadAssetCaps(
                      "asset-cap-overrides.json",
                      exportAssetCapsJson(effective.assetCaps),
                    )
                  }
                  disabled={busy || effective.assetCaps.length === 0}
                >
                  Export JSON
                </button>
                <input
                  ref={csvInput}
                  type="file"
                  accept=".csv,text/csv"
                  hidden
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) void previewAssetCaps(file, "csv");
                  }}
                />
                <input
                  ref={jsonInput}
                  type="file"
                  accept=".json,application/json"
                  hidden
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) void previewAssetCaps(file, "json");
                  }}
                />
              </div>
              {effective.assetCaps.length > 0 && (
                <table className="asset-caps">
                  <thead>
                    <tr>
                      <th>Asset contract</th>
                      <th>Max cap (stroops)</th>
                      <th>Symbol</th>
                      <th>Metadata</th>
                      <th>Guard balance</th>
                      <th aria-label="Actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {effective.assetCaps.map((row, index) => {
                      const assetContractId = row.assetContractAddress.trim();
                      const metadata = assetMetadata[assetContractId] ?? null;
                      const decimalsVerified =
                        metadata !== null &&
                        (metadata.decimalsVerified ?? metadata.source === "live");
                      const balanceKey = scopedBalanceKey(NETWORK.name, guard, assetContractId);
                      const balanceState = assetBalances[balanceKey];
                      const balanceReading =
                        balanceState?.kind === "success" ? balanceState.reading : null;
                      const balanceAssessment = assessAssetCapBalance(
                        row.maxCapStroops,
                        balanceReading,
                      );
                      const displayCap =
                        decimalsVerified && metadata
                          ? formatTokenAmount(row.maxCapStroops, metadata.decimals)
                          : null;
                      const displayBalance =
                        decimalsVerified && metadata && balanceReading
                          ? formatTokenAmount(
                              balanceReading.balanceStroops.toString(),
                              metadata.decimals,
                            )
                          : null;
                      return (
                        <tr key={row.assetContractAddress}>
                          <td>
                            <input
                              {...validationAttributes("assetCaps")}
                              id={index === 0 ? policyFieldInputId("assetCaps") : undefined}
                              aria-label={`Asset contract ${index + 1}`}
                              value={row.assetContractAddress}
                              onChange={(event) => {
                                const next = [...effective.assetCaps];
                                next[index] = { ...row, assetContractAddress: event.target.value };
                                updateAssetCaps(next, "text");
                              }}
                            />
                            {assetCapChanges[row.assetContractAddress] && (
                              <span className="pill ok asset-cap-badge">
                                {assetCapChanges[row.assetContractAddress]}
                              </span>
                            )}
                          </td>
                          <td>
                            <input
                              {...validationAttributes("assetCaps")}
                              aria-label={`Maximum cap ${index + 1} in stroops; ${
                                decimalsVerified && metadata
                                  ? `${metadata.decimals} decimal places`
                                  : "token precision unknown"
                              }`}
                              inputMode="numeric"
                              value={row.maxCapStroops}
                              onChange={(event) => {
                                const next = [...effective.assetCaps];
                                next[index] = { ...row, maxCapStroops: event.target.value };
                                updateAssetCaps(next, "text");
                              }}
                            />
                            <div className="hint tiny">
                              {decimalsVerified && metadata
                                ? `1 ${metadata.symbol} = ${10n ** BigInt(metadata.decimals)} stroops${
                                    displayCap === null
                                      ? ""
                                      : `; about ${displayCap} ${metadata.symbol}`
                                  }`
                                : "Token precision unknown; the exact stroop integer is retained."}
                            </div>
                          </td>
                          <td>
                            <input
                              {...validationAttributes("assetCaps")}
                              aria-label={`Symbol ${index + 1}`}
                              value={row.symbol}
                              onChange={(event) => {
                                const next = [...effective.assetCaps];
                                next[index] = { ...row, symbol: event.target.value };
                                updateAssetCaps(next, "text");
                              }}
                            />
                          </td>
                          <td>
                            {(() => {
                              const display = describeAssetCapMetadata({
                                contractId: row.assetContractAddress,
                                symbol: row.symbol,
                                maxCapStroops: row.maxCapStroops,
                                metadata,
                              });
                              const tier =
                                display.source === "live" && display.freshness === "current"
                                  ? "ok"
                                  : display.source === "unavailable" ||
                                      display.freshness === "stale"
                                    ? "danger"
                                    : "warn";
                              return (
                                <div className="asset-meta tiny">
                                  {metadata === null ? (
                                    <span className="muted">{display.sourceLabel}</span>
                                  ) : (
                                    <>
                                      <span className={`pill ${tier}`}>{display.source}</span>
                                      <span className="breakable">
                                        {metadata.name} ({metadata.symbol}),{" "}
                                        {display.decimalsVerified
                                          ? `${metadata.decimals} decimals`
                                          : "precision unknown"}
                                      </span>
                                      <div
                                        className="mono muted breakable"
                                        title={display.contractId}
                                      >
                                        {short(display.contractId, 12, 8)}
                                      </div>
                                      {display.approximate && (
                                        <div className="mono muted">≈ {display.approximate}</div>
                                      )}
                                      <div
                                        className={`${tier === "danger" ? "danger" : "muted"} tiny`}
                                      >
                                        {display.sourceLabel}
                                      </div>
                                      {display.warning && (
                                        <div className="tiny muted breakable">
                                          {display.warning}
                                        </div>
                                      )}
                                    </>
                                  )}
                                  <button
                                    className="secondary tiny"
                                    type="button"
                                    aria-label={`Refresh token metadata for ${row.symbol || row.assetContractAddress}`}
                                    disabled={
                                      busy ||
                                      !isContractAddress(assetContractId) ||
                                      metadataRefreshing[assetContractId] === true
                                    }
                                    onClick={() => void refreshAssetMetadata(assetContractId)}
                                  >
                                    {metadataRefreshing[assetContractId] ? "Reading…" : "Refresh"}
                                  </button>
                                </div>
                              );
                            })()}
                          </td>
                          <td>
                            {balanceReading ? (
                              <>
                                <div className="mono tiny">
                                  {displayBalance === null
                                    ? `${balanceReading.balanceStroops} stroops`
                                    : `${displayBalance} ${metadata?.symbol} (${balanceReading.balanceStroops} stroops)`}
                                </div>
                                <div className="tiny muted">
                                  Last read {new Date(balanceReading.fetchedAt).toLocaleString()}
                                  {isAssetBalanceFresh(balanceReading) ? " (fresh)" : " (stale)"}
                                </div>
                                {balanceAssessment === "exceeds" && (
                                  <div className="notice" role="status">
                                    <strong>Advisory only</strong>
                                    <span className="tiny">
                                      Cap for{" "}
                                      {row.symbol || metadata?.symbol || short(assetContractId)} (
                                      {short(assetContractId)}) exceeds this guard&apos;s fresh live
                                      balance as of{" "}
                                      {new Date(balanceReading.fetchedAt).toLocaleString()}. This
                                      local override does not alter or claim contract enforcement.
                                    </span>
                                  </div>
                                )}
                                {balanceAssessment === "unavailable" && (
                                  <div className="tiny muted">
                                    Balance is stale or the cap is not a valid integer; refresh
                                    before comparing.
                                  </div>
                                )}
                              </>
                            ) : balanceState?.kind === "error" ? (
                              <div className="danger tiny" role="alert">
                                Live balance read failed: {balanceState.error}
                              </div>
                            ) : !guard ? (
                              <span className="muted tiny">
                                Select a guard to read its balance.
                              </span>
                            ) : (
                              <span className="muted tiny">Reading live balance…</span>
                            )}
                            <button
                              className="secondary tiny"
                              type="button"
                              aria-label={`Refresh live balance for ${row.symbol || row.assetContractAddress}`}
                              disabled={
                                busy ||
                                !guard ||
                                !isContractAddress(assetContractId) ||
                                balanceRefreshing[balanceKey] === true
                              }
                              onClick={() => void refreshAssetBalance(assetContractId)}
                            >
                              {balanceRefreshing[balanceKey] ? "Reading…" : "Refresh balance"}
                            </button>
                          </td>
                          <td>
                            <button
                              className="secondary"
                              type="button"
                              aria-label={`Remove ${row.symbol || "asset override"}`}
                              onClick={() =>
                                updateAssetCaps(
                                  effective.assetCaps.filter((_, itemIndex) => itemIndex !== index),
                                )
                              }
                            >
                              Remove
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
              {fieldError("assetCaps")}
            </div>

            <label className="field">
              <span className="lbl">Recipients (one per line)</span>
              <textarea
                {...validationAttributes("recipients")}
                id={policyFieldInputId("recipients")}
                rows={3}
                value={effective.recipients}
                onChange={(event) => set("recipients", event.target.value, "text")}
                placeholder="GAOBCRXTCO4ZCBNHALJUMJJ5JDXNOUZ7U6VZJX4UBTXAHQEO66IPU6PH"
              />
              {fieldError("recipients")}
              {defaultNote("recipients")}
            </label>
            {renderAllowlistNotes("recipient", effective.recipients, "Recipient")}

            <div className="checkline">
              <input
                id="allow-any"
                type="checkbox"
                checked={effective.allowAnyRecipient}
                onChange={(event) => set("allowAnyRecipient", event.target.checked)}
              />
              <label htmlFor="allow-any">
                Allow any recipient (the caps still apply)
                <span className="hint">
                  With this off, a transfer to an address that is not listed is refused.
                </span>
              </label>
              {defaultNote("allowAnyRecipient")}
            </div>

            <label className="field">
              <span className="lbl">Protocols — allowlisted contracts (one per line)</span>
              <textarea
                {...validationAttributes("protocols")}
                id={policyFieldInputId("protocols")}
                rows={3}
                value={effective.protocols}
                onChange={(event) => set("protocols", event.target.value, "text")}
                placeholder="C…  or  C…:swap,deposit   (no colon = any function)"
              />
              {fieldError("protocols")}
              <span className="hint">
                Calls to contracts outside this list are refused. Window and pause state still apply
                to these calls; per-call amount and recipient limits do not.
              </span>
              {defaultNote("protocols")}
            </label>
            {renderAllowlistNotes("protocol", effective.protocols, "Protocol")}

            {/* The picker reads each contract's spec from chain, so a typo'd
              symbol is caught before the policy is installed rather than as a
              runtime authorization refusal. The textarea stays authoritative:
              the picker only edits the lines it is given. */}
            <ProtocolFunctionSelector draft={effective} set={set} />

            <div className="checkline">
              <input
                id="paused"
                type="checkbox"
                checked={effective.paused}
                onChange={(event) => set("paused", event.target.checked)}
              />
              <label htmlFor="paused">
                Start paused
                <span className="hint">
                  Installs the policy but refuses every call until resumed.
                </span>
              </label>
              {defaultNote("paused")}
            </div>
          </div>
        </div>
      </fieldset>

      {issues.length > 0 && (
        <div className="error" role="alert" data-testid="policy-validation-summary">
          <span className="t">This policy is not valid yet — fix these fields before review</span>
          <ul style={{ margin: "4px 0 0 16px", padding: 0 }}>
            {issues.map((issue) => (
              <li key={`${issue.field}-${issue.message}`} className="tiny">
                <a
                  href={`#${policyFieldInputId(issue.field)}`}
                  onClick={(event) => {
                    event.preventDefault();
                    focusIssue(issue.field);
                  }}
                >
                  {POLICY_FIELD_LABELS[issue.field]}
                </a>
                : {issue.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      <h3>Review</h3>
      <p className="tiny mono">{describeDraft(effective)}</p>

      {/* The contract's own verdict on the draft when it names a failing §8
        rule (issue #259). Local validation only knows what the form can
        express; this is the guard saying which rule *it* would reject — so it
        blocks the install until the draft is edited, which is also the only
        thing that could change the verdict. */}
      {preflightIssue && (
        <div className="error">
          <span className="t">The guard would reject this policy</span>
          <p className="tiny" style={{ margin: "4px 0 0" }}>
            <strong>{preflightIssue.field}:</strong> {preflightIssue.message}
          </p>
          <p className="tiny" style={{ margin: "4px 0 0" }}>
            Nothing was signed or submitted. Fix the field above and sign again.
          </p>
        </div>
      )}

      {screen.flagged && (
        <div className="error" role="status">
          <span className="t">
            {screen.findings.length === 1
              ? "1 address in this policy is on the warning registry"
              : `${screen.findings.length} addresses in this policy are on the warning registry`}
          </span>
          <ul style={{ margin: "4px 0 0 16px", padding: 0 }}>
            {screen.findings.map((finding) => (
              <li key={`${finding.field}-${finding.address}-${finding.entered}`} className="tiny">
                <span className="mono">{finding.address}</span> in {finding.field} —{" "}
                {finding.entry.reason}
              </li>
            ))}
          </ul>
          <span className="tiny">
            {awaitingOverride
              ? "Signing will require an explicit override in a warning dialog."
              : `Override recorded for this address list. Editing the addresses above will ask again. Registry ${screen.version}.`}
          </span>
        </div>
      )}

      <div className="form-actions row" style={{ marginTop: 14 }}>
        <button
          ref={submitRef}
          disabled={installControl.disabled}
          title={installControl.title}
          onClick={() => requestSubmit(false)}
        >
          {busy ? "Working…" : "Sign and install policy"}
        </button>
        <button
          className="secondary"
          disabled={exportControl.disabled}
          title={exportControl.title}
          onClick={() => requestSubmit(true)}
        >
          Export XDR
        </button>
        <button
          className="secondary"
          disabled={revokeDisabled}
          title={revokeTitle}
          onClick={() => void revoke()}
        >
          Revoke policy (default deny)
        </button>
        <button
          className="secondary"
          onClick={() => {
            setDraft(EMPTY_DRAFT);
            setAssetCapChanges({});
          }}
          disabled={busy || draftForOtherGuard}
        >
          Clear form
        </button>
        <button
          className="secondary"
          onClick={() => {
            setDraft(null);
            setAssetCapChanges({});
          }}
          disabled={busy || draft === null || draftForOtherGuard}
          title="Discard edits and load the policy currently installed on chain"
        >
          Load installed
        </button>
        <button
          className="secondary"
          type="button"
          onClick={() => setShowPrintReview(true)}
          disabled={busy || draftForOtherGuard}
          title="Open read-only printable review of proposed policy draft"
        >
          Review & Print
        </button>
      </div>

      {policyImportApproval && (
        <div className="modal-backdrop">
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="policy-import-preview-title"
          >
            <strong id="policy-import-preview-title">Preview imported policy draft</strong>
            <p className="tiny">
              This file targets the <strong>{NETWORK.name}</strong> network and passed schema and
              identifier validation. Applying it only replaces the editable form; it does not
              install a policy or change on-chain state.
            </p>
            <p className="tiny mono">{describeDraft(policyImportApproval)}</p>
            <p className="tiny muted">
              The draft remains unsaved until you complete the normal validation, simulation, wallet
              signing and post-write chain read.
            </p>
            <div className="row">
              <button
                onClick={() => {
                  setDraft(policyImportApproval);
                  setAssetCapChanges({});
                  setError(null);
                  setPendingPolicyImport(null);
                  toast.success("Policy draft applied", "Review it in the form before installing.");
                }}
              >
                Apply to form
              </button>
              <button className="secondary" onClick={() => setPendingPolicyImport(null)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingPreset && (
        <div className="modal-backdrop">
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="preset-confirm-title"
            ref={presetDialog}
            tabIndex={-1}
          >
            <strong id="preset-confirm-title">Replace current draft?</strong>
            <p className="tiny">
              Applying the {pendingPreset.name} preset overwrites every field in the form — caps,
              allowlists, active window, pause state and dead-man grace.
            </p>
            <p className="tiny">
              <SecurityProfileBadge profile={pendingPreset.securityProfile} />{" "}
              {SECURITY_PROFILES[pendingPreset.securityProfile].description}
            </p>
            <p className="tiny mono">{describeDraft(draftFromPreset(pendingPreset))}</p>
            <p className="tiny muted">
              The placeholder asset, recipient and protocol addresses in this preset must be
              replaced with your own before installing.
            </p>
            <div className="row">
              <button onClick={() => applyPreset(pendingPreset)}>Replace draft</button>
              <button className="secondary" onClick={() => setPendingPreset(null)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <ErrorBlock title="The policy write did not complete" detail={error} context="write" />
      )}

      {pendingAction && (
        <MaliciousAddressModal
          screen={screen}
          onCancel={cancelOverride}
          onProceed={proceedDespiteFlaggedAddresses}
          returnFocusTo={submitRef}
        />
      )}

      {outcome?.kind === "invoked" && (
        <OutcomeBlock result={outcome.result} verb="set_policy" onClose={() => setOutcome(null)} />
      )}
      {outcome?.kind === "invalid" && (
        <ErrorBlock
          title="The policy was rejected before signing"
          detail={outcome.issues.join("; ")}
        />
      )}

      {pendingAssetImport && (
        <CsvImportPreview
          preview={pendingAssetImport}
          busy={busy}
          onApply={applyAssetCapsImport}
          onCancel={() => setPendingAssetImport(null)}
        />
      )}

      {approval && approval.diff && pendingApproval && (
        <PolicyDiffModal
          diff={approval.diff}
          authorization={approval.authorization}
          expectedAccount={wallet?.address}
          signerAccount={wallet?.address}
          network={NETWORK.name}
          onConfirm={() => void runInstall(false, pendingApproval)}
          onCancel={() => setPendingApproval(null)}
        />
      )}

      {showProfileComparison && (
        <PolicyComparisonModal
          currentDraftConfig={validation.ok ? validation.config : null}
          installedConfig={
            snapshot?.policy.ok && snapshot.policy.value !== null ? snapshot.policy.value : null
          }
          activeGuard={guard}
          activeNetwork={NETWORK.name}
          onClose={() => setShowProfileComparison(false)}
        />
      )}

      {showPrintReview && (
        <PolicyReviewPrintView
          draft={effective}
          guard={guard}
          network={NETWORK.name}
          validationOverride={validation}
          onClose={() => setShowPrintReview(false)}
        />
      )}
    </div>
  );
}

/**
 * A complete-looking SAC contract id. Stellar strkeys are base32 (`A–Z2–7`),
 * so a 56-character `C…` prefix is the point at which a metadata read is worth
 * making; the server-side `Address.fromString` check still governs validity.
 */
function isContractAddress(value: string): boolean {
  return /^C[A-Z2-7]{55}$/.test(value.trim());
}

function PolicyDefaultNote({ note }: { note: PolicyDefaultNote }) {
  return (
    <span className="hint" data-testid={`policy-default-note-${note.field}`}>
      Default: {note.meaning}{" "}
      <a href={note.sourceUrl} target="_blank" rel="noreferrer">
        {note.sourceLabel}
      </a>
    </span>
  );
}

function scopedBalanceKey(network: string, guard: string, contractId: string): string {
  return `${network}\u0000${guard}\u0000${contractId}`;
}

/**
 * The security-profile badge: a colour-coded pill an operator can read at a
 * glance. The full description lives on `title` so the trade-off is available
 * without cluttering the row.
 */
function SecurityProfileBadge({ profile }: { profile: SecurityProfile }) {
  const meta = SECURITY_PROFILES[profile];
  return (
    <span className={`pill ${meta.pillClass}`} title={meta.description}>
      {meta.label}
    </span>
  );
}

export function OutcomeBlock({
  result,
  verb,
  onClose,
}: {
  result: InvokeResult;
  verb: string;
  onClose?: () => void;
}) {
  if (result.kind === "exported") {
    return (
      <div className="modal-backdrop" onClick={onClose}>
        <div className="modal" onClick={(e) => e.stopPropagation()}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: "16px",
            }}
          >
            <h2 style={{ margin: 0 }}>Exported Transaction XDR</h2>
            {onClose && (
              <button className="secondary" onClick={onClose}>
                Close
              </button>
            )}
          </div>
          <p className="tiny" style={{ marginBottom: "16px" }}>
            This unsigned transaction envelope is ready for external multi-sig signing.
          </p>
          <textarea
            readOnly
            value={result.xdr}
            style={{
              width: "100%",
              height: "120px",
              marginBottom: "16px",
              fontSize: "12px",
              fontFamily: "monospace",
            }}
          />
          <div className="row">
            <button onClick={() => navigator.clipboard.writeText(result.xdr)}>
              Copy to Clipboard
            </button>
            <button
              onClick={() => {
                const blob = new Blob([result.xdr], { type: "text/plain" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `unsigned-${verb}-${Date.now()}.tx`;
                a.click();
                URL.revokeObjectURL(url);
              }}
            >
              Download .tx
            </button>
          </div>
        </div>
      </div>
    );
  }
  if (result.kind === "submitted") {
    return (
      <div className="notice info">
        <strong>
          {verb} landed on chain — {starLink(result.hash)}
        </strong>
        <span className="tiny">
          Ledger {result.ledger ?? "—"}. The panel above re-reads the contract to show the policy
          that is actually installed; this receipt proves the write, not that it did what you
          expected.
        </span>
      </div>
    );
  }
  if (result.kind === "refused") {
    return (
      <div className="error">
        <span className="t">
          Refused during {result.stage} — nothing was broadcast, so this cost nothing
        </span>
        <span className="mono tiny">{result.detail}</span>
        <RecoveryGuidanceBlock
          guidance={classifyFailure({
            message: result.detail,
            stage: result.stage,
            context: "write",
          })}
        />
      </div>
    );
  }
  if (result.kind === "ambiguous") {
    return (
      <div className="error">
        <span className="t">
          Broadcast with no answer — the policy may or may not have changed: {starLink(result.hash)}
        </span>
        <span className="mono tiny">
          {result.detail} — re-read the contract, or look this hash up on the explorer, before
          sending anything again.
        </span>
      </div>
    );
  }
  if (result.kind === "cancelled") {
    return (
      <div className="warn notice" data-testid="policy-form-cancelled">
        <span className="t">Transaction signing cancelled — nothing was broadcast</span>
        <span className="mono tiny">{result.detail}</span>
      </div>
    );
  }
  return (
    <div className="error">
      <span className="t">Broadcast but rejected on chain — {starLink(result.hash)}</span>
      <span className="mono tiny">{result.detail}</span>
      <RecoveryGuidanceBlock
        guidance={classifyFailure({ message: result.detail, context: "write" })}
      />
    </div>
  );
}

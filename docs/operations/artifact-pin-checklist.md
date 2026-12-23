# Artifact Pin Change Checklist

> **WARNING:** Changing the pinned WASM identity affects deployment trust and requires coordinated, evidence-backed review. Complete every item below before a PR that changes the pinned artifact is merged. This checklist is referenced from [CONTRIBUTING.md](../../CONTRIBUTING.md) and the fixture workflow in [test-fixtures.md](./test-fixtures.md).

## 1. Source Revision and Provenance

- [ ] Identify the exact SDK source revision (`sourceRevision` in [`vendor/sdk-provenance.json`](../../vendor/sdk-provenance.json)) that builds the new WASM artifact. The vendored SDK tarball records its tarball path, version, SHA-256, SHA-512 integrity and source revision.
- [ ] Record the SDK commit hash and tag/version in the PR description, and say why the pinned artifact is changing.
- [ ] Update the vendored tarball, [`vendor/sdk-provenance.json`](../../vendor/sdk-provenance.json), `package.json` and `package-lock.json` together. `PHASE1_ARTIFACT.wasmHash` in [`lib/guard/network.ts`](../../lib/guard/network.ts) comes from the SDK's `GUARD_WASM_HASH`; the dashboard does not keep a second copy of the hash.
- [ ] Run `npm run check:sdk-provenance` and confirm the tarball hash and lockfile integrity match the recorded provenance. The checker only reads and hashes the tarball; it never extracts or runs it.

## 2. Hash and Byte Length Verification

- [ ] Fetch the new artifact's bytes from the artifact source contract: `PHASE1_ARTIFACT.guard`, which defaults to `TESTNET_ARTIFACT_SOURCE` on public testnet and can be pointed at another instance only through `NEXT_PUBLIC_ARTIFACT_SOURCE_CONTRACT_ID`. The environment override changes where bytes are read from; it never changes which bytes are accepted.
- [ ] Compute the SHA-256 hash of the fetched bytes and confirm it equals `PHASE1_ARTIFACT.wasmHash` (the SDK's `GUARD_WASM_HASH`).
- [ ] Confirm the byte length equals `PHASE1_ARTIFACT.wasmBytes` (currently `39673` in [`lib/guard/network.ts`](../../lib/guard/network.ts)); update that constant when the length changes.
- [ ] Run `verifyGuardWasm(bytes, PHASE1_ARTIFACT.wasmHash)` from `stellar-agent-guard-sdk` and confirm `ok: true`. This is the SDK helper the deploy flow and tests use for the hash comparison.
- [ ] Confirm the deployed-instance readers agree with the pin:
  - `verifyWasmIdentity(server, contractId)` in [`lib/guard/chain.ts`](../../lib/guard/chain.ts) reads the contract instance, fetches the WASM, hashes the fetched bytes, and compares that hash with the ledger's declared `wasmHash`.
  - `checkArtifact(server)` in [`lib/guard/guardOps.ts`](../../lib/guard/guardOps.ts) calls `verifyWasmIdentity(server, PHASE1_ARTIFACT.guard)` and requires the fetched hash and byte length to match the pin. `deployGuard` refuses with `GuardOperationError` before any upload, create or wallet prompt when `checkArtifact.ok` is false.
  - `buildIntegrityReport` and `buildIntegrityReportWithProgress` in [`lib/guard/wasmInspector.ts`](../../lib/guard/wasmInspector.ts) compare the bytes against the pin and the ledger's declared hash.
  - `artifactCodePresent(server, PHASE1_ARTIFACT.wasmHash)` in [`lib/guard/guardOps.ts`](../../lib/guard/guardOps.ts) checks whether the pinned bytecode is still a live `ContractCode` entry before the deploy assumes it can skip the upload.
- [ ] Confirm the pinned fixture files `tests/fixtures/phase1-artifact.wasm` and `tests/fixtures/pinnedGuard.wasm` are byte-identical to the new artifact; `tests/unit/fixtureProvenance.test.ts` checks their SHA-256 against the pin.
- [ ] Check the local sandbox deploy path in [`scripts/deploy-local.ts`](../../scripts/deploy-local.ts) (run it with `npm run sandbox` when Docker is available): step 1 fetches bytes from `--artifact-rpc`/`--artifact-source`, runs `verifyGuardWasm` and the byte-length check, and refuses to deploy on a mismatch; the deploy step uses `artifactCodePresent`; after creating the instance it runs `verifyWasmIdentity` on the predicted address and requires the exact pinned hash and byte length. The sandbox writes throwaway keys to a gitignored env file; never commit them.

## 3. Test Evidence

- [ ] Run the unit suite (`npm test`), which includes:
  - [`tests/unit/artifactPin.test.ts`](../../tests/unit/artifactPin.test.ts): `verifyGuardWasm` rejects wrong bytes, `PHASE1_ARTIFACT` has the expected shape, and the pinned length matches the expected value.
  - [`tests/unit/wasmInspector.test.ts`](../../tests/unit/wasmInspector.test.ts): `buildIntegrityReport` verdicts, including hash mismatch and ledger declaration disagreement.
  - [`tests/unit/chain.test.ts`](../../tests/unit/chain.test.ts): `verifyWasmIdentity` accepts matching bytes and rejects a missing contract.
  - [`tests/unit/fixtureProvenance.test.ts`](../../tests/unit/fixtureProvenance.test.ts): pinned fixture bytes hash to the pin.
  - [`tests/unit/sdkProvenance.test.ts`](../../tests/unit/sdkProvenance.test.ts): the vendored SDK provenance checker passes and catches a changed tarball.
  - [`tests/unit/deployGuard.test.ts`](../../tests/unit/deployGuard.test.ts): an existing predicted instance stops deployment before any write or wallet prompt.
- [ ] Run the browser artifact pin suite: `npx playwright test tests/e2e/artifactPin.spec.ts`. It checks that a mismatched artifact hash and a mismatched byte length are shown as `MISMATCH`, keep **Deploy guard** disabled, and send zero signing requests to the wallet mock, and that a valid artifact afterwards re-enables deploy through **Re-check artifact** without a page reload.
- [ ] Update the hardcoded pin values in tests when the hash or byte length changes: `tests/unit/artifactPin.test.ts` asserts the pinned byte length, and any unit fixture that embeds the old hash or byte length must be updated with it.
- [ ] If the pin change alters rejection behaviour or adds a new mismatch shape, extend the unit tests for the affected helper and add an E2E case so refusal before signing and re-check recovery stay covered.
- [ ] Paste the test results (command and summary) and any fixture or mock changes in the PR description.

## 4. Documentation Updates

- [ ] Update [`lib/guard/network.ts`](../../lib/guard/network.ts) → `PHASE1_ARTIFACT` only as needed: the hash comes from the SDK bump, `wasmBytes` changes with the byte length, and `guard` stays `TESTNET_ARTIFACT_SOURCE` unless Phase 1's instance address itself changes. `token` is the token contract address and is unrelated to the guard bytecode pin.
- [ ] Update every document that states the pinned hash or byte length:
  - [`docs/readme-claims.md`](../readme-claims.md) row 15 (Pinned bytecode hash) and its verification date.
  - [`docs/verification.md`](../verification.md) pinned bytecode verification row.
  - [`docs/guides/agent-integration.md`](../guides/agent-integration.md) Step 3 (Pinned WASM Hash and WASM Size).
  - [`docs/glossary.md`](../glossary.md) Pinned Bytecode entry.
  - [`docs/concepts/bytecode-verification-pinning.md`](../concepts/bytecode-verification-pinning.md) canonical hash.
  - [`tests/fixtures/README.md`](../../tests/fixtures/README.md) artifact hash and byte length.
  - [`docs/operations/test-fixtures.md`](./test-fixtures.md) pinned fixture inventory rows if the fixture bytes or source change.
  - This checklist if code paths, helper names or test files move.
- [ ] Search `docs/`, `tests/fixtures/README.md` and `tests/unit/` for the old hash or byte length (for example `grep -rn "f47919\\|39673" docs tests/unit tests/fixtures/README.md`) and update live statements and unit fixtures. Do not rewrite historical proof records (`tests/fixtures/phase3-proof*.json`); they are dated records of past runs. A new proof record comes only from re-running `npm run prove:phase3`, which spends testnet funds and is not part of the CI gate.
- [ ] Update `SPEC.md` only if the enforcement boundary wording changes, and run `node --import tsx --test tests/unit/scopeStatement.test.ts` to confirm the canonical statement still matches `README.md` and `SPEC.md`.
- [ ] Run `npm run test:docs` (all Markdown links and anchors, including this file) and `npm run check:docs-scripts`.

## 5. Independent Approval

- [ ] Tag at least one maintainer (for example `@aigbagbobila`) for review in the PR.
- [ ] Ensure the PR description contains every checklist item filled out with evidence: source revision, hashes, byte length, test commands and output.
- [ ] No secrets (wallet keys, seeds) may be committed or exposed in the PR. The dashboard is client-side and non-custodial.

## 6. Secrets and Deployment Safety

- [ ] Confirm no secret material (private keys, seeds, `.env.local`) is included in the change.
- [ ] Confirm no `NEXT_PUBLIC_*` change affects which bytecode is accepted:
  - `NEXT_PUBLIC_ARTIFACT_SOURCE_CONTRACT_ID` only selects the instance whose bytes are read; fetched bytes must still match the pinned hash and byte length. `scripts/deploy-local.ts` sets it to the predicted local guard for the sandbox only.
  - Network variables (`NEXT_PUBLIC_RPC_URL`, `NEXT_PUBLIC_NETWORK_PASSPHRASE`, `NEXT_PUBLIC_NETWORK_NAME`) are resolved and validated in `lib/guard/network.ts`; they do not change `PHASE1_ARTIFACT.wasmHash` or `PHASE1_ARTIFACT.wasmBytes`.
- [ ] Confirm the deploy flow still refuses bytecode that does not match the pinned hash and byte length:
  - `deployGuard` in `lib/guard/guardOps.ts` calls `checkArtifact` and throws before uploading or creating when the pin does not match.
  - The upload path runs `verifyGuardWasm` on the fetched bytes and creates the contract with `PHASE1_ARTIFACT.wasmHash`; after creation it re-reads the predicted instance with `verifyWasmIdentity` and reports `verified` only when the hash and byte length match the pin.
  - `components/DeployPanel.tsx` displays the artifact verdict (`matches` or `MISMATCH`) and keeps **Deploy guard** disabled until a matching artifact is read; the E2E suite pins this behaviour.
  - `scripts/deploy-local.ts` refuses to upload unless the fetched bytes pass `verifyGuardWasm` and the length check, and refuses unless the local instance re-read matches the pin.

---

### How to Use This Checklist

1. Complete every item in the PR description and paste the evidence (hashes, byte length, command output). Do not mark an item done without checking it against this checkout.
2. Link this checklist in the PR description and tag a maintainer for review.
3. A maintainer reviews the completed checklist before merging.

### Rationale

- The pinned artifact is the **single source of trust** for what bytecode gets deployed. Changing it without rigorous verification undermines the entire security model.
- The dashboard is **client-side only** and **non-custodial** — it holds no keys and never signs on behalf of the operator. All writes are signed by the operator's own wallet.
- Live chain reads are **authoritative**: the deploy flow reads the instance and bytes from the network, checks the fetched bytes against the pin and the ledger's declared hash, and refuses to proceed on a mismatch. Failures are explicit and never silently fall back to different bytecode.

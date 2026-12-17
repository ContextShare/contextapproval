# ContextShare Approval

`@contextshare/contextapproval` 0.1.0 is a dependency-free Node 22 library for ranking questions and checking a proposed set of defaults. It works on a caller's already-authorized view. The [live Approval board](https://github.com/ContextShare/contextshare/blob/9b1037404875e1553bf2bfd9dd07302c06ead25f/docs/components/approval.md) remains in core.

```js
import { uncertainty, compareItems, previewDefaults, recheckDefaults } from '@contextshare/contextapproval';

const { eligible, skipped } = previewDefaults(selectedReferences, visibleItems);
const ranked = visibleItems.map(item => ({
  ...item, uncertainty: uncertainty(item.question.options)
})).sort(compareItems);
if (eligible.length) {
  const stillEligible = recheckDefaults(eligible, refreshedVisibleItems).eligible;
}
```

- `uncertainty` returns normalized Shannon entropy for 2–12 option confidences with a sum within 0.001 of one. Missing or inconsistent values return `null`. `compareItems` takes the scored rows and orders them by uncertainty descending, UTC ISO `created_at`, then ID.
- `previewDefaults` takes 1–100 unique `{ id, revision }` references. Supply canonical UUIDs and positive integer revisions. Each visible item has an effective `state` and a `question` with `impact`, `recommended_id` and options with unique IDs. The result contains only `eligible` triples (ID, revision, choice ID) and `skipped` IDs with reasons.
- `recheckDefaults` further restricts an exact list of eligible triples on fresh data. Changed, withdrawn, offline, sensitive and unreviewed items cannot enter the result.

This package never saves, authorizes or submits a decision. The caller must authenticate, compute the effective state, verify an expiring preview against its exact list, and recheck permissions inside the transaction before committing. See the [core reviewer](https://github.com/ContextShare/contextshare/blob/9b1037404875e1553bf2bfd9dd07302c06ead25f/src/lib/approval/reviewer.ts).

Run `npm test` offline. Jenkins checks the package on each push to `main`. The archive and its checksum are build artifacts. The component job never accesses the production database.

### Delivery

Jenkins runs the package tests offline and publishes the verified npm archive,
source and SHA-256 manifest to the private Linux worker registry keyed by full
Git commit. A successful job triggers the core integration pipeline through
its Jenkins upstream subscription. The application checks the current main
revision again before deployment. Package publication alone never deploys.

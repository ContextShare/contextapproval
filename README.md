# ContextShare Approval

Approvals owns the question inbox, task history, bridges, reviewer and waiter routes.

## Automatic decisions

Open **Auto-approval** on the Approvals page, enable **Auto-approve across all
sessions**, set **Uncertainty below** and choose **Save**. The switch starts
off. The setting follows your account across devices. Each new question or
revision from an authorized, active waiter uses the setting in force when
it arrives. Changing the setting leaves earlier questions and answers alone.

The default limit is 0.5. Use 0.001 through 1 with up to three decimal
places. A normal question qualifies only when one option has the highest
confidence and its uncertainty (`1 − confidence`) is strictly below the
limit. At 0.5, a confidence of 0.55 qualifies and 0.50 stays in the inbox.
At 0.2, 0.80 stays in the inbox. Ties and incomplete scores need a reviewer.
The recommendation affects bulk review. The inbox uses normalized entropy
to rank questions. Neither affects automatic selection.

Security-sensitive and destructive questions always need individual review.
Clients can also mark a question `manual_only: true` or an option
`requires_text: true`. A required reply needs a nonempty **Reason**. If the
leading option needs a reply, the reviewer gets the question with all its
choices. Automatic selection never substitutes a lower-scoring option.
Older clients can use common English prompts such as “Other (specify)” or
“Enter a name in the Reason field”. Detection of free text is best effort.
Use the explicit fields for reliable enforcement. These restrictions also
apply to bulk recommendations.

History shows which choices were automatic, their confidence, uncertainty,
threshold and policy version. The original agent receives the answer through
the usual claim and acknowledgment flow. A retry returns the saved decision.
An automatic decision skips the pending-question notification.

An eligible owner signed in with OIDC receives `auto_approval` from
`GET /api/v1/approvals`. The initial value is
`{"enabled":false,"threshold":0.5,"version":0}`. To update it, send
`{"action":"set_auto_approval","enabled":true,"threshold":0.5,"version":0}`
to `POST /api/v1/approvals` with the browser session and CSRF header.
Use the current version on every save. A stale version returns HTTP 409.
Reload the latest setting before editing again. Core migration 074 stores
the policy by owner. Each change is recorded in the audit log.

## Revisions and branches

Use the **Revision** menu to inspect earlier option cards, demos, questions
and replies. Only the current open revision accepts a choice. To revisit a
proposal, select its revision and choose **Branch from revision**. The
agent can revise a pending question or submit a fresh one after closure.
Every branch needs a new decision.

The display label `revision_label` may be dotted. Keep using integer
`revision` for all updates. On an open question, `clarify` accepts an
optional `source_revision` alongside the current revision. The waiter
receives `clarification_source` with the selected revision, label and prompt.
An ordinary clarification advances 2.1 to 2.2. A new branch from 2.1 starts
at 2.1.1. For an acknowledged, cancelled, local or expired source, submit a
fresh `create` with a new UUID, `source_id` and numeric `source_revision`
in the same owner's task. This starts a new review at API revision 1.

## Option previews

The Codex adapter can [attach a small HTML page](https://github.com/ContextShare/contextshare/blob/main/docs/approval-adapter.md#attach-an-html-preview)
when creating or revising a question. Add `--preview bounded=bounded.html`
for the option named `bounded`. Each page can use 16 KiB of UTF-8 text,
all pages together 40 KiB and the entire encoded request 64 KiB. Keep
credentials and real user data out of examples.

Choose **Approval folder** to view read-only pages in `approval/<UUID>/`
in Artifacts. The waiting session’s project takes precedence and must be
active and owned by the reviewer. If the session has no project, the first
HTML upload uses the task’s explicit primary project or its only linked
project. The same ownership rule applies, with one exception. A current
administrator who owns the session, task and approval can use an active
legacy project with no owner. Another user’s project never qualifies.

If no project qualifies, the folder stays with the task. To link it later,
open the folder, choose **Link to project**, check the proposed project
and choose **Confirm link**. Artifacts checks eligibility again when you
confirm. Repeating the same confirmation is safe. Linking leaves the
session, approval history, decision and uploaded pages unchanged.

Changing the task’s primary project cannot move a linked folder. Removing
its task link, archiving the project, changing project ownership or losing
the admin role required for an unowned project hides the folder and blocks
preview reuse. A fresh branch gets its own folder on its first upload.

Core migration 070 stores pages privately by approval, revision and option.
Migration 071 stores new task links separately. Older links in approval
history still require project ownership. The waiter can reuse the verified
demo reference for the same option on a later revision of that question.
A new approval ID requires a fresh upload.

An option can also pin a JSON or HTML demo in the current task’s private
Artifacts folder. Send `demo` with `asset_id`, `version` and `sha256` on
the option. Omit it for an ordinary text choice. Both creation and revision
check the owner's file and exact version. The agent receives no file access.

The board labels these questions **UI demos**. The selected question shows
a thumbnail for each demo. Choose **Preview demo** to
filter sample rows, switch views and expand details without choosing an
answer. A saved question always refers to its original file version.
**Open in Artifacts** opens the exact version in a read-only page, including
from history. A change to the session’s project hides the original preview.
Only the owner’s browser reads the file. The JSON viewer accepts
`contextshare.ui-demo.v1` with `sample: true` and table, timeline or board
views. Supply fictional data only. Strings display as plain text. The
format has no executable actions, arbitrary URLs, HTML or data connectors.
HTML files use the shared Artifacts viewer. An isolated frame permits local
controls such as disclosure rows and checkboxes. It blocks scripts, forms,
navigation and network or project data access. See the
[preview guide](https://github.com/ContextShare/contextshare/blob/main/docs/components/artifacts.md)
for format limits.

## ContextShare integration

The full application imports the reviewed [host sources](src/host) and their
tests from the versioned package. The core build verifies every destination
and checksum before compiling. Host modules run inside the authenticated
application with its existing database, authorization and audit boundaries.
The plain build excludes these modules. Core 0.4.69 or newer in the 0.4
series supports this integration.

The original implementation and history through
[core 0.4.51](https://github.com/ContextShare/contextshare/tree/2b4b28f)
remain available for comparison. Make feature changes in this repository.
Jenkins runs the library and host checks on push. The core integration
suite uses the packaged sources and a disposable database.

## Library entry point

`@contextshare/contextapproval` 0.2.8 is a dependency-free Node 22 library for ranking questions and checking proposed decisions. It works on a caller's already-authorized view.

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
- `individualReview(question, choiceId)` identifies questions and choices that need individual review.
- `automaticChoice(question, threshold)` returns `{choice_id, confidence, uncertainty}` for a qualifying option, or `null` when the question needs a reviewer.
- `previewDefaults` takes 1–100 unique `{ id, revision }` references. Supply canonical UUIDs and positive integer revisions. Each visible item has an effective `state` and a `question` with `impact`, `recommended_id` and options with unique IDs. The result contains only `eligible` triples (ID, revision, choice ID) and `skipped` IDs with reasons.
- `recheckDefaults` further restricts an exact list of eligible triples on fresh data. Changed, withdrawn, offline, sensitive and unreviewed items cannot enter the result.

The algorithm entry point never saves, authorizes or submits a decision. The caller must authenticate, compute the effective state, verify an expiring preview against its exact list, and recheck permissions inside the transaction before committing. See the [host reviewer](src/host/src/lib/approval/reviewer.ts).

Jenkins checks the package on each push to `main`. The archive and its checksum are build artifacts. The component job never accesses the production database.

### Delivery

Jenkins runs the package tests offline and publishes the verified npm archive,
source and SHA-256 manifest to the private Linux worker registry keyed by full
Git commit. A successful job triggers the core integration pipeline through
its Jenkins upstream subscription. The application checks the current main
revision again before deployment. Package publication alone never deploys.

### Shared components

Initialize the pinned [ContextShare CDK](https://github.com/ContextShare/contextsharecdk)
with `git submodule update --init --checkout -- lib` before packaging.
The core app uses the CDK controls for this component’s UI. This repository
uses its offline verification script in `ci/verify.sh`. The host supplies React and the shared UI controls at build time. Standalone tests still work without the submodule.

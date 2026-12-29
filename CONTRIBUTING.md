# Contributing

Changes land on `develop`. `main` is updated only by the release pull request from `develop`.

Until `package.json` exists on the base and the head, pull request CI and the local A38 jobs record that the module is not here yet and succeed. Removing it after it has landed fails them. Once `package.json` is present, those jobs are:

- `npm ci` and `npm run lint`
- `npm ci` and `npm run build:types`
- `npm ci` and `npm run test:coverage`
- `npm ci` and `npm audit --audit-level=critical`

Use Node 22.

The report process is the A38 standard in [DFXswiss/agent docs/a38.md](https://github.com/DFXswiss/agent/blob/3528240c62d72e8f50f8ec5ddda0c4d213f0f04a/docs/a38.md). Two reviews are required before Ready. One review is enough only when the pull request opener is listed in one_review_authors in the trusted .github/pr-guard.json on the default branch. A missing file, a missing key, or an empty list keeps two reviews required. An entry that exists only on the pull request head does not count. No A38 guard workflow runs here, and no guard sets Ready. Once the approval gate of agent.dfx.swiss is switched on for this repository, it publishes the check run `agent/approval` on each pull request into `develop`. Until it has posted `agent/approval` on such a pull request, the missing check run does not lift the review rule: the person who merges checks by hand that Review 1 and Review 2 exist for exactly the head to merge, that neither has an open merge blocker, and that the light checks of that head are green. Whether a review of a head is a record of the platform or a review comment is defined in [Review records](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#review-records) of the A38 standard and the document it links. The exception for `one_review_authors` above never waives Review 2 for a merge. This repository does not keep its own copy of that process.

CodeQL is a GitHub check, not a local A38 job. It analyzes on pushes to `develop` and `main`, on a pull request into `main`, and on a pull request into `develop` that has the `ci:full` label. A pull request into `develop` without that label records that analysis is not required for that pull request.

The workflows use GitHub-hosted runners only, never self-hosted ones. The time limits keep every chain that a pull request, a comment or a push starts under ten minutes. A chain counts as one run: the jobs it waits for (`needs`), the waiting in concurrency groups and the follow-up runs it starts (`workflow_run`, `workflow_dispatch`). Make a slow job faster instead of raising its `timeout-minutes`.

- `module-pr.yaml` (the checks Lint, Types, Test and Audit): the four jobs run in parallel with 3 minutes each, on pull requests and on every push to `develop`. The longest run so far took 32 seconds. A new commit of a pull request cancels the run of the older one; every push run has a concurrency group of its own (keyed by its run ID), so it neither waits nor is cancelled.
- `pr-review-bot.yml` (Review): 3 minutes, on pull requests only. The longest run so far took 25 seconds. A new commit cancels the run of the older one.
- `codeql.yml`: Select CodeQL scope 1 minute, then Analyze 2 minutes, 3 minutes together. The longest run so far took 51 seconds. A new commit of a pull request cancels the run of the older one; every push run on `develop` or `main` has a concurrency group of its own (keyed by its run ID), so it neither waits nor is cancelled, also when both branches get the same commit.
- `a38-guard.yml`: 3 minutes for a pull request, a comment or a finished CI run (`workflow_run`). The event group is shared by the whole repository; it runs one job and keeps at most one waiting (a newer waiting run replaces it), so an event run waits at most 3 minutes. The longest run so far took 104 seconds. The scheduled sweep of all open pull requests may take 45 minutes; it is no pull request or push run.
- `auto-release-pr.yaml`: 2 minutes. It queues behind its own previous run (at most 2 minutes) and then dispatches `main-from-develop.yml`, which has 2 minutes.
- `cancel-closed-pr-ci.yaml`: 2 minutes. `ci-on-ready.yaml`: 5 minutes, no queue and no follow-up run.

The longest chains:

- A commit of a pull request or a push to `develop`: Module PR CI, Review or CodeQL (3), then dfx pr guard through `workflow_run`, waiting behind the one guard event run in progress, for example the `pull_request_target` run of the same commit (3), and running (3): 3 + 3 + 3 = 9 minutes.
- A comment: dfx pr guard waiting (3) and running (3): 6 minutes.
- A push to `develop` that opens the release pull request: Auto Release PR waiting (2) and running (2), then Main only from develop (2): 6 minutes.
- A closed pull request: Cancel leftover CI (2), then dfx pr guard through `workflow_run` for a cancelled run, waiting (3) and running (3): 8 minutes.

A held fork run that dfx pr guard approves starts at its approval; it is a new run and not part of the comment's chain. No workflow dispatches into another repository.

The release pull request from `develop` to `main` is opened by `auto-release-pr.yaml` with `GITHUB_TOKEN`. GitHub creates no `pull_request_target` run for it, and its `pull_request` runs wait for the approval of a person. Its checks therefore come from the runs on the same commit: the push runs of `module-pr.yaml` and `codeql.yml` on `develop`, and `main-from-develop.yml`, which the release workflow dispatches. `module-pr.yaml` passes the base branch to `need-module.sh` as `MODULE_BASE_REF`, on a push `develop` itself, because GitHub does not let a workflow override `GITHUB_BASE_REF`, which is empty outside pull request events. Review runs only on pull requests and is therefore not a required check for `main`.

No workflow has a write scope at the workflow level; each write scope is given only to the job that needs it. Pull requests from forks get no secret: the checks of a pull request read none, their token is read-only, and checkouts keep no credential. The Review job may write only to post its comment on a pull request from this repository; a fork pull request gets a read-only token. The rule is "no write token for pull request code". Two runs that a fork pull request can start get a write scope, and both run base-branch code only: dfx pr guard (`a38-guard.yml`) runs on `pull_request_target` and `issue_comment` with the write scopes its guide requires, from the pinned and reviewed commit of DFXswiss/agent; `cancel-closed-pr-ci.yaml` runs on `pull_request_target` when a pull request is closed, with `actions: write` to cancel its leftover runs. Neither checks out or runs the pull request. `main-from-develop.yml` runs on `pull_request_target` read-only and never checks out the pull request either. Nothing is published from a pull request. Every action from outside this repository is pinned to a full commit SHA.

Report vulnerabilities through the private advisory form linked from `SECURITY.md`.

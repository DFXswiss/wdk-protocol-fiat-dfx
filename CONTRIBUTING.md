# Contributing

Changes land on `develop`. `main` is updated only by the release pull request from `develop`.

Until `package.json` exists on the base and the head, pull request CI and the local A38 jobs record that the module is not here yet and succeed. Removing it after it has landed fails them. Once `package.json` is present, those jobs are:

- `npm ci` and `npm run lint`
- `npm ci` and `npm run build:types`
- `npm ci` and `npm run test:coverage`
- `npm ci` and `npm audit --audit-level=critical`

Use Node 22.

The report process is the A38 standard in [DFXswiss/agent docs/a38.md](https://github.com/DFXswiss/agent/blob/3528240c62d72e8f50f8ec5ddda0c4d213f0f04a/docs/a38.md). Two reviews are required before Ready. One review is enough only when the pull request opener is listed in one_review_authors in the trusted .github/pr-guard.json on the default branch. A missing file, a missing key, or an empty list keeps two reviews required. An entry that exists only on the pull request head does not count. This repository does not keep its own copy of that process.

CodeQL is a GitHub check, not a local A38 job. It analyzes on pushes to `develop` and `main`, on a pull request into `main`, and on a pull request into `develop` that has the `ci:full` label. A pull request into `develop` without that label records that analysis is not required for that pull request.

The workflows use GitHub-hosted runners only, never self-hosted ones. The time limits keep every run of a pull request, a comment or a push, waiting included, under ten minutes. Make a slow job faster instead of raising its `timeout-minutes`.

- `module-pr.yaml` (the checks Lint, Types, Test and Audit): the four jobs run in parallel with 8 minutes each, on pull requests and on every push to `develop`. A new commit of a pull request cancels the run of the older one; every push has a concurrency group of its own, so it neither waits nor is cancelled.
- `pr-review-bot.yml` (Review): 9 minutes, on pull requests only. A new commit cancels the run of the older one.
- `codeql.yml`: Select CodeQL scope 2 minutes, then Analyze 7 minutes. A new commit of a pull request cancels the run of the older one; every push to `develop` or `main` has a concurrency group of its own.
- `a38-guard.yml`: 4 minutes for a pull request, a comment or a finished CI run, so an event that waits for the one run in progress still ends within 8 minutes. The scheduled sweep of all open pull requests may take 45 minutes; it is no pull request or push run.
- `auto-release-pr.yaml` queues behind its own previous run: 4 minutes, so waiting and running end within 8 minutes. `main-from-develop.yml`, `cancel-closed-pr-ci.yaml` and `ci-on-ready.yaml` have one job of 5 minutes and no queue.

The release pull request from `develop` to `main` is opened by `auto-release-pr.yaml` with `GITHUB_TOKEN`, so GitHub starts no `pull_request` or `pull_request_target` run for it. Its checks come from the runs on the same commit: the push runs of `module-pr.yaml` and `codeql.yml` on `develop`, and `main-from-develop.yml`, which the release workflow dispatches. Review runs only on pull requests and is therefore not a required check for `main`.

Pull requests from forks get no secret: the checks of a pull request read none, their token is read-only, and checkouts keep no credential. Only the Review job may write, to post its comment on a pull request from this repository. The `pull_request_target` workflows never check out the pull request. Nothing is published from a pull request. Every action from outside this repository is pinned to a full commit SHA.

Report vulnerabilities through the private advisory form linked from `SECURITY.md`.

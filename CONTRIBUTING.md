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

Report vulnerabilities through the private advisory form linked from `SECURITY.md`.

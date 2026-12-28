# DFX WDK fiat module

This repository will hold the DFX fiat on/off-ramp module for Tether WDK.

The code is not on this branch yet. It will be added in one pull request.

Pull requests into `develop` are the working line. `main` only accepts `develop`, through the release pull request.

Quality gates follow the A38 standard in [DFXswiss/agent docs/a38.md](https://github.com/DFXswiss/agent/blob/3528240c62d72e8f50f8ec5ddda0c4d213f0f04a/docs/a38.md). Two reviews are required before Ready. One review is enough only when the pull request opener is listed in one_review_authors in the trusted .github/pr-guard.json on the default branch. A missing file, a missing key, or an empty list keeps two reviews required. An entry that exists only on the pull request head does not count. No A38 guard workflow runs here, and no guard sets Ready. Once the approval gate of agent.dfx.swiss is switched on for this repository, it judges these review rules on each pull request into `develop` and publishes the check run `agent/approval` there. Until the gate has posted `agent/approval` on a pull request into `develop`, nothing judges these review rules there: the person who merges checks the reviews of the head and its checks by hand. This repository does not keep its own copy of that process.

Report vulnerabilities through [GitHub Security Advisories](https://github.com/DFXswiss/wdk-protocol-fiat-dfx/security/advisories/new).

# CI runner budget

This file states what the automatic checks of this repository cost, per event and per job, in runner seconds.
The rule behind it is rule 7 of the [Pull request quality rules](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#pull-request-quality-rules) of the A38 standard.
The [workflow table](ci-workflows.md) names what starts each workflow on each branch, as the workflow files declare it.

GitHub Actions was switched off in this repository from 18 November to 29 December 2026.
Every figure below is still an estimate.
All but one come from the last runs before 18 November 2026; the figure of the Ready notice job is the time limit of the job.
The figures are to be replaced by measured ones from runs after 29 December 2026.

## Budget

All automatic checks of one push or one pull request update take at most 10 runner minutes (600 seconds) together.

## Sum per event

| Event | Seconds (estimate) | Sum |
| --- | ---: | --- |
| Update of a pull request into `develop` | 180 | 116 + 22 + 42 |
| Update of a pull request into `develop` with the label `ci:full` | 288 | 116 + 22 + 150 |
| Update of the release pull request into `main` | 295 | 116 + 22 + 150 + 7 |
| Push to `develop` | 570 | 116 + 150 + 9 + 295 |
| Push to `main` | 150 | 150 |

Every sum is below the budget.
A push to `develop` also updates the open release pull request, or opens it when there is none and `develop` has something to release.
The jobs of that update therefore count toward the push, also where they first wait for an approval.
When no release pull request is open and `develop` has no commit ahead of `main` or the same content as `main`, the push opens none and starts no check for it.
The sum of such a push is 116 + 150 + 9 = 275 seconds.
Opening a pull request, reopening it and changing its labels start the same jobs as an update.

## Seconds per job

Every figure is an estimate; the last column names its [basis](#basis-of-the-estimates).

| Event | Workflow | Job | Seconds | Basis |
| --- | --- | --- | ---: | --- |
| Update of a pull request into `develop` | `module-pr.yaml` | Lint | 29 | A |
| Update of a pull request into `develop` | `module-pr.yaml` | Types | 29 | A |
| Update of a pull request into `develop` | `module-pr.yaml` | Test | 29 | A |
| Update of a pull request into `develop` | `module-pr.yaml` | Audit | 29 | A |
| Update of a pull request into `develop` | `pr-review-bot.yml` | Review | 22 | B |
| Update of a pull request into `develop` | `codeql.yml` | Select CodeQL scope | 14 (`ci:full`: 50) | C (`ci:full`: D) |
| Update of a pull request into `develop` | `codeql.yml` | Analyze (actions) | 14 (`ci:full`: 50) | C (`ci:full`: D) |
| Update of a pull request into `develop` | `codeql.yml` | Analyze (javascript-typescript) | 14 (`ci:full`: 50) | C (`ci:full`: D) |
| Update of the release pull request into `main` | `module-pr.yaml` | Lint | 29 | A |
| Update of the release pull request into `main` | `module-pr.yaml` | Types | 29 | A |
| Update of the release pull request into `main` | `module-pr.yaml` | Test | 29 | A |
| Update of the release pull request into `main` | `module-pr.yaml` | Audit | 29 | A |
| Update of the release pull request into `main` | `pr-review-bot.yml` | Review | 22 | B |
| Update of the release pull request into `main` | `codeql.yml` | Select CodeQL scope | 50 | D |
| Update of the release pull request into `main` | `codeql.yml` | Analyze (actions) | 50 | D |
| Update of the release pull request into `main` | `codeql.yml` | Analyze (javascript-typescript) | 50 | D |
| Update of the release pull request into `main` | `main-from-develop.yml` | Main only from develop | 7 | E |
| Push to `develop` | `module-pr.yaml` | Lint | 29 | A |
| Push to `develop` | `module-pr.yaml` | Types | 29 | A |
| Push to `develop` | `module-pr.yaml` | Test | 29 | A |
| Push to `develop` | `module-pr.yaml` | Audit | 29 | A |
| Push to `develop` | `codeql.yml` | Select CodeQL scope | 50 | D |
| Push to `develop` | `codeql.yml` | Analyze (actions) | 50 | D |
| Push to `develop` | `codeql.yml` | Analyze (javascript-typescript) | 50 | D |
| Push to `develop` | `auto-release-pr.yaml` | Create Release PR | 9 | F |
| Push to `develop` | the four workflows of the release pull request | the nine jobs of its update above | 295 | A, B, D, E |
| Push to `main` | `codeql.yml` | Select CodeQL scope | 50 | D |
| Push to `main` | `codeql.yml` | Analyze (actions) | 50 | D |
| Push to `main` | `codeql.yml` | Analyze (javascript-typescript) | 50 | D |

## Other automatic starts

These events are neither a push nor a pull request update, so they are in no sum above.

| Event | Workflow | Job | Seconds | Basis |
| --- | --- | --- | ---: | --- |
| A pull request is closed or merged | `cancel-closed-pr-ci.yaml` | Cancel leftover CI | 20 | G |
| A draft becomes ready for review | `ci-on-ready.yaml` | Ready notice | at most 300 | H |
| A draft into `main` becomes ready for review, or a pull request into `main` is edited | `main-from-develop.yml` | Main only from develop | 7 | E |

## Basis of the estimates

The figures of A to G are durations of whole runs, the last ones before Actions were switched off.
They were read from the GitHub API and are recorded in the text of [pull request #17](https://github.com/DFXswiss/wdk-protocol-fiat-dfx/pull/17), without the IDs of the runs.
Where that text gives a minimum, a median and a maximum, the figure here is the median.

| Basis | Whole runs of | Recorded seconds | Figure |
| --- | --- | --- | ---: |
| A | Module PR CI | 8 / 29 / 32 (minimum / median / maximum) | 29 |
| B | PR Review Bot | 9 / 22 / 25 (minimum / median / maximum) | 22 |
| C | CodeQL on a pull request | 10 / 14 / 51 (minimum / median / maximum) | 14 |
| D | CodeQL on a push | 50 | 50 |
| E | Main source branch | 7 | 7 |
| F | Auto Release PR | 9 | 9 |
| G | Cancel CI for closed PR | 20 | 20 |
| H | Ready is not a CI switch | no run in the history | unmeasured; the time limit of the job, 5 minutes, is the bound |

- No duration of a single job is recorded, so each job of a workflow stands at the duration of the whole run.
  Within one run no job takes longer than the run, so this counts a workflow with several jobs too high rather than too low.
- CodeQL analyzes on a push, on a pull request into `main` and with the label `ci:full`.
  These cases use the figure of the push, because the median of the pull request runs does not show whether a run analyzed.
- The runs of A to D ran before [pull request #15](https://github.com/DFXswiss/wdk-protocol-fiat-dfx/pull/15) brought the module.
  `package.json` was not in this repository then, so the jobs of Module PR CI and Review skipped the install and the npm checks.
  They now install and run them, so the figures of A and B are too low.
- For the same reason `Analyze (javascript-typescript)` of CodeQL found no JavaScript or TypeScript file and skipped its analysis.
  It now analyzes the module wherever the event asks for an analysis, so its 50 seconds and every sum that includes them are too low as well.

## What does not count

- A run a person starts by hand, and every retry.
- The time a job waits for a runner or for an approval.

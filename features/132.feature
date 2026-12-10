@issue-132
Feature: Scaffold smoke test survives a transient Go module fetch failure
  As an Apso CLI maintainer
  I want the go leg of the scaffold smoke test to retry go mod tidy and skip the setup-go cache that cannot work
  So that one dropped HTTP/2 stream from proxy.golang.org or sum.golang.org does not turn the weekly Go regression net red

  @e2e @smoke @positive
  Scenario: [132.1] go mod tidy succeeds on the first attempt
    Given the function "go_mod_tidy_with_retry" from "scripts/scaffold-smoke.sh" runs under "set -euo pipefail" with "go" and "sleep" stubbed
    And the stubbed "go mod tidy" exits 0 on every call
    When I run "go_mod_tidy_with_retry"
    Then the exit code is 0
    And "go mod tidy" was called 1 time
    And "sleep" was not called
    And stdout does not contain "retrying"

  @e2e @critical @edge-case
  Scenario: [132.2] go mod tidy fails once with a stream error and then succeeds
    Given the function "go_mod_tidy_with_retry" from "scripts/scaffold-smoke.sh" runs under "set -euo pipefail" with "go" and "sleep" stubbed
    And the stubbed "go mod tidy" exits 1 on call 1 and exits 0 on call 2
    When I run "go_mod_tidy_with_retry"
    Then the exit code is 0
    And "go mod tidy" was called 2 times
    And "sleep" was called once with "10"
    And stdout contains "go mod tidy failed (attempt 1/3), retrying in 10s"

  @e2e @critical @negative
  Scenario: [132.3] go mod tidy fails on all three attempts
    Given the function "go_mod_tidy_with_retry" from "scripts/scaffold-smoke.sh" runs under "set -euo pipefail" with "go" and "sleep" stubbed
    And the stubbed "go mod tidy" exits 1 on every call
    When I run "go_mod_tidy_with_retry"
    Then the exit code is 1
    And "go mod tidy" was called 3 times
    And "sleep" was called with "10" and then "20" and never a third time
    And stdout contains "go mod tidy failed (attempt 1/3), retrying in 10s"
    And stdout contains "go mod tidy failed (attempt 2/3), retrying in 20s"
    And stdout contains "FAIL: go mod tidy failed after 3 attempts"

  @e2e @regression @positive
  Scenario: [132.4] The smoke script parses and the go branch resolves dependencies only through the retry
    When I read "scripts/scaffold-smoke.sh"
    Then "bash -n scripts/scaffold-smoke.sh" exits 0
    And "go_mod_tidy_with_retry" is defined above the "case" statement
    And the "go)" branch calls "go_mod_tidy_with_retry" as a standalone command
    And the only non-comment line in the script that runs "go mod tidy" is inside "go_mod_tidy_with_retry"

  @e2e @regression @positive
  Scenario: [132.5] The Setup Go step turns off the setup-go cache
    When I read the "Setup Go" step of ".github/workflows/scaffold-smoke.yml"
    Then the step uses "actions/setup-go@v5"
    And its "with:" block contains "cache: false"
    And its "with:" block still contains go-version "stable"

  @e2e @critical @edge-case
  Scenario: [132.6] go mod tidy fails twice and succeeds on the third attempt
    Given the function "go_mod_tidy_with_retry" from "scripts/scaffold-smoke.sh" runs under "set -euo pipefail" with "go" and "sleep" stubbed
    And the stubbed "go mod tidy" exits 1 on calls 1 and 2 and exits 0 on call 3
    When I run "go_mod_tidy_with_retry"
    Then the exit code is 0
    And "go mod tidy" was called 3 times
    And "sleep" was called with "10" and then "20"
    And stdout contains "go mod tidy failed (attempt 2/3), retrying in 20s"
    And stdout does not contain "FAIL:"

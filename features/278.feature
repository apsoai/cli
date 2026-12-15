@issue-278
Feature: Crash handler tests run without a prior build
  As a CLI maintainer
  I want the crash handler tests to load the telemetry module from source
  So that npm test passes on a fresh checkout that has never run npm run build

  Background:
    Given a cli checkout with node_modules installed and no dist directory

  @api @smoke @positive
  Scenario: [278.1] uncaughtException test passes without dist
    When I run "npx jest test/lib/telemetry/crash-handler.test.ts"
    Then the test "[278.1] uncaughtException exits non-zero and prints to stderr" passes
    And no dist directory exists after the run

  @api @critical @positive
  Scenario: [278.2] unhandledRejection test passes without dist
    When I run "npx jest test/lib/telemetry/crash-handler.test.ts"
    Then the test "[278.2] unhandledRejection exits non-zero and prints to stderr" passes

  @api @critical @negative
  Scenario: [278.3] A child that cannot load the telemetry module is detected
    When the crash handler helper runs a child that requires a telemetry path that does not exist
    Then the child exits with a non-zero code
    And the child's stdout does not contain "__READY__"
    And the test "[278.3] a child that fails to load telemetry never prints the ready sentinel" passes

  @api @regression @edge-case
  Scenario: [278.4] Stalled flush still exits within the 2 s crash timeout after source loading
    When I run "npx jest test/lib/telemetry/crash-handler.test.ts"
    Then the test "[278.4] crash handler does not hang when flush stalls" passes
    And the child exits with a non-zero code and no signal
    And the time from the child's "__READY__" line to its exit is below 3500 ms

  @api @regression @positive
  Scenario: [278.5] Re-entry guard test passes without dist
    When I run "npx jest test/lib/telemetry/crash-handler.test.ts"
    Then the test "[278.5] re-entry guard prevents double handling" passes

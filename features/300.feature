@issue-300
Feature: Shared PostgREST read conformance
  As a developer of generated services
  I want one read case list for TypeScript, Python and Go
  So that CI detects read regressions

  @e2e @smoke @positive
  Scenario: [300.1] Run the shared case list for each generated language
    Given a service generated from the conformance fixture is running on Postgres
    When the conformance run is run against the generated service
    Then every shared case has one result
    And each passing case returns its exact expected rows or its expected 400
    And the report names the language and each case ID
    And the reported case count equals the registry size
    And the run exits 0 only when its failures match the recorded gaps

  @api @critical @positive
  Scenario: [300.2] Accept only recorded language gaps
    Given the Python known-gap list names case "select-columns"
    And case "select-columns" fails its expected answer
    And every other case passes
    When the conformance results are checked
    Then the run exits 0
    And the report names "select-columns" as a known gap

  @api @critical @negative
  Scenario: [300.3] Fail an unlisted wrong answer
    Given the Go known-gap list is empty
    And case "filter-eq" returns a row outside its expected rows
    When the conformance results are checked
    Then the run exits with code 1
    And the report names "filter-eq" as an unexpected failure

  @api @critical @negative
  Scenario: [300.4] Fail an unlisted server error
    Given the TypeScript known-gap list is empty
    And case "filter-eq" returns status 500
    When the conformance results are checked
    Then the run exits with code 1
    And the report names "filter-eq" as an unexpected failure

  @api @regression @negative
  Scenario: [300.5] Fail when a recorded gap passes
    Given the Go known-gap list names case "select-columns"
    And case "select-columns" returns its exact expected answer
    When the conformance results are checked
    Then the run exits with code 1
    And the report names "select-columns" as an unexpected pass

  @e2e @regression @edge-case
  Scenario: [300.6] Embed a ManyToMany relationship
    Given a service generated from the conformance fixture is running on Postgres
    And the fixture has a ManyToMany relationship with two related rows
    When I GET the case that selects the ManyToMany relationship
    Then the expected answer contains exactly the two related rows
    And the case passes or appears in the language gap list with a measured reason

  @e2e @regression @positive
  Scenario: [300.7] Check count headers with and without an exact count request
    Given a service generated from the conformance fixture is running on Postgres
    And the fixture has 7 root rows
    When I GET the case for offset 2 and limit 2 without an exact count
    Then the expected response header "Content-Range" is "2-3/*"
    When I GET the same case with the header "Prefer: count=exact"
    Then the expected response header "Content-Range" is "2-3/7"
    And each missing or different header fails its case

  @e2e @regression @negative
  Scenario: [300.8] Require a 400 for unsupported read syntax
    Given a service generated from the conformance fixture is running on Postgres
    When I GET the case for "name=match.^[AB]"
    Then the expected response status is 400
    And a 200 response fails the case
    And a 500 response fails the case


  @api @regression @negative
  Scenario: [300.9] Refuse an unknown gap ID
    Given the Python known-gap list names case "missing-case"
    And the registry has no case named "missing-case"
    When the conformance results are checked
    Then the run exits with code 1
    And the report names "missing-case"

  @api @regression @negative
  Scenario: [300.10] Refuse duplicate case IDs
    Given the registry has two cases named "filter-eq"
    When the conformance results are checked
    Then the run exits with code 1
    And the report names "filter-eq"

  @api @regression @edge-case
  Scenario: [300.11] Execute later cases after a failed request
    Given the request for case "filter-eq" throws a network error
    And case "select-columns" follows "filter-eq"
    When the conformance runner executes the cases
    Then case "select-columns" has one result
    And case "filter-eq" records the network error

  @api @critical @negative
  Scenario: [300.12] Fail startup independently of known gaps
    Given every case ID is on the Go known-gap list
    And generated service startup fails
    When the conformance runner starts
    Then the run exits with code 1
    And the report names the startup failure

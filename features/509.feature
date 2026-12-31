@issue-509
Feature: Storage policies in .apsorc
  As a project author
  I want to declare who can use the files of each storage bucket
  So that the generated service can enforce my access rules

  Background:
    Given .apsorc declares bucket "invoices" with public false and versioning true

  @api @smoke @positive
  Scenario: [509.1] Accept a bucket with a policy for any signed-in user
    Given bucket "invoices" has one policy with operations "upload", "list", "download" and "remove"
    And the condition of that policy has type "signed-in"
    When I run "apso schema validate --local"
    Then the command reports "Validation passed."
    And parseApsorc returns the initial storage declaration
    And apsorc.schema.json accepts the storage declaration

  @api @critical @positive
  Scenario: [509.2] Accept a bucket with a folder policy on the claim "sub"
    Given bucket "invoices" has one policy with operations "upload" and "list"
    And the condition of that policy has type "folder" and claim "sub"
    When I run "apso schema validate --local"
    Then the command reports "Validation passed."
    And parseApsorc returns the initial storage declaration
    And apsorc.schema.json accepts the storage declaration

  @api @critical @positive
  Scenario: [509.3] Accept a bucket with a folder policy on a named claim
    Given bucket "invoices" has one policy with operation "download"
    And the condition of that policy has type "folder" and claim "org_id"
    When I run "apso schema validate --local"
    Then the command reports "Validation passed."
    And parseApsorc returns the initial storage declaration
    And apsorc.schema.json accepts the storage declaration

  @api @critical @positive @edge-case
  Scenario: [509.4] Accept a bucket with no policies
    Given one fixture has bucket "invoices" with no policies property
    And one fixture has bucket "invoices" with an empty policies list
    When I run "apso schema validate --local" on each fixture
    Then the command reports "Validation passed." for each fixture
    And parseApsorc returns the initial storage declaration of each fixture
    And apsorc.schema.json accepts each storage declaration

  @api @critical @negative
  Scenario: [509.5] Refuse a policy with an unknown operation
    Given bucket "invoices" has one policy with operation "delete"
    When I run "apso schema validate --local"
    Then the command fails
    And the error names the field "storage.buckets[0].policies[0].operations[0]"
    And the error lists "upload", "list", "download" and "remove"
    And apsorc.schema.json refuses the storage declaration

  @api @critical @negative
  Scenario: [509.6] Refuse a policy with an unknown condition
    Given one fixture has a policy condition with type "owner"
    And one fixture has a policy condition with no type
    And one fixture has a policy with no condition
    When I run "apso schema validate --local" on each fixture
    Then the command fails for each fixture
    And the first and second errors name the field "storage.buckets[0].policies[0].condition.type"
    And the third error names the field "storage.buckets[0].policies[0].condition"
    And apsorc.schema.json refuses each storage declaration

  @api @regression @negative
  Scenario: [509.7] Refuse a folder policy with no claim name
    Given one fixture has a "folder" condition with no claim property
    And one fixture has a "folder" condition with claim ""
    And one fixture has a "folder" condition with claim "   "
    And one fixture has a "folder" condition with the number 1 as its claim
    When I run "apso schema validate --local" on each fixture
    Then the command fails for each fixture
    And each error names the field "storage.buckets[0].policies[0].condition.claim"
    And apsorc.schema.json refuses each storage declaration

  @api @regression @negative @edge-case
  Scenario: [509.8] Refuse a policy with an empty operations list
    Given bucket "invoices" has one policy with an empty operations list
    When I run "apso schema validate --local"
    Then the command fails
    And the error names the field "storage.buckets[0].policies[0].operations"
    And apsorc.schema.json refuses the storage declaration

  @api @critical @negative @security
  Scenario: [509.9] Refuse a policy with an unknown field and keep the supplied values secret
    Given one fixture has "provider-secret-fixture" as an unknown policy property name and value
    And one fixture has "provider-secret-fixture" as an unknown condition property name and value
    And one fixture has a "signed-in" condition with claim "provider-secret-fixture"
    And one fixture has "provider-secret-fixture" as an operation
    And one fixture has "provider-secret-fixture" as a condition type
    When each schema validation path reads each fixture
    Then each path rejects each fixture
    And no error contains "provider-secret-fixture"
    And no telemetry error contains "provider-secret-fixture"
    And apsorc.schema.json refuses each storage declaration

  @api @regression @negative @security
  Scenario: [509.10] Report a policy error in "apso schema lint" without the supplied values
    Given bucket "invoices" has one policy with operation "provider-secret-fixture"
    When I run "apso schema lint"
    Then the command fails
    And the error names the field "storage.buckets[0].policies[0].operations[0]"
    And no error contains "provider-secret-fixture"
    When I run "apso schema lint --fix"
    Then the command fails
    And the target file does not change

  @api @regression @positive
  Scenario: [509.11] List the storage policy rules with their status for each language
    When the access suite reads src/lib/access/rules.json
    Then rules "R36", "R37" and "R38" have the group "Storage"
    And each of these rules has status "pending" for "typescript" and "python"
    And each of these rules has status "enforced" for "go"
    And each of these rules has the issue "apsoai/cli#508"

  @api @regression @negative
  Scenario: [509.12] Refuse a policies value with an incorrect container shape
    Given one fixture has null as its policies value
    And one fixture has an object as its policies value
    And one fixture has null as a policy
    And one fixture has an array as a policy
    And one fixture has a policy with no operations property
    And one fixture has the text "upload" as its operations value
    And one fixture has the number 1 in its operations list
    And one fixture has the text "signed-in" as its condition value
    And one fixture has an array as its condition value
    When I run "apso schema validate --local" on each fixture
    Then the command fails for each fixture
    And each error identifies the invalid storage field
    And apsorc.schema.json refuses each storage declaration

  @api @regression @positive @edge-case
  Scenario: [509.13] Accept more than one policy and a repeated operation
    Given bucket "invoices" has a "signed-in" policy with operations "download" and "download"
    And bucket "invoices" has a "folder" policy on claim "sub" with operations "upload" and "download"
    When I run "apso schema validate --local"
    Then the command reports "Validation passed."
    And parseApsorc returns the initial storage declaration
    And apsorc.schema.json accepts the storage declaration

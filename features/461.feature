@issue-461
Feature: Storage declarations in .apsorc
  As a project author
  I want the CLI to validate and preserve storage declarations
  So that schema operations retain my bucket configuration

  @e2e @smoke @positive
  Scenario: [461.1] Preserve a valid storage declaration during generation
    Given .apsorc declares bucket "invoices" with public false and versioning true
    When I run "apso schema validate --local"
    Then the command reports "Validation passed."
    When I run "apso generate --language typescript --skip-format"
    Then the command succeeds
    And .apsorc retains the original storage declaration
    And version-1 parsing also retains the original storage declaration
    And parseApsorc returns the original storage declaration

  @api @regression @edge-case
  Scenario: [461.2] Accept projects without storage
    Given an existing .apsorc has no storage property
    When the CLI parses and converts the schema
    Then the entity and relationship results equal the existing results
    And the converted schema has no storage property
    And home, environment, and argv storage do not enter the project declaration

  @api @critical @negative
  Scenario: [461.3] Reject invalid storage input at each validation entry point
    Given storage fixtures contain invalid names, duplicate names, invalid flags, and invalid container shapes
    When each fixture reaches parseApsorc, local schema validation, schema lint, and both MCP validation paths
    Then each entry point rejects each fixture
    And CLI generation and MCP scaffold_api reject each fixture before any generated file write
    And MCP lint_schema rejects each fixture
    And each error identifies the invalid storage field

  @api @critical @negative @security
  Scenario: [461.4] Refuse embedded provider credentials
    Given credential fixtures put "provider-secret-fixture" in unknown properties, unknown property names, and wrong-typed flags
    When the author submits the declaration through each schema validation path
    Then each path rejects the declaration
    And no error contains "provider-secret-fixture"
    And no telemetry error contains "provider-secret-fixture"
    And malformed JSON errors omit "provider-secret-fixture"
    And the MCP current-schema resource refuses the invalid declaration
    And no provider request occurs

  @api @regression @positive
  Scenario: [461.5] Preserve storage through shared schema tools
    Given .apsorc declares bucket "invoices" with public false and versioning true
    When shared schema conversion and the service adapter process the declaration
    Then both results retain the original storage declaration
    And schemaApi.update includes the declaration in its existing apsorc payload
    And schema push publishes a change to storage alone
    And schema diff reports "relationships and settings"
    And bucket order and omitted flags remain distinct in diff and hashes

  @e2e @regression @positive
  Scenario: [461.6] Preserve storage during file rewrites
    Given an existing .apsorc declares bucket "invoices" with public false and versioning true
    When schema lint fixes a field name
    Then the written .apsorc retains the original storage declaration
    When an MCP schema tool changes an entity
    Then the written .apsorc retains the original storage declaration
    When schema pull receives a schema without storage
    Then the written .apsorc retains the original storage declaration
    And the backup retains the original file
    And pull reports retained local storage
    And schema diff still reports the local storage difference
    When database import replaces the entities in that file
    Then the written .apsorc retains the original storage declaration
    When schema pull receives bucket "assets" with public true
    Then the written .apsorc declares bucket "assets" with public true

  @api @critical @edge-case
  Scenario: [461.7] Keep private defaults and declaration removal safe
    Given .apsorc declares bucket "invoices" without optional flags
    When the CLI validates and converts the declaration
    Then the declaration remains valid without public true
    And the documentation states that public defaults to false
    When the author removes "invoices" from the declaration
    Then schema operations send no bucket or object deletion request
    And the documentation states that declaration removal never requests data deletion

  @api @regression @edge-case
  Scenario: [461.8] Enforce documented name boundaries
    Given bucket names have lengths 1, 80, and 81
    When the CLI validates each declaration
    Then lengths 1 and 80 are accepted
    And length 81 is rejected
    And empty names and whitespace-only names are rejected
    And an empty buckets array is accepted
    And an 80-code-point name with emoji is accepted

  @e2e @critical @negative
  Scenario: [461.9] Stop invalid storage before file replacement
    Given the target .apsorc contains invalid storage
    When schema pull, schema lint, an MCP tool, or database import would retain that storage
    Then the command fails before confirmation, backup, or write
    And the target file remains unchanged
    Given remote fixtures contain invalid storage or malformed JSON
    When schema pull receives each fixture
    Then the command fails before confirmation, backup, or write

  @e2e @regression @edge-case
  Scenario: [461.10] Retain storage from the exact file target
    Given import --out targets a JSON object with an internal comment and bucket "invoices"
    And the home configuration declares bucket "unrelated"
    When database import writes the target file
    Then the target file retains bucket "invoices"
    And the target file has no bucket "unrelated"
    When schema pull receives an explicit empty buckets array
    Then the target file has an empty buckets array

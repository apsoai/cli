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
    And the parser works with production dependencies only

  @api @critical @negative
  Scenario: [461.3] Reject invalid storage input at each validation entry point
    Given storage fixtures contain invalid names, duplicate names, invalid flags, and invalid container shapes
    When each fixture reaches parseApsorc, local schema validation, and both MCP validation paths
    Then each entry point rejects each fixture
    And generation rejects each fixture before any generated file write
    And each error identifies the invalid storage field

  @api @critical @negative @security
  Scenario: [461.4] Refuse embedded provider credentials
    Given a project author puts credential value "provider-secret-fixture" inside a storage declaration
    When the author submits the declaration through each schema validation path
    Then each path rejects the declaration
    And no error contains "provider-secret-fixture"
    And no telemetry error contains "provider-secret-fixture"
    And malformed JSON errors omit "provider-secret-fixture"
    And no provider request occurs
    And get_schema, lint_schema, and add_entity reject the unsafe file before a read or write

  @api @regression @positive
  Scenario: [461.5] Preserve storage through shared schema tools
    Given .apsorc declares bucket "invoices" with public false and versioning true
    When the schema converts to ServiceSchema and returns through the service adapter
    Then conversion to .apsorc retains the original storage declaration
    And schema validate sends the declaration to schemaApi.validate
    And schemaApi.update includes the declaration in its existing payload
    And schemaApi.diff retains its existing no-change result
    And granular MCP edits retain valid storage
    And empty remote schema strings permit the first schema push

  @e2e @regression @positive
  Scenario: [461.6] Preserve storage during file rewrites
    Given an existing .apsorc declares bucket "invoices" with public false and versioning true
    When schema pull receives a schema without storage
    Then the written .apsorc retains the original storage declaration
    And the backup retains the original file
    When a granular MCP tool edits a file that has comments
    Then the tool returns a backup path for the original file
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
    When schema pull or database import would retain that storage
    Then the command fails before confirmation, backup, or write
    And the target file remains unchanged
    And JSON arrays and stray characters before JSON cannot bypass the check
    Given a remote schema contains invalid storage
    When schema pull receives that schema
    Then the command fails before confirmation, backup, or write

  @e2e @regression @edge-case
  Scenario: [461.10] Retain storage from the exact file target
    Given import --out targets a commented .apsorc with bucket "invoices"
    And the home configuration declares bucket "unrelated"
    When database import writes the target file
    Then the target file retains bucket "invoices"
    And the target file has no bucket "unrelated"
    When schema pull receives an explicit empty buckets array
    Then the target file has an empty buckets array

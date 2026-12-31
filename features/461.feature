@issue-461
Feature: Storage declarations in .apsorc
  As a project author
  I want the CLI to validate and keep storage declarations
  So that schema operations keep my bucket configuration

  @e2e @smoke @positive
  Scenario: [461.1] Keep a valid storage declaration when the CLI generates code
    Given .apsorc declares bucket "invoices" with public false and versioning true
    When I run "apso schema validate --local"
    Then the command reports "Validation passed."
    When I run "apso generate --language typescript --skip-format"
    Then the command succeeds
    And .apsorc keeps the initial storage declaration
    And the version 1 parser keeps the initial storage declaration
    And parseApsorc returns the initial storage declaration

  @api @regression @edge-case
  Scenario: [461.2] Accept projects without storage
    Given a project .apsorc has no storage property
    When the CLI parses and converts the schema
    Then the entity and relationship results do not change
    And the converted schema has no storage property
    And the CLI ignores storage from home, environment, and argv configuration

  @api @critical @negative
  Scenario: [461.3] Reject invalid storage at each validation entry point
    Given one fixture has an invalid bucket name
    And one fixture has a duplicate bucket name
    And one fixture has an invalid flag
    And one fixture has an invalid container shape
    When parseApsorc reads each fixture
    Then parseApsorc rejects each fixture
    When local schema validation and schema lint read each fixture
    Then each command rejects each fixture
    When the two MCP validation paths read each fixture
    Then each path rejects each fixture
    And MCP lint_schema rejects each fixture
    And CLI generation rejects each fixture before it writes a file
    And MCP scaffold_api rejects each fixture before it writes a file
    And each error identifies the invalid storage field

  @api @critical @negative @security
  Scenario: [461.4] Refuse provider credentials in storage
    Given one fixture has "provider-secret-fixture" as an unknown property value
    And one fixture has "provider-secret-fixture" as an unknown property name
    And one fixture has "provider-secret-fixture" as a flag value
    When each schema validation path reads each fixture
    Then each path rejects each fixture
    And no error contains "provider-secret-fixture"
    And no telemetry error contains "provider-secret-fixture"
    And no malformed JSON error contains "provider-secret-fixture"
    And the MCP current-schema resource refuses the invalid declaration
    And the CLI sends no provider request

  @api @regression @positive
  Scenario: [461.5] Keep storage through the shared schema tools
    Given .apsorc declares bucket "invoices" with public false and versioning true
    When the schema converter and the service adapter read the declaration
    Then the two results keep the initial storage declaration
    And schemaApi.update sends the declaration in its apsorc payload
    And schema push publishes a change to storage alone
    And schema diff reports "relationships and settings"
    And a different bucket sequence changes the diff and the hash
    And an absent flag and a false flag give different diffs and hashes

  @e2e @regression @positive
  Scenario: [461.6] Keep storage when a command writes the file
    Given .apsorc declares bucket "invoices" with public false and versioning true
    When schema lint corrects a field name
    Then the new .apsorc keeps the initial storage declaration
    When an MCP schema tool changes an entity
    Then the new .apsorc keeps the initial storage declaration
    When schema pull receives a schema without storage
    Then the new .apsorc keeps the initial storage declaration
    And the backup contains the initial file
    And schema pull reports that it kept the local storage
    And schema diff reports the local storage difference
    When database import replaces the entities in that file
    Then the new .apsorc keeps the initial storage declaration
    When schema pull receives bucket "assets" with public true
    Then the new .apsorc declares bucket "assets" with public true

  @api @critical @edge-case
  Scenario: [461.7] Keep buckets private and declaration removal safe
    Given .apsorc declares bucket "invoices" without optional flags
    When the CLI validates and converts the declaration
    Then the CLI accepts the declaration
    And the result does not contain public true
    And the documentation states that the default value of public is false
    When the author removes "invoices" from the declaration
    Then schema operations send no bucket or object deletion request
    And the documentation states that declaration removal does not request data deletion

  @api @regression @edge-case
  Scenario: [461.8] Apply the limits for bucket names
    Given three bucket names have lengths 1, 80, and 81
    When the CLI validates each declaration
    Then the CLI accepts lengths 1 and 80
    And the CLI rejects length 81
    And the CLI rejects an empty name
    And the CLI rejects a name that has only whitespace
    And the CLI accepts an empty buckets array
    And the CLI accepts a name of 80 code points that contains emoji

  @e2e @critical @negative
  Scenario: [461.9] Stop invalid storage before a command replaces the file
    Given the target .apsorc contains invalid storage
    When schema pull, schema lint, an MCP tool, or database import must keep that storage
    Then the command fails before confirmation, backup, or write
    And the target file does not change
    Given one remote fixture contains invalid storage
    And one remote fixture contains malformed JSON
    When schema pull receives each remote fixture
    Then the command fails before confirmation, backup, or write

  @e2e @regression @edge-case
  Scenario: [461.10] Keep storage from the exact target file
    Given the file for import --out declares bucket "invoices"
    And that file has a comment in its JSON object
    And the home configuration declares bucket "unrelated"
    When database import writes the target file
    Then the target file declares bucket "invoices"
    And the target file does not declare bucket "unrelated"
    When schema pull receives an empty buckets array
    Then the target file has an empty buckets array

  @api @critical @positive @security
  Scenario: [461.11] Read a baseline with comments through buildBaseline
    Given an .apsorc with comments declares bucket "invoices" with public false and versioning true
    When buildBaseline reads the file with no entities
    Then the baseline step succeeds and generates no code
    When buildBaseline reads the file with entity "Invoice"
    Then the generated project receives the initial storage declaration
    And buildBaseline ignores home and environment configuration
    When buildBaseline reads malformed JSON that contains "provider-secret-fixture"
    Then the baseline step fails
    And no error contains "provider-secret-fixture"
    When buildBaseline reads invalid storage
    Then the baseline step fails before it writes a generated file
    When buildBaseline reads invalid storage with no entities
    Then the baseline step fails
    When the baseline file is absent
    Then the baseline step fails

  @api @critical @positive @security
  Scenario: [461.12] Read an explicit baseline through resolveBaseline
    Given a deployed.apsorc with comments declares bucket "invoices" with public false and versioning true
    When resolveBaseline receives deployed.apsorc as its explicit path
    Then the schema keeps the initial storage declaration
    And the source identifies deployed.apsorc
    And resolveBaseline ignores home and environment configuration
    When the explicit file has malformed JSON that contains "provider-secret-fixture"
    Then the command fails
    And no error contains "provider-secret-fixture"
    When the explicit file has invalid storage
    Then the command fails
    When the explicit file is absent
    Then the command fails and does not use a different baseline
    When the explicit file is valid and the committed schema is corrupt
    Then the command uses the explicit file

  @api @critical @positive @security
  Scenario: [461.13] Read a committed baseline through resolveBaseline
    Given a Git commit contains a migration and an .apsorc with comments
    And that .apsorc declares bucket "invoices" with public false and versioning true
    When resolveBaseline reads the schema from the last migration commit
    Then the schema keeps the initial storage declaration
    And the source identifies that commit
    And resolveBaseline ignores home and environment configuration
    When the committed .apsorc has invalid storage
    Then the command fails and does not use a different baseline
    When the committed .apsorc has malformed JSON that contains "provider-secret-fixture"
    Then the command fails and does not use a different baseline
    And no error contains "provider-secret-fixture"
    When the committed .apsorc is empty
    Then the command fails and does not use a different baseline

  @e2e @critical @positive @security
  Scenario: [461.14] Read a schema file through parseSchemaFile
    Given an access.apsorc with comments declares bucket "invoices" with public false and versioning true
    When I run "apso test access --schema access.apsorc --url https://service.example"
    Then accessTest receives the initial storage declaration
    And the entity and relationship results do not change
    And the version 1 parser keeps the initial storage declaration
    And parseSchemaFile ignores home and environment configuration
    When access.apsorc has invalid storage
    Then the command fails before accessTest starts
    When access.apsorc has malformed JSON that contains "provider-secret-fixture"
    Then the command fails before accessTest starts
    And no error contains "provider-secret-fixture"

  @api @critical @edge-case
  Scenario: [461.15] Keep comments and the initial file when a nullable answer changes the schema
    Given an .apsorc with comments declares bucket "invoices" with public false and versioning true
    And the migration plan answers a required field or relationship with "nullable"
    When writePlannedMigration applies that answer
    Then the target field or relationship has nullable true
    And the new .apsorc keeps each initial comment
    And the new .apsorc keeps the initial storage declaration
    And a backup contains the exact initial file bytes
    When one plan has two nullable answers
    Then writePlannedMigration makes one backup
    When the target has nullable false
    Then the target has one nullable property with the value true
    When a different entity has the same field name
    Then that entity does not change
    When a comment or a string contains text that looks like the target
    Then that comment or string does not change
    When the file has CRLF line ends
    Then the CRLF bytes outside the edit do not change
    When .apsorc has invalid storage
    Then the command writes no migration, backup, or schema
    When the backup write fails
    Then the target file does not change
    When the schema replacement fails
    Then the backup or the target file contains the exact initial bytes
    When a subsequent migration write fails
    Then the backup contains the exact initial bytes

  @api @critical @negative @security
  Scenario: [461.16] Refuse a malformed saved plan without source text
    Given a saved plan has malformed JSON that contains "provider-secret-fixture"
    When resolveBaseline reads the plan beside the last migration
    Then the command fails and does not use a different baseline
    And no error contains "provider-secret-fixture"
    When resolveBaseline reads the plan in .apso/migration-plan.json
    Then the command fails and does not use a different baseline
    And no error contains "provider-secret-fixture"
    When I run "apso migrate plan --baseline deployed.apsorc" with that plan
    Then the command fails
    And no error contains "provider-secret-fixture"
    When I run "apso migrate --baseline deployed.apsorc" with that plan
    Then the command fails
    And no error contains "provider-secret-fixture"
    When writePlannedMigration reads that plan
    Then the command writes no migration, backup, or schema
    And no error contains "provider-secret-fixture"

  @api @critical @edge-case
  Scenario: [461.17] Keep each initial file and the target file properties
    Given the clock has one fixed time
    When createBackup saves two different .apsorc files with the same name
    Then the two backups contain the exact bytes of their initial files
    Given .apsorc is a symlink to a schema file with mode 600
    When writePlannedMigration applies a "nullable" answer
    Then .apsorc is a symlink to the same schema file
    And the schema file has nullable true for the target
    And the schema file has mode 600
    When a subsequent migration write fails
    Then the error contains the backup path and the recovery step

  @api @critical @edge-case
  Scenario: [461.18] Delete the plan file when a nullable answer needs no SQL
    Given the deployed schema has nullable field "title" on entity "Invoice"
    And .apsorc makes that field required
    And the migration plan answers that field with "nullable"
    When writePlannedMigration applies that answer
    Then the result has needed false and schemaUpdated true
    And the target field or relationship has nullable true
    And a backup contains the exact initial file bytes
    And the command writes no migration
    And the file .apso/migration-plan.json does not exist
    When the author makes the field required again and runs writePlannedMigration
    Then the result contains an open question for that field
    And the target file does not change
    Given the plan file has the "nullable" answer and .apsorc makes the field required
    When the backup write fails
    Then the target file does not change
    And the plan file keeps the "nullable" answer
    When the schema replacement fails
    Then the plan file keeps the "nullable" answer
    When the plan file deletion fails
    Then the error contains the plan path, the backup path and the recovery step

  @api @critical @security
  Scenario: [461.19] Return validated content from the MCP current-schema resource
    Given .apsorc declares bucket "invoices" with public false and versioning true
    When an MCP client reads "apso://current-schema"
    Then the resource returns JSON that equals the validated schema
    And the resource has the type "application/json"
    And the resource keeps the entities and relationships
    Given .apsorc has a first storage property that contains "provider-secret-fixture"
    And a second storage property in the same object declares bucket "invoices"
    When an MCP client reads "apso://current-schema"
    Then the resource returns the storage declaration with bucket "invoices"
    And the resource text does not contain "provider-secret-fixture"
    Given .apsorc has a comment that contains "provider-secret-fixture"
    When an MCP client reads "apso://current-schema"
    Then the resource text does not contain "provider-secret-fixture"
    And the target file does not change

  @e2e @critical @negative @security
  Scenario: [461.20] Refuse a schema file for init that is not plain JSON
    Given commented.apsorc has a comment and declares bucket "invoices"
    When I run "apso init --name my-api --language python --schema commented.apsorc"
    Then the command fails
    And the error says "--schema commented.apsorc is not a readable .apsorc file."
    And the command creates no service and no project folder
    And commented.apsorc does not change
    When the --schema file uses INI syntax
    Then the command fails
    And the command creates no service and no project folder
    When the --schema file has malformed JSON that contains "provider-secret-fixture"
    Then the command fails
    And no error contains "provider-secret-fixture"
    When the --schema file is plain JSON with an invalid bucket name
    Then the command fails
    And the error identifies the invalid storage field
    And the command creates no service and no project folder
    When the root of the --schema file is a JSON array
    Then the command fails
    When the --schema file is plain JSON and declares bucket "invoices"
    Then the command succeeds
    And the project .apsorc keeps the initial storage declaration
    And the project .apsorc has the identity of the new service

  @e2e @critical @positive
  Scenario: [461.21] Report the schema change from migrate generate
    Given the deployed schema has nullable field "title" on entity "Invoice"
    And .apsorc makes that field required
    And the migration plan answers that field with "nullable"
    When I run "apso migrate generate --baseline deployed.apsorc"
    Then the command succeeds
    And the output says that the command updated .apsorc
    And the output contains the backup path
    And the output tells the user to run "apso generate"
    And the output says that no migration is necessary
    And the output does not contain "The database already matches; no migration needed."
    When I run "apso migrate generate --baseline deployed.apsorc --json" with the same initial files
    Then the output is one JSON object with needed false, schemaUpdated true and the backup path
    When a different change in the same plan needs SQL
    Then the output contains the migration path
    And the output says that the command updated .apsorc
    And the output contains the backup path
    And the output tells the user to run "apso generate"
    When the schema has no change and no nullable answer
    Then the output contains "The database already matches; no migration needed."

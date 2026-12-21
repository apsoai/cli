@issue-350
Feature: Load uuid-ossp in PGlite during Python and Go migration verification
  As a developer who runs apso migrate on a Python or Go service
  I want the local PGlite verification database to load the uuid-ossp extension
  So that migrations for entities with a default uuid primary key pass verification

  @e2e @smoke @positive
  Scenario: [350.1] Verify a Python migration that adds a uuid-keyed entity
    Given a project directory with a version 2 .apsorc with language "python"
    And a baseline .apsorc with entity "Workspace" that has a serial id
    And the project .apsorc adds entity "Project" with "primaryKeyType": "uuid" and a ManyToOne to "Workspace"
    When I run "apso migrate --baseline baseline.apsorc --json"
    Then the command exits 0
    And the JSON output has "status": "written" and "verified": true
    And the JSON output "file" matches "alembic/versions/*_schema_update.py"

  @e2e @smoke @positive
  Scenario: [350.2] Verify a Go migration that adds a uuid-keyed entity
    Given a project directory with a version 2 .apsorc with language "go"
    And a baseline .apsorc with entity "Workspace" that has a serial id
    And the project .apsorc adds entity "Project" with "primaryKeyType": "uuid" and a ManyToOne to "Workspace"
    When I run "apso migrate --baseline baseline.apsorc --json"
    Then the command exits 0
    And the JSON output has "status": "written" and "verified": true
    And the JSON output "file" matches "migrations/*_schema_update.sql"

  @api @critical @positive
  Scenario: [350.3] Pass verifyMigration for Python and Go with a uuid-keyed entity
    Given a Python or Go project directory where writePlannedMigration adds entity "Project" with "primaryKeyType": "uuid" and default primaryKeyDefault
    And the baseline .apsorc has entity "Workspace" with a serial id
    And "Project" has a ManyToOne relationship to "Workspace"
    When verifyMigration runs on the written migration file
    Then the result has ok true
    And the result steps "baseline", "migrate", "drift", "down" and "down drift" all have ok true

  @api @critical @negative
  Scenario: [350.4] Reject a Python or Go uuid migration that causes schema drift
    Given a Python or Go project directory where writePlannedMigration adds entity "Project" with "primaryKeyType": "uuid" and a "name" text field
    And the baseline .apsorc has entity "Workspace" with a serial id
    And the migration up SQL omits the "name" column from CREATE TABLE "project"
    When verifyMigration runs on the written migration file
    Then the result has ok false
    And the result step "migrate" has ok true
    And the last result step is "drift" with ok false

  @api @regression @edge-case
  Scenario: [350.5] Verify a Python or Go migration when the baseline has a uuid-keyed entity
    Given a Python or Go project directory with a baseline .apsorc that has entity "Workspace" with "primaryKeyType": "uuid"
    And the project .apsorc adds a nullable "slug" text field to "Workspace"
    And writePlannedMigration writes the migration from that baseline
    When verifyMigration runs on the written migration file
    Then the result has ok true
    And the result steps "baseline", "migrate", "drift", "down" and "down drift" all have ok true

  @api @regression @edge-case
  Scenario: [350.6] Run seed and check scripts on a uuid-keyed baseline in Python and Go
    Given a Python or Go project directory with a baseline .apsorc that has entity "Workspace" with "primaryKeyType": "uuid" and a "name" text field
    And the project .apsorc adds a nullable "slug" text field to "Workspace"
    And seed.sql inserts a "Workspace" row with only "name" so Postgres calls uuid_generate_v4()
    And checks.sql selects "bool_and(\"id\" IS NOT NULL) AS ok" from "workspace" and "uuid_generate_v4() IS NOT NULL AS ok"
    When verifyMigration runs on the written migration file with seed.sql and checks.sql
    Then the result has ok true
    And the result steps "baseline", "seed", "migrate", "count", "data", "check", "drift", "down" and "down drift" all have ok true

  @api @regression @positive
  Scenario: [350.7] Pass TypeScript verifyMigration seed, count and check steps with a uuid default
    Given a TypeScript project directory with node_modules linked to the repo PGlite and a baseline .apsorc that has entity "Workspace" with "primaryKeyType": "uuid" and a "name" text field
    And seed.sql inserts a "Workspace" row with only "name" so Postgres calls uuid_generate_v4()
    And checks.sql selects "bool_and(\"id\" IS NOT NULL) AS ok" from "workspace" and "uuid_generate_v4() IS NOT NULL AS ok"
    When verifyMigration runs on a compiled TypeScript migration with seed.sql and checks.sql
    Then the result has ok true
    And the result steps "seed", "count" and "check" all have ok true

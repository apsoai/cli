@issue-377
Feature: Write a reversible down() for a migration that adds enum values
  As a developer who adds values to an enum field with apso migrate
  I want the written down() to restore the old enum type
  So that I can roll back a deploy that only adds enum values

  Background:
    Given a version 2 .apsorc with entity "Member" and the enum field "role" with values "owner" and "admin"
    And the new .apsorc adds the values "manager" and "viewer" to "Member.role"

  @api @smoke @positive
  Scenario: [377.1] Write a reversible down for a migration that adds enum values
    When downDdl runs on the answered plan
    Then the result has "down" and no "irreversible"
    And the TypeORM, Alembic and goose files that writePlannedMigration writes do not contain "This migration can't be reversed automatically"

  @api @critical @positive
  Scenario: [377.2] Restore the initial enum labels after up then down
    Given a PGlite database built from the old .apsorc
    And a "member" row with role "admin"
    When the up SQL runs and then the down SQL runs
    Then enum_range of "member_role_enum" is "owner" and "admin" in that order
    And catalogDiff between the database and a fresh build of the old .apsorc is empty
    And the "member" row has role "admin"

  @api @critical @negative
  Scenario: [377.3] Fail the down while a row holds an added enum value
    Given a PGlite database built from the old .apsorc
    And the up SQL has run
    And a "member" row has role "viewer" and another "member" row has role "owner"
    When the down SQL runs
    Then it fails with an error that contains "viewer", "member" and "role"
    And the "member" rows have the roles "viewer" and "owner"
    And enum_range of "member_role_enum" still contains "manager" and "viewer"

  @api @regression @edge-case
  Scenario: [377.4] Add values to two enum types in one migration and reverse the two types
    Given the new .apsorc also adds the value "paused" to the enum field "Project.status" with values "active" and "archived"
    When the up SQL runs and then the down SQL runs on a PGlite database built from the old .apsorc
    Then enum_range of "member_role_enum" is "owner" and "admin"
    And enum_range of "project_status_enum" is "active" and "archived"
    And catalogDiff between the database and a fresh build of the old .apsorc is empty

  @api @regression @positive
  Scenario: [377.5] Pass the down steps of verifyMigration for Python
    Given a Python project directory where writePlannedMigration adds the values "manager" and "viewer" to "Member.role"
    When verifyMigration runs on the written migration file
    Then the result has ok true
    And the result steps "baseline", "migrate", "drift", "down" and "down drift" all have ok true
    And no step output contains "down refuses to run (irreversible)"

  @api @regression @positive
  Scenario: [377.6] Keep the reverse mapping for a replaced enum value
    Given the new .apsorc removes the value "admin" and adds the values "manager" and "viewer" to "Member.role"
    And the plan answers "enum:Member.role:admin" with "manager"
    When the up SQL runs and then the down SQL runs on a PGlite database with a "member" row with role "admin"
    Then the "member" row has role "admin"
    And the down guard names "viewer" and does not name "manager"

  @api @regression @negative
  Scenario: [377.7] Keep the migration irreversible when another reverse question has no answer
    Given the new .apsorc also changes the field "Member.tags" from "text" to "array"
    And the plan answers "cast:Member.tags" with "sql"
    When downDdl runs on the answered plan
    Then the result has "irreversible"
    And the "irreversible" list names "cast:Member.tags"
    And the "irreversible" list names no "enum:" question

  @api @regression @positive
  Scenario: [377.8] Pass the down steps of verifyMigration for Go
    Given a Go project directory where writePlannedMigration adds the values "manager" and "viewer" to "Member.role"
    When verifyMigration runs on the written migration file
    Then the result has ok true
    And the result steps "baseline", "migrate", "drift", "down" and "down drift" all have ok true
    And no step output contains "down refuses to run (irreversible)"

  @api @regression @edge-case
  Scenario: [377.9] Keep the migration irreversible for an added value in an enum array
    Given the new .apsorc adds the value "urgent" to the enum array field "Member.labels"
    When downDdl runs on the answered plan
    Then the result has "irreversible"
    And the "irreversible" list names "enum:Member.labels:urgent"

  @api @regression @edge-case
  Scenario: [377.10] Run a guard whose enum label holds a quote, a percent sign and a dollar quote
    Given the new .apsorc adds the value "it's 100% $$x$$" to "Member.role"
    And a PGlite database where the up SQL has run and a "member" row has that role
    When the down SQL runs
    Then it fails with an error that contains "it's 100% $$x$$"
    And the "member" row keeps that role

  @e2e @smoke @positive
  Scenario: [377.11] Verify a Go migration that adds enum values with apso migrate
    Given a project directory with a version 2 .apsorc with language "go"
    And a baseline .apsorc with entity "Member" and the enum field "role" with values "owner" and "admin"
    And the project .apsorc adds the values "manager" and "viewer" to "Member.role"
    When I run "apso migrate --baseline baseline.apsorc --json"
    Then the command exits 0
    And the JSON output has "status": "written" and "verified": true
    And the JSON output "file" matches "migrations/*_schema_update.sql"

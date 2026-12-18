@issue-308
Feature: A declared ManyToOne wins over an implied inverse so the back reference's foreign key column is generated
  As a developer generating an Apso service from a .apsorc schema
  I want a ManyToOne to replace an implied OneToMany inverse with the same key, in either declaration order
  So that apso migrate and apso generate create the back reference's foreign key column

  Background:
    Given a version 2 .apsorc with entities "Workspace" and "User"

  @api @critical @positive
  Scenario: [308.1] Create the back reference's foreign key column when the pointer is declared first
    Given relationships in this order: "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace"
    When schemaDdl runs on the parsed .apsorc
    Then the statements run on Postgres
    And the "user" table has the column "workspaceId" integer NOT NULL
    And the "workspace" table has the column "ownerId" integer without NOT NULL
    And the statements add a foreign key from "user" ("workspaceId") to "workspace" ("id")
    And the statements add a foreign key from "workspace" ("ownerId") to "user" ("id")

  @api @regression @positive
  Scenario: [308.2] Create both foreign key columns when the back reference is declared first
    Given relationships in this order: "User" ManyToOne "Workspace", then "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true
    When schemaDdl runs on the parsed .apsorc
    Then the statements run on Postgres
    And the "user" table has the column "workspaceId" integer NOT NULL
    And the "workspace" table has the column "ownerId" integer without NOT NULL
    And the statements equal the statements of scenario [308.1]

  @api @critical @positive
  Scenario: [308.3] Build an index on the back reference's foreign key column
    Given relationships in this order: "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace"
    And entity "User" has "indexes": [{"fields": ["workspaceId"]}]
    When parseApsorcV2 runs on it
    Then it throws no error
    When schemaDdl runs on the parsed .apsorc
    Then the statements contain a CREATE INDEX on "user" ("workspaceId")
    And the test fixture "test/fixtures/ddl/two-many-to-one.apsorc" matches its snapshot in ddl.test.ts

  @api @regression @edge-case
  Scenario: [308.4] Keep one foreign key column when the pointer sets bi_directional to false
    Given relationships "Workspace" ManyToOne "User" with "to_name": "owner", "nullable": true and "bi_directional": false, and "User" ManyToOne "Workspace"
    When getRelationshipForTemplate runs for "User" on the map from parseRelationships, with the pointer declared first
    Then it returns exactly 1 ManyToOne entry with name "Workspace"
    And the "user" table in the schemaDdl statements has exactly 1 column "workspaceId"
    And the schemaDdl statements are equal for both declaration orders

  @api @regression @edge-case
  Scenario: [308.5] Keep the owning side of a ManyToMany declared from both entities
    Given relationships "User" ManyToMany "Workspace" with "to_name": "memberWorkspaces", "bi_directional": true and "joinTableName": "workspace_members"
    And "Workspace" ManyToMany "User" with "to_name": "members" and "bi_directional": true
    When getRelationshipForTemplate runs for "User" and for "Workspace"
    Then the "User" entry for "Workspace" has joinTable true
    And the "Workspace" entry for "User" has joinTable false
    And the schemaDdl statements create exactly 1 table "workspace_members"
    When getRelationshipForTemplate runs on two ManyToMany entries with one key, join false first and join true second
    Then it returns 1 entry with joinTable true
    And it returns the same entry when the join true entry is first

  @api @critical @negative
  Scenario: [308.6] Reject an index on a column no relationship creates with INDEX_UNKNOWN_FIELD
    Given relationships in this order: "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace"
    And entity "User" has "indexes": [{"fields": ["ghostId"]}]
    When parseApsorcV2 runs on it
    Then it throws an ApsorcNamingError
    And the error has code "INDEX_UNKNOWN_FIELD", entity "User" and field "ghostId"

  @api @critical @security
  Scenario: [308.7] Generate the tenant column that scopeBy filters on when the pointer is declared first
    Given relationships in this order: "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace"
    And entity "User" has "scopeBy": "workspaceId"
    When the TypeScript generator writes the entities from the parsed .apsorc
    Then "User.entity.ts" declares a ManyToOne "workspace" with the column "workspaceId"
    And getScopedEntities returns "User" with the scope field "workspaceId"
    And the "user" table in the schemaDdl statements has the column "workspaceId" integer NOT NULL

  @api @regression @positive
  Scenario: [308.8] The migration sandbox creates the back reference's foreign key column
    Given relationships in this order: "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace"
    When runMigrationSandbox runs on the parsed .apsorc in an empty directory
    Then the result has success true
    And its upSql contains "workspaceId"

  @api @regression @positive
  Scenario Outline: [308.9] The <language> generator writes the back reference's foreign key when the pointer is declared first
    Given relationships in this order: "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace"
    When the <language> generator writes the entity for "User" from the parsed .apsorc
    Then the entity file contains "<text>"

    Examples:
      | language | text                                   |
      | Python   | workspaceId: Mapped[int]               |
      | Go       | gorm:"column:workspaceId;type:integer  |

  @api @critical @positive
  Scenario: [308.11] The pointer whose inverse is dropped becomes one-directional
    Given relationships in this order: "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace"
    When parseRelationships runs on the relationships
    Then the "User" entries contain no OneToMany with name "Workspace"
    And the "Workspace" entry "owner" has biDirectional false
    And "Workspace.entity.ts" from the TypeScript generator does not contain "user.workspaces"
    And "User.entity.ts" from the TypeScript generator has no property "workspaces"
    And the Python model for "Workspace" does not contain back_populates="workspaces"

  @api @regression @positive
  Scenario: [308.12] Nested join paths do not use the dropped inverse
    Given relationships in this order: "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace"
    When generateNestedRelationships runs for "User" and for "Workspace" on the map from parseRelationships
    Then the paths for "User" contain "workspace" and "workspace.owner"
    And no path for "User" or "Workspace" contains "workspaces"

  @api @critical @positive
  Scenario: [308.13] getRelationshipForTemplate keeps the ManyToOne in both orders and merges primary
    Given an implied OneToMany entry with name "Workspace" and referenceName "Workspace"
    And a ManyToOne entry with name "Workspace", referenceName "Workspace", "index": true and "primary": true
    When getRelationshipForTemplate runs for "User" with the implied entry first
    Then it returns exactly 1 entry, of type "ManyToOne", with index true and primary true
    When getRelationshipForTemplate runs for "User" with the ManyToOne entry first
    Then it returns the same entry

  @api @regression @edge-case
  Scenario: [308.14] Keep the first side when a declared OneToMany shares the key
    Given relationships in this order: "User" OneToMany "Workspace" with no "to_name", then "User" ManyToOne "Workspace"
    When getRelationshipForTemplate runs for "User" on the map from parseRelationships
    Then it returns exactly 1 entry with name "Workspace" and referenceName "Workspace"
    And that entry has type "OneToMany"

  @api @critical @positive
  Scenario: [308.15] The Python models name the foreign key of each collection
    Given relationships in this order: "Workspace" ManyToOne "User" with "to_name": "owner" and "nullable": true, then "User" ManyToOne "Workspace"
    When the Python generator writes the models from the parsed .apsorc
    Then the "Workspace" model's "users" relationship has foreign_keys="[User.workspaceId]"
    And SQLAlchemy configure_mappers runs on the models without an error

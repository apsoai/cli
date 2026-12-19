@issue-291
Feature: appendOnly entities in .apsorc
  As a developer who keeps an audit log in an Apso service
  I want to mark an entity appendOnly in .apsorc
  So that the generated API can add rows and read rows but never change or remove them

  Background:
    Given an .apsorc with language "typescript" and an entity "AuditEvent"
    And "AuditEvent" has "created_at" set to true and a text field "action"

  @api @smoke @positive
  Scenario: [291.1] Validate a schema whose entity sets appendOnly to true
    Given "AuditEvent" sets "appendOnly" to true
    When I validate the .apsorc against "apsorc.schema.json"
    Then the schema reports no errors
    And "apso schema validate --local" exits 0

  @api @critical @positive
  Scenario: [291.2] Generate a TypeScript controller for an appendOnly entity with list, get and create routes only
    Given "AuditEvent" sets "appendOnly" to true
    When I run "apso generate -l typescript"
    Then "AuditEvent/AuditEvent.controller.ts" overrides "getManyBase", "getOneBase", "createOneBase" and "createManyBase"
    And its @Crud options have routes.exclude "updateOneBase", "replaceOneBase", "deleteOneBase" and "recoverOneBase"

  @api @critical @negative
  Scenario: [291.3] Generate no PATCH, PUT or DELETE route and no update DTO for an appendOnly entity
    Given "AuditEvent" sets "appendOnly" to true
    When I run "apso generate -l typescript"
    Then "AuditEvent/AuditEvent.controller.ts" does not contain "updateOneBase(", "replaceOneBase(" or "deleteOneBase("
    And "AuditEvent/AuditEvent.controller.ts" does not contain "AuditEventUpdate"
    And "AuditEvent/dtos/AuditEvent.dto.ts" has no class "AuditEventUpdate"
    And the generated TypeScript service compiles with tsc
    And the generated "AuditEvent.controller.spec.ts" passes with jest

  @api @critical @security
  Scenario: [291.4] Expose no update or delete MCP tool for an appendOnly entity with mcp set to true
    Given "AuditEvent" sets "appendOnly" to true and "mcp" to true
    When I run "apso generate -l typescript"
    Then mcpOperations returns "read" and "create" only for "AuditEvent"
    And the controller has the MCP tools "list_audit_events", "get_audit_event" and "create_audit_event"
    And the controller has no MCP tool "update_audit_event" or "delete_audit_event"

  @api @regression @negative
  Scenario Outline: [291.5] Reject a schema whose appendOnly value is not a boolean
    Given "AuditEvent" sets "appendOnly" to <value>
    When I validate the .apsorc against "apsorc.schema.json"
    Then the schema reports an error at "/entities/0/appendOnly"
    And "apso generate -l typescript" fails with "AuditEvent.appendOnly must be true or false"

    Examples:
      | value  |
      | "true" |
      | 1      |

  @api @regression @positive
  Scenario: [291.6] Lint an appendOnly entity without updated_at and report no MISSING_TIMESTAMPS warning
    Given "AuditEvent" sets "appendOnly" to true and has no "updated_at"
    When I run "apso schema lint --json"
    Then the output has no finding with the rule "MISSING_TIMESTAMPS" for "AuditEvent"
    And package.json pins "@apso/schema-tools" to "^0.4.2"
    And npm-shrinkwrap.json and bun.lock install the same @apso/schema-tools version, 0.4.0 or later

  @api @regression @edge-case
  Scenario Outline: [291.7] Generate update and delete routes unchanged for an entity without appendOnly
    Given "AuditEvent" <setting>
    When I run "apso generate -l typescript"
    Then "AuditEvent/AuditEvent.controller.ts" overrides "updateOneBase", "replaceOneBase" and "deleteOneBase"
    And its @Crud options have no "routes" key
    And "AuditEvent/dtos/AuditEvent.dto.ts" has the class "AuditEventUpdate"

    Examples:
      | setting                         |
      | has no "appendOnly" key         |
      | sets "appendOnly" to false      |

  @api @critical @security
  Scenario Outline: [291.8] Fail generation when an appendOnly entity names <op> in permissions
    Given an auth block with provider "better-auth"
    And "AuditEvent" sets "appendOnly" to true
    And "AuditEvent" sets "permissions.<op>" to ["admin"]
    When I run "apso generate -l typescript"
    Then the command fails with "AuditEvent.permissions.<op>: AuditEvent is appendOnly, so it has no <op> route. Remove permissions.<op>."
    And the command exits 1

    Examples:
      | op     |
      | update |
      | delete |

  @api @critical @negative
  Scenario: [291.9] Fail generation when an appendOnly entity lists update in mcp
    Given "AuditEvent" sets "appendOnly" to true and "mcp" to ["read", "update"]
    When I run "apso generate -l typescript"
    Then the command fails with "AuditEvent.mcp: AuditEvent is appendOnly, so it has no update or delete tool. Remove update and delete from mcp."

  @api @critical @security
  Scenario: [291.10] Prove with the access cases that an appendOnly route refuses PATCH, PUT and DELETE
    Given "AuditEvent" sets "appendOnly" to true, "scopeBy" to "workspaceId" and "mcp" to true
    When buildModel runs for the schema
    Then the "AuditEvent" access entity has "appendOnly" true and no "update" or "delete" tool
    And the access cases expect 404 for PATCH, PUT and DELETE on "/AuditEvents/{id}" with the API key and with a user token
    And the access cases expect the "AuditEvent" row to be unchanged after those requests
    And the access cases expect the MCP tool list to have no "update_audit_event" or "delete_audit_event"
    And no access case expects 200 or 403 for an update, replace or delete of an "AuditEvent" row

  @api @regression @positive
  Scenario: [291.11] Pass the smoke check for a service with an appendOnly entity
    Given "AuditEvent" sets "appendOnly" to true and has a ManyToOne to "Workspace"
    And "Workspace" has a ManyToOne to "Organization"
    When "apso test smoke" runs against the generated TypeScript service
    Then the step "DELETE /AuditEvents/{id}" passes when the status is 404
    And the delete of the "Workspace" row is reported as a skip with "an appendOnly AuditEvent row still references it"
    And the delete of the "Organization" row is reported as a skip with "a kept Workspace row still references it"
    And the command exits 0

  @api @critical @security
  Scenario Outline: [291.12] Fail Go and Python generation for an appendOnly entity
    Given the .apsorc language is "<language>"
    And "AuditEvent" sets "appendOnly" to true
    When I run "apso generate -l <language>"
    Then the command fails with "AuditEvent.appendOnly is supported for TypeScript services only"
    And the command exits 1

    Examples:
      | language |
      | go       |
      | python   |

  @api @critical @security
  Scenario: [291.13] Refuse a create that names the key of an existing appendOnly row
    Given "AuditEvent" sets "appendOnly" to true and "primaryKeyType" to "uuid"
    And an "AuditEvent" row exists with id "11111111-1111-4111-8111-111111111111" and action "login"
    When I POST "/AuditEvents" with the API key and id "11111111-1111-4111-8111-111111111111" and action "logout"
    Then the response status is 409
    And the stored "AuditEvent" row still has action "login"
    And the generated controller sets insertOnly to true for every caller, including a service caller

  @api @critical @negative
  Scenario Outline: [291.14] Fail generation when a foreign key of an appendOnly entity changes its rows on a parent delete
    Given "AuditEvent" sets "appendOnly" to true
    And "AuditEvent" has a ManyToOne to "Workspace" with <rule>
    When I run "apso generate -l typescript"
    Then the command fails with "AuditEvent.appendOnly: the foreign key to Workspace uses ON DELETE <sql>, which changes or removes AuditEvent rows. Use RESTRICT or NO ACTION."

    Examples:
      | rule                      | sql      |
      | "cascadeDelete": true     | CASCADE  |
      | "onDelete": "SET NULL"    | SET NULL |

  @api @critical @security
  Scenario Outline: [291.15] Refuse a signed-in user's create that names an existing generated key of a scoped appendOnly row
    Given an auth block with provider "better-auth"
    And "AuditEvent" sets "appendOnly" to true, "scopeBy" to "workspaceId" and "primaryKeyType" to "uuid"
    And an "AuditEvent" row in workspace 1 exists with id "11111111-1111-4111-8111-111111111111" and action "login"
    And I am signed in as a user of workspace 1 with no bypass role
    When I POST "<path>" with the body <body>
    Then the response status is 409
    And the "AuditEvent" table still has 1 row
    And the stored "AuditEvent" row still has action "login"

    Examples:
      | path              | body                                                                                     |
      | /AuditEvents      | {"id": "11111111-1111-4111-8111-111111111111", "action": "logout"}                       |
      | /AuditEvents/bulk | {"bulk": [{"id": "11111111-1111-4111-8111-111111111111", "action": "logout"}]}           |

  @api @regression @edge-case
  Scenario: [291.16] Check DELETE on an appendOnly entity that another appendOnly row references
    Given "AuditBatch" sets "appendOnly" to true and has a ManyToOne to "Organization"
    And "AuditEvent" sets "appendOnly" to true and has a ManyToOne to "AuditBatch"
    When "apso test smoke" runs against the generated TypeScript service
    Then the step "DELETE /AuditEvents/{id}" passes when the status is 404
    And the step "DELETE /AuditBatches/{id}" passes when the status is 404
    And the delete of the "Organization" row is reported as a skip with "an appendOnly AuditBatch row still references it"
    And the command exits 0

  @api @regression @edge-case
  Scenario: [291.17] Keep the row that a foreignKeys entry of an appendOnly entity references
    Given "AuditEvent" sets "appendOnly" to true and has a ManyToOne to "Workspace"
    And "AuditEvent" has a "foreignKeys" entry on column "workspaceId" to "Organization"
    And the service database is empty, so the first "Workspace" row and the first "Organization" row both get id 1
    When "apso test smoke" runs against the generated TypeScript service
    Then the smoke check sends no DELETE to "/Organizations/{id}"
    And the delete of the "Organization" row is reported as a skip with "an appendOnly AuditEvent row still references it"
    And the command exits 0

  @api @critical @security
  Scenario: [291.18] Generate no cascade and no persistence on a relation that targets an appendOnly entity
    Given "AuditEvent" sets "appendOnly" to true
    And "Workspace" has a OneToMany to "AuditEvent"
    And "Workspace" has a OneToOne to "AuditEvent"
    When I run "apso generate -l typescript"
    Then the "@OneToMany" to "AuditEvent" in "Workspace/Workspace.entity.ts" has the option "persistence: false"
    And the "@OneToOne" to "AuditEvent" in "Workspace/Workspace.entity.ts" has no "cascade" option
    And the relations of an entity that is not appendOnly are unchanged

  @api @critical @negative
  Scenario: [291.19] Fail generation when a foreignKeys entry of an appendOnly entity changes its rows on a parent delete
    Given "AuditEvent" sets "appendOnly" to true
    And "AuditEvent" has a "foreignKeys" entry on column "workspaceId" to "Organization" with "onDelete" "CASCADE"
    When I run "apso generate -l typescript"
    Then the command fails with "AuditEvent.appendOnly: the foreign key to Organization uses ON DELETE CASCADE, which changes or removes AuditEvent rows. Use RESTRICT or NO ACTION."
    And no file is written to "src/autogen"

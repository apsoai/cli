@issue-296
Feature: Field shorthands make a named check constraint and TypeScript request validation
  As a developer who writes an .apsorc for a generated Apso service
  I want values, min, max, minLength and maxLength on a field to make one CHECK constraint and request validation
  So that the database and the API both refuse a value outside the rule

  @api @smoke @positive
  Scenario: [296.1] Generate a named check constraint and an IsIn rule from values on a varchar field
    Given a version 2 .apsorc with entity "Ticket" and a varchar field "status"
    And "status" sets "values" to ["open", "closed"] and "checkName" to "ticket_status_ck"
    When apso generate runs for language "typescript"
    Then the Ticket entity file contains a @Check named "ticket_status_ck" with the expression `"status" IN ('open', 'closed')`
    And the Ticket DTO file has @IsIn(["open", "closed"]) on "status" in TicketCreate and in TicketUpdate
    And the "status" column keeps the type "varchar"
    And no Postgres enum type is generated for "status"

  @api @critical @positive
  Scenario: [296.2] Generate a check constraint and Min and Max rules from min and max on an integer field
    Given a version 2 .apsorc with entity "Ticket" and an integer field "quantity"
    And "quantity" sets "min" to 0 and "max" to 100
    When apso generate runs for language "typescript"
    Then the Ticket entity file contains a @Check with the expression `"quantity" >= 0 AND "quantity" <= 100`
    And the Ticket DTO file has @Min(0) and @Max(100) on "quantity" in TicketCreate and in TicketUpdate

  @api @regression @positive
  Scenario Outline: [296.3] Generate one check constraint and a length rule from minLength and maxLength on a varchar field
    Given a version 2 .apsorc with entity "Ticket" and a varchar field "title"
    And "title" sets <settings>
    When apso generate runs for language "typescript"
    Then the Ticket entity file contains exactly one @Check for "title", with the expression `<expression>`
    And the Ticket DTO file has <decorator> on "title" in TicketCreate and in TicketUpdate

    Examples:
      | settings                         | expression                                                  | decorator      |
      | "minLength" 3 and "maxLength" 80 | char_length("title") >= 3 AND char_length("title") <= 80    | @Length(3, 80) |
      | "minLength" 3                    | char_length("title") >= 3                                   | @MinLength(3)  |
      | "maxLength" 80                   | char_length("title") <= 80                                  | @MaxLength(80) |

  @api @regression @positive
  Scenario: [296.4] Write the shorthand check constraint into the migration under its checkName
    Given a version 2 .apsorc with entity "Ticket" whose varchar field "status" sets "values" to ["open", "closed"] and "checkName" to "ticket_status_ck"
    When schemaModel builds the migration DDL for it
    Then the "ticket" table DDL contains `CONSTRAINT "ticket_status_ck" CHECK ("status" IN ('open', 'closed'))`
    And the Python model for Ticket contains CheckConstraint with that expression and name="ticket_status_ck"
    And the Go migration for Ticket contains the same CONSTRAINT clause
    And the DDL parity test shows no drift between the generated Ticket entity and the migration

  @api @regression @positive
  Scenario: [296.5] Derive the constraint name when a field has no checkName
    Given a version 2 .apsorc with entity "Ticket" whose integer field "quantity" sets "min" to 0 and no "checkName"
    When schemaModel builds the migration DDL for it
    Then the constraint name equals constraintName.check("ticket", `"quantity" >= 0`)
    And the generated Ticket entity has a @Check with no name and the expression `"quantity" >= 0`
    And the DDL parity test shows no drift between the generated Ticket entity and the migration

  @api @regression @edge-case
  Scenario: [296.6] Allow NULL on a nullable field that has values
    Given a version 2 .apsorc with entity "Ticket" whose nullable varchar field "status" sets "values" to ["open", "closed"]
    And the migration DDL for it is applied to an empty PGlite database
    When I insert a Ticket row with "status" NULL
    Then the insert succeeds
    When I insert a Ticket row with "status" "archived"
    Then the insert fails with a check constraint violation

  @api @regression @edge-case
  Scenario: [296.7] Escape a single quote in a values entry
    Given a version 2 .apsorc with entity "Ticket" whose varchar field "resolution" sets "values" to ["won't fix", "done"]
    When schemaModel builds the migration DDL for it
    Then the check expression is `"resolution" IN ('won''t fix', 'done')`
    And the Ticket entity file contains the same expression
    And the Python model for Ticket contains the same expression in CheckConstraint

  @api @critical @negative
  Scenario: [296.8] Refuse min on a text field at lint
    Given a project directory with a version 2 .apsorc whose entity "Ticket" has a text field "title" that sets "min" to 1
    When I run "apso schema lint"
    Then the command exits with code 1
    And the output contains "FIELD_SHORTHAND_TYPE"
    And the output names "Ticket.title"
    And the .apsorc file is byte for byte unchanged

  @api @regression @negative
  Scenario: [296.9] Refuse an empty values list at lint
    Given a project directory with a version 2 .apsorc whose entity "Ticket" has a varchar field "status" that sets "values" to []
    When I run "apso schema lint"
    Then the command exits with code 1
    And the output contains "FIELD_SHORTHAND_EMPTY_VALUES"
    And the output names "Ticket.status"

  @api @regression @negative
  Scenario Outline: [296.10] Refuse a lower bound greater than the upper bound at lint
    Given a project directory with a version 2 .apsorc whose entity "Ticket" has a <type> field "<field>" that sets <settings>
    When I run "apso schema lint"
    Then the command exits with code 1
    And the output contains "FIELD_SHORTHAND_RANGE"
    And the output names "Ticket.<field>"

    Examples:
      | type    | field    | settings                               |
      | integer | quantity | "min" to 10 and "max" to 5             |
      | varchar | title    | "minLength" to 80 and "maxLength" to 3 |

  @api @critical @negative
  Scenario: [296.11] Refuse min on a text field in apso schema validate and apso generate
    Given a project directory with a version 2 .apsorc whose entity "Ticket" has a text field "title" that sets "min" to 1
    When I run "apso schema validate --local"
    Then the command fails
    And the output contains "FIELD_SHORTHAND_TYPE"
    When parseApsorcV2 runs on the same .apsorc
    Then it throws an ApsorcNamingError with code "FIELD_SHORTHAND_TYPE" and entity "Ticket"

  @api @regression @negative
  Scenario: [296.12] Report a shorthand on the wrong field type from the MCP lint_schema tool
    Given a version 2 .apsorc file whose entity "Ticket" has an integer field "quantity" that sets "values" to ["1", "2"]
    When applySchemaToolToFile runs "lint_schema" on that file
    Then the lint report contains "FIELD_SHORTHAND_TYPE"
    And the result has saved false

  @api @critical @security
  Scenario: [296.13] Reject a create body whose value is outside the values list with status 400
    Given the generated TypeScript DTO file of an .apsorc whose entity "Ticket" has a varchar field "status" with "values" ["open", "closed"]
    And the DTO file is compiled with the TypeScript compiler
    When a ValidationPipe with whitelist true and transform true checks the body {"status": "deleted"} as TicketCreate
    Then it throws a BadRequestException with status 400
    And the error message names "status"
    When the same pipe checks the body {"status": "open"} as TicketCreate
    Then it returns a TicketCreate with "status" "open"

  @api @regression @security
  Scenario: [296.14] Reject an update body whose value is above max with status 400
    Given the generated TypeScript DTO file of an .apsorc whose entity "Ticket" has an integer field "quantity" with "min" 0 and "max" 100
    And the DTO file is compiled with the TypeScript compiler
    When a ValidationPipe with whitelist true and transform true checks the body {"quantity": 101} as TicketUpdate
    Then it throws a BadRequestException with status 400
    And the error message names "quantity"
    When the same pipe checks the body {"quantity": 100} as TicketUpdate
    Then it returns a TicketUpdate with "quantity" 100

  @api @critical @security
  Scenario Outline: [296.15] Refuse a shorthand value of the wrong JSON type before any SQL is written
    Given a project directory with a version 2 .apsorc whose entity "Ticket" has a <type> field "<field>" that sets <settings>
    When I run "apso schema lint"
    Then the command exits with code 1
    And the output contains "FIELD_SHORTHAND_TYPE"
    And fieldShorthandChecks returns no check for "Ticket.<field>"

    Examples:
      | type    | field    | settings                                   |
      | integer | quantity | "min" to the string "0; DROP TABLE ticket" |
      | integer | quantity | "max" to null                              |
      | varchar | status   | "values" to [1, 2]                         |
      | varchar | title    | "maxLength" to 2.5                         |

  @api @regression @negative
  Scenario Outline: [296.16] Refuse a checkName that Postgres cannot keep
    Given a project directory with a version 2 .apsorc whose entity "Ticket" has <case>
    When I run "apso schema lint"
    Then the command exits with code 1
    And the output contains "FIELD_SHORTHAND_NAME"

    Examples:
      | case                                                                        |
      | two fields with shorthands that both set "checkName" to "ticket_ck"         |
      | a field with "checkName" "ticket_ck" and a "checks" entry named "ticket_ck" |
      | a field with a shorthand and a "checkName" of 64 characters                 |
      | a field that sets "checkName" "ticket_ck" and no shorthand                  |

  @api @regression @positive
  Scenario: [296.17] Keep an enum field with values as a Postgres enum with no check constraint
    Given a version 2 .apsorc with entity "Ticket" and an enum field "priority" with "values" ["low", "high"]
    When apso generate runs for language "typescript"
    Then the Ticket DTO file has @IsEnum on "priority"
    And the Ticket DTO file has no @IsIn on "priority"
    And the Ticket entity file has no @Check for "priority"
    And the migration DDL still creates the enum type "ticket_priority_enum"

  @api @regression @positive
  Scenario: [296.18] Join values and a length bound into one check constraint on one field
    Given a version 2 .apsorc with entity "Ticket" and a varchar field "code"
    And "code" sets "values" to ["a", "bb"] and "maxLength" to 2
    When apso generate runs for language "typescript"
    Then the Ticket entity file contains exactly one @Check for "code", with the expression `"code" IN ('a', 'bb') AND char_length("code") <= 2`
    And the Ticket DTO file has @IsIn(["a", "bb"]) and @MaxLength(2) on "code" in TicketCreate

  @api @regression @negative
  Scenario Outline: [296.19] Refuse shorthand settings that no value can meet at lint
    Given a project directory with a version 2 .apsorc whose entity "Ticket" has a <type> field "<field>" that sets <settings>
    When I run "apso schema lint"
    Then the command exits with code 1
    And the output contains "<code>"
    And the output names "Ticket.<field>"

    Examples:
      | type    | field    | settings                                     | code                  |
      | integer | quantity | "min" to 0.5                                 | FIELD_SHORTHAND_TYPE  |
      | varchar | status   | "values" to ["long", "a"] and "maxLength" 1  | FIELD_SHORTHAND_RANGE |
      | varchar | status   | "values" to ["a", "bb"] and "minLength" 2    | FIELD_SHORTHAND_RANGE |

  @api @regression @positive
  Scenario Outline: [296.20] Pick a smoke test sample value that meets the field shorthands
    Given a required <type> field "<field>" that sets <settings>
    When sampleValue runs on the field
    Then it returns <value>

    Examples:
      | type    | field    | settings                              | value        |
      | varchar | status   | "values" to ["open", "closed"]        | "open"       |
      | integer | quantity | "min" to 5 and "max" to 10            | 5            |
      | integer | quantity | "min" to -10 and "max" to -2          | -2           |
      | float   | ratio    | "min" to 2 and "max" to 3             | 2            |
      | varchar | code     | "minLength" to 8                      | "smokexxx"   |
      | varchar | code     | "maxLength" to 2                      | "sm"         |

  @api @regression @negative
  Scenario: [296.21] Keep the file when apso schema lint --fix would remove a field that has a shorthand
    Given a project directory with a version 2 .apsorc whose entity "Ticket" has an integer field "id" that sets "min" to 0
    When I run "apso schema lint --fix"
    Then the command exits with code 1
    And the output contains "FIELD_SHORTHAND_TYPE"
    And the output names "Ticket.id"
    And the .apsorc file is byte for byte unchanged

  @api @regression @negative
  Scenario: [296.22] Keep the values of a text field when the MCP update_field tool changes another setting
    Given a version 2 .apsorc file whose entity "Ticket" has a varchar field "status" with "values" ["open", "closed"]
    When applySchemaToolToFile runs "update_field" on "Ticket.status" with changes {"nullable": true}
    Then the result has saved true
    And the saved file has "nullable" true on "Ticket.status"
    And the saved file still has "values" ["open", "closed"] on "Ticket.status"

  @api @regression @edge-case
  Scenario: [296.23] Map a removed value before a narrower column length is applied
    Given a deployed version 2 .apsorc whose varchar field "Ticket.status" has length 25 and "values" ["pending_approval", "open", "closed"]
    And a PGlite database with that schema and one Ticket row with "status" "pending_approval"
    And the new .apsorc sets length 10 and "values" ["open", "closed"] on "Ticket.status"
    And the migration question "enum:Ticket.status:pending_approval" has the answer "closed"
    When changeDdl builds the up migration and it runs on the database
    Then the migration succeeds
    And the Ticket row has "status" "closed"
    And readCatalog shows no difference from a fresh database built from the new .apsorc

  @api @regression @security
  Scenario: [296.24] Add a body pipe to the create, update and replace routes of an entity with a shorthand
    Given a version 2 .apsorc with entity "Ticket" whose varchar field "status" sets "values" to ["open", "closed"]
    And entity "Note" with a text field "body" and no shorthand
    When apso generate runs for language "typescript"
    Then the Ticket controller file imports ValidationPipe as ApsoBodyPipe from "@nestjs/common"
    And the create, update and replace methods of the Ticket controller have @Body(new ApsoBodyPipe({ whitelist: true, transform: true }))
    And the Note controller file has no ApsoBodyPipe
    And the Ticket DTO file has no ValidationPipe import

  @api @regression @edge-case
  Scenario Outline: [296.25] Map a removed value that contains a separator or needs a longer column
    Given a deployed version 2 .apsorc whose varchar field "Ticket.status" has length <old> and "values" [<old values>]
    And a PGlite database with that schema and one Ticket row with "status" "<removed>"
    And the new .apsorc sets length <new> and "values" [<new values>] on "Ticket.status"
    And the migration question "enum:Ticket.status:<removed>" has the answer "<answer>"
    When changeDdl builds the up migration and it runs on the database
    Then the migration succeeds
    And the Ticket row has "status" "<answer>"

    Examples:
      | old | old values                   | removed          | new | new values             | answer   |
      | 25  | "pending.approval", "open"   | pending.approval | 25  | "open", "closed"       | closed   |
      | 10  | "a:b", "open"                | a:b              | 10  | "open", "closed"       | open     |
      | 1   | "a", "b"                     | a                | 20  | "approved", "b"        | approved |

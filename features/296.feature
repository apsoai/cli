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
      | settings                       | expression                                            | decorator      |
      | "minLength" 3 and "maxLength" 80 | char_length("title") >= 3 AND char_length("title") <= 80 | @Length(3, 80) |
      | "minLength" 3                  | char_length("title") >= 3                             | @MinLength(3)  |
      | "maxLength" 80                 | char_length("title") <= 80                            | @MaxLength(80) |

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
      | type    | field    | settings                         |
      | integer | quantity | "min" to 10 and "max" to 5       |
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
  Scenario: [296.13] Reject a create request whose value is outside the values list with status 400
    Given a TypeScript service generated from an .apsorc whose entity "Ticket" has a varchar field "status" with "values" ["open", "closed"]
    And the service is running on PGlite
    When I POST "/Tickets" with "status" "deleted"
    Then the response status is 400
    And the error names "status"
    And the ticket table has no new row

  @api @regression @security
  Scenario: [296.14] Reject an update request whose value is above max with status 400
    Given a TypeScript service generated from an .apsorc whose entity "Ticket" has an integer field "quantity" with "min" 0 and "max" 100
    And the service is running on PGlite
    And a Ticket row exists with "quantity" 5
    When I PATCH "/Tickets/{id}" of that Ticket with "quantity" 101
    Then the response status is 400
    And the Ticket row still has "quantity" 5

  @api @critical @security
  Scenario Outline: [296.15] Refuse a shorthand value of the wrong JSON type before any SQL is written
    Given a project directory with a version 2 .apsorc whose entity "Ticket" has a <type> field "<field>" that sets <settings>
    When I run "apso schema lint"
    Then the command exits with code 1
    And the output contains "FIELD_SHORTHAND_TYPE"
    And fieldShorthandChecks returns no check for "Ticket.<field>"

    Examples:
      | type    | field    | settings                              |
      | integer | quantity | "min" to the string "0; DROP TABLE ticket" |
      | integer | quantity | "max" to null                          |
      | varchar | status   | "values" to [1, 2]                     |
      | varchar | title    | "maxLength" to 2.5                     |

  @api @regression @negative
  Scenario Outline: [296.16] Refuse a checkName that Postgres cannot keep
    Given a project directory with a version 2 .apsorc whose entity "Ticket" has <case>
    When I run "apso schema lint"
    Then the command exits with code 1
    And the output contains "FIELD_SHORTHAND_NAME"

    Examples:
      | case                                                                                   |
      | two fields with shorthands that both set "checkName" to "ticket_ck"                     |
      | a field with "checkName" "ticket_ck" and a "checks" entry named "ticket_ck"             |
      | a field with a shorthand and a "checkName" of 64 characters                             |
      | a field that sets "checkName" "ticket_ck" and no shorthand                              |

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

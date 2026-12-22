@issue-400
Feature: Python scalar PostgREST projection
  As a client of a generated Python service
  I want selected columns and aliases on reads
  So that list and single responses have the requested fields

  Background:
    Given a Python service generated from the conformance fixture is running on Postgres
    And Gadget 1 has name "Alpha" and qty 3

  @api @smoke @positive
  Scenario: [400.1] Return selected list columns in both header modes
    When I GET "/api/gadgets?select=name,qty&order=id.asc" with and without the header "X-Crud-Dialect: postgrest"
    Then both response statuses are 200
    And both response bodies are equal JSON arrays
    And the first row is exactly {"name":"Alpha","qty":3}
    And every row has only the keys "name" and "qty"

  @api @critical @positive
  Scenario: [400.2] Return selected columns on a read by ID
    When I GET "/api/gadgets/1?select=name,qty" with and without the header "X-Crud-Dialect: postgrest"
    Then both response statuses are 200
    And both response bodies are exactly {"name":"Alpha","qty":3}

  @api @critical @positive
  Scenario: [400.3] Return aliases on lists and reads by ID
    When I GET "/api/gadgets?select=label:name,qty&order=id.asc" with and without the header "X-Crud-Dialect: postgrest"
    Then both response statuses are 200
    And both first rows are exactly {"label":"Alpha","qty":3}
    When I GET "/api/gadgets/1?select=label:name,qty" with and without the header "X-Crud-Dialect: postgrest"
    Then both response statuses are 200
    And both response bodies are exactly {"label":"Alpha","qty":3}

  @api @critical @negative @security
  Scenario Outline: [400.4] Refuse unsupported client projection syntax
    When I GET each Gadget list and ID route with select "<select>" in both header modes
    Then every response status is 400
    And every JSON "detail" string contains "<feature>"

    Examples:
      | select          | feature   |
      | qty::text       | cast      |
      | meta->color     | JSON      |
      | meta->>color    | JSON      |
      | qty.sum()       | aggregate |
      | count()         | aggregate |
      | total:qty.sum() | aggregate |

  @api @regression @negative
  Scenario: [400.5] Refuse unknown projected columns
    When I GET each Gadget list and ID route with select "missing_column" in both header modes
    Then every response status is 400
    And every error names "missing_column"

  @api @regression @edge-case
  Scenario: [400.6] Preserve missing records with projection
    When I GET "/api/gadgets/999999?select=label:name" with and without the header "X-Crud-Dialect: postgrest"
    Then both response statuses are 404

  @api @regression @positive
  Scenario: [400.7] Remove fixed projection cases from Python known gaps
    When the conformance run is run against the generated Python service
    Then the scalar column and alias cases pass
    And the Python known-gap list contains no fixed scalar projection case
    And the conformance run exits 0

  @api @critical @negative @security
  Scenario: [400.8] Preserve tenant scope on projected reads
    Given a generated tenant-scoped fixture has row 1 for tenant 10
    And I am signed in as a caller from tenant 20
    When I GET the fixture row 1 with select "label:name" in both header modes
    Then both response statuses are 404
    And neither response contains the row name

@issue-325
Feature: Python services accept the PostgREST query syntax only
  As a developer calling a generated Python service
  I want every read parsed as PostgREST and every nestjsx parameter refused with a 400 that says what to send instead
  So that a Python service answers a query the way a generated TypeScript service does and never half understands one

  Background:
    Given a Python service generated with "apso generate --language python" from a .apsorc whose "Project" entity has a "title" column, a many-to-one relation "organization", "scopeBy": "organizationId" and "mcp": ["read"]
    And it is running on Postgres with projects "Alpha" and "Beta" in organization 1 and project "Alpha" in organization 2
    And every request sends the service API key unless a scenario says otherwise

  @api @smoke @positive
  Scenario: [325.1] List rows from a Python service with a column filter and no dialect header
    When I GET "/api/projects?title=eq.Alpha&order=id.asc" with no "X-Crud-Dialect" header
    Then the response status is 200
    And the response body is a JSON array of 2 rows
    And every returned row has "title" equal to "Alpha"
    And the response has a "Content-Range" header

  @api @critical @negative
  Scenario Outline: [325.2] Refuse a nestjsx parameter on a Python service with a 400 that names its PostgREST equivalent
    When I GET "/api/projects?<parameter>=<value>"
    Then the response status is 400
    And the error says "The '<parameter>' query parameter is nestjsx syntax, and this route accepts the PostgREST query syntax only. Use <equivalent>."

    Examples:
      | parameter | value              | equivalent                                                                                                   |
      | fields    | id                 | select, for example select=id,name                                                                           |
      | filter    | title\|\|$eq\|\|Alpha | a column filter, for example age=gt.30 in place of filter=age\|\|$gt\|\|30                               |
      | or        | title\|\|$eq\|\|Alpha | or=(...), for example or=(age.lt.18,age.gt.65)                                                       |
      | join      | organization       | an embed in select, for example select=*,posts(title) in place of join=posts\|\|title                     |
      | sort      | id,DESC            | order, for example order=age.desc in place of sort=age,DESC                                                  |
      | s         | {"id":{"$notnull":true}} | column filters with or=(...) and and=(...) groups, for example or=(age.lt.18,and(age.gte.65,active.is.true)) |
      | per_page  | 1000               | limit                                                                                                        |
      | page      | 1                  | limit and offset, where offset = (page - 1) * limit                                                          |
      | cache     | 0                  | nothing. PostgREST has no cache parameter, remove it                                                         |

  @api @critical @negative
  Scenario: [325.3] Refuse the X-Crud-Dialect: nestjsx header on a Python service with a 400
    When I GET "/api/projects" with the header "X-Crud-Dialect: nestjsx"
    Then the response status is 400
    And the error says "X-Crud-Dialect 'nestjsx' is not accepted here. This route accepts the postgrest query syntax only."

  @api @regression @negative
  Scenario: [325.4] Refuse a nestjsx join parameter on a Python read by id with a 400
    When I GET "/api/projects/1?join=organization"
    Then the response status is 400
    And the error names the parameter "join" and says "PostgREST"

  @api @regression @edge-case
  Scenario Outline: [325.5] Refuse a nestjsx parameter sent as an array to a Python service with a 400
    When I GET "/api/projects?<query>"
    Then the response status is 400
    And the error names the parameter "<parameter>" and says "PostgREST"

    Examples:
      | query                                                   | parameter |
      | filter[]=id\|\|$notnull                                   | filter    |
      | filter[]=eq.1                                           | filter    |
      | filter=id\|\|$notnull&filter=title\|\|$eq\|\|Alpha         | filter    |
      | or=(title.eq.Alpha,title.eq.Beta)&or=title\|\|$eq\|\|Alpha | or        |
      | or=title\|\|$eq\|\|Alpha&or=(title.eq.Alpha,title.eq.Beta) | or        |

  @api @critical @security
  Scenario: [325.6] Refuse a nestjsx filter from a signed-in caller on a tenant-scoped Python route with a 400
    Given I am signed in as a member of organization 1 and send no API key
    When I GET "/api/projects?filter=organizationId||$eq||2"
    Then the response status is 400
    And the response body holds no project row
    And the error names the parameter "filter" and says "PostgREST"

  @api @regression @positive
  Scenario: [325.7] Return a bare JSON array from a Python list with no query parameters
    When I GET "/api/projects"
    Then the response status is 200
    And the response body is a JSON array of 3 rows
    And the response body has no "data", "count", "total", "page" or "pageCount" key
    And no file the Python generator writes contains "PaginatedResult" or "pageCount"

  @api @regression @positive
  Scenario: [325.8] Declare a filter per column and no nestjsx parameter in the Python MCP list tool
    When I list the tools on "/mcp/internal" with the service API key
    Then the "list_projects" tool's input schema has the properties "select", "order", "limit", "offset", "or", "and", "id", "title" and "organizationId"
    And it has none of the properties "filter", "join", "sort", "s", "fields", "page", "per_page" and "cache", since "Project" has no column with one of those names
    And each property is declared once
    And the tool's description contains "op.value" and does not contain "filter, sort, join"

  @api @regression @negative
  Scenario: [325.9] Refuse the X-Crud-Dialect: nestjsx header on a Python read by id with a 400
    When I GET "/api/projects/1" with the header "X-Crud-Dialect: nestjsx"
    Then the response status is 400
    And the error says "X-Crud-Dialect 'nestjsx' is not accepted here. This route accepts the postgrest query syntax only."

  @api @regression @edge-case
  Scenario Outline: [325.10] Accept the PostgREST form of a name that nestjsx also uses
    Given the "Project" entity also has an integer column "page", and project "Beta" in organization 1 has page 2
    When I GET "/api/projects?<query>" with the header "<header>"
    Then the response status is 200
    And the response body is a JSON array of <count> rows

    Examples:
      | query                                                 | header                     | count |
      | or=(title.eq.Alpha,title.eq.Beta)&organizationId=eq.1 | Accept: application/json   | 2     |
      | page=eq.2                                             | Accept: application/json   | 1     |
      | title=eq.Alpha                                        | X-Crud-Dialect:  PostgREST | 2     |

  @api @regression @negative
  Scenario: [325.11] Give no switch back to nestjsx for Python through query.dialects
    Given the .apsorc sets "query": { "dialects": ["nestjsx", "postgrest"] } and "language": "python"
    When I run "apso generate --language python" and GET "/api/projects?filter=title||$eq||Alpha"
    Then the response status is 400
    And the generated "app/utils/query.py" contains no "parse_nestjsx_params" and no "detect_dialect"

  @e2e @critical @security
  Scenario: [325.12] Run the nestjsx refusal checks of apso test access on a Python project
    Given a Python project generated from a .apsorc with a tenant-scoped entity and an auth block
    And DATABASE_URL points at an empty Postgres database
    When I run "apso test access --verbose"
    Then the command exits 0
    And the output has a passing "[R7]" check for each of fields, filter, or, join, sort, s, per_page, page and cache "is refused with a 400 that names it"
    And the output has a passing "[R7]" check "a nestjsx parameter from a signed-in caller is refused with a 400"

  @api @critical @security
  Scenario: [325.13] Refuse a nestjsx join with a 400 from a signed-in caller who may read projects but not the joined relation
    Given I am signed in as a member of organization 1 whose role may read "Project" and may not read "Organization", and send no API key
    When I GET "/api/projects?join=organization"
    Then the response status is 400
    And the error names the parameter "join" and says "PostgREST"

@issue-317
Feature: Generate a guarded GraphQL API for Python services
  As a developer who sets "apiType": "graphql" on a Python service
  I want a GraphQL query and mutations for every entity, with the same guards as the REST routes
  So that GraphQL callers get the same auth, permission and tenant checks as REST callers

  @api @smoke @positive
  Scenario: [317.1] Generate a Python GraphQL service with a query and mutations for every entity
    Given a version 2 .apsorc with language "python", apiType "graphql" and entities "Organization" and "Project"
    And "Project" sets "scopeBy" to "organizationId" and has an enum field "status" and a json field "meta"
    When I run "apso generate --skip-format"
    Then the file "app/autogen/graphql_api.py" exists
    And it defines the query fields "organization", "organizations", "project" and "projects"
    And it defines the mutations "createOrganization", "updateOrganization", "deleteOrganization", "createProject", "updateProject" and "deleteProject"
    And "app/autogen/__init__.py" includes graphql_router on autogen_router with the prefix "/graphql"
    And after the project dependencies are installed, "python -c 'from app.autogen.graphql_api import schema; print(schema.as_str())'" exits 0

  @api @regression @positive
  Scenario: [317.2] Validation of a Python GraphQL config gives no warning
    Given a Python GeneratorConfig with apiType "graphql" and one entity "Project"
    When PythonGenerator.validateConfig runs on it
    Then the result is valid
    And the result has no warnings

  @e2e @critical @positive
  Scenario: [317.3] A signed-in caller reads an entity through a GraphQL query
    Given a Python GraphQL service generated from the auth smoke schema is running on Postgres
    And a user of organization 1 created the project "Roadmap" through the createProject mutation
    When that user POSTs to "/api/graphql" the query "projects { id title organizationId createdAt }" with a valid bearer token
    Then the response status is 200
    And the response has no "errors"
    And "data.projects" contains the project "Roadmap" with organizationId 1

  @e2e @critical @security
  Scenario: [317.4] A GraphQL query with no credentials is refused
    Given a Python GraphQL service generated from the auth smoke schema is running on Postgres
    When I POST to "/api/graphql" the query "projects { id }" with no x-api-key header and no Authorization header
    Then the response status is 401
    And the response body has no "data" field

  @e2e @critical @security
  Scenario: [317.5] A caller cannot read or change another tenant's rows through a scopeBy entity
    Given a Python GraphQL service generated from the auth smoke schema is running on Postgres
    And a user of organization 1 created the project "Roadmap"
    When a user of organization 2 POSTs the query "project(id: <Roadmap id>) { id }"
    Then the response status is 200
    And "data.project" is null
    When the user of organization 2 POSTs the query "projects { id }"
    Then "data.projects" does not contain the id of "Roadmap"
    When the user of organization 2 POSTs the mutation "updateProject(id: <Roadmap id>, input: { title: \"Taken\" }) { id }"
    Then "errors[0].extensions.code" is "NOT_FOUND"
    When the user of organization 2 POSTs the mutation "deleteProject(id: <Roadmap id>)"
    Then "errors[0].extensions.code" is "NOT_FOUND"
    And the project "Roadmap" still has the title "Roadmap" for the user of organization 1

  @e2e @critical @security
  Scenario: [317.6] A mutation keeps the caller's tenant whatever the input says
    Given a Python GraphQL service generated from the auth smoke schema is running on Postgres
    When a user of organization 1 POSTs the mutation "createProject(input: { title: \"Spoof\", organizationId: 2 }) { id organizationId }"
    Then the response status is 200
    And "data.createProject.organizationId" is 1
    When the same user POSTs the mutation "updateProject(id: <Spoof id>, input: { organizationId: 2 }) { organizationId }"
    Then "data.updateProject.organizationId" is 1

  @e2e @critical @negative
  Scenario: [317.7] A caller without the required role cannot run a GraphQL mutation
    Given a Python GraphQL service generated from the auth smoke schema is running on Postgres
    And the "Invoice" entity sets "permissions" with "create" for the roles "owner" and "admin"
    When a user with the role "member" POSTs the mutation "createInvoice(input: { number: \"INV-1\" }) { id }"
    Then the response status is 200
    And "data.createInvoice" is null
    And "errors[0].extensions.code" is "FORBIDDEN"
    And "errors[0].message" starts with "Missing permission"
    And no Invoice row has the number "INV-1"
    When a user with the role "admin" sends the same mutation
    Then "data.createInvoice.id" is set

  @api @critical @security
  Scenario: [317.8] GraphQL object types expose columns and foreign key ids only
    Given a Python GraphQL config where "Task" has a ManyToOne relationship to "Project"
    When PythonGenerator generates the index module with apiType "graphql"
    Then the type "Task" in "graphql_api.py" has the field "projectId"
    And the type "Task" has no field "project"
    And the type "Project" has no field "tasks"

  @api @critical @security
  Scenario: [317.9] Auth entities are not in the GraphQL schema
    Given a Python GraphQL config with an auth block whose provider is "better-auth" and the auth entities "User" and "Session"
    When PythonGenerator generates the index module with apiType "graphql"
    Then "graphql_api.py" defines no query field and no mutation for "User" or "Session"

  @api @regression @edge-case
  Scenario: [317.10] An entity with a composite key takes one argument per key column
    Given a Python GraphQL config where "Membership" has the composite key "orgId" and "userId"
    When PythonGenerator generates the index module with apiType "graphql"
    Then the query field "membership" takes the arguments "orgId" and "userId"
    And the mutations "updateMembership" and "deleteMembership" take the arguments "orgId" and "userId"

  @api @regression @positive
  Scenario: [317.11] Generating with apiType graphql adds the GraphQL library to pyproject.toml once
    Given a Python project whose pyproject.toml has no strawberry-graphql dependency
    When I run "apso generate --skip-format" two times with apiType "graphql"
    Then pyproject.toml lists the requirement "strawberry-graphql[fastapi]>=0.243.0,<1" exactly one time
    And the output of the first run contains "Added strawberry-graphql"

  @api @regression @positive
  Scenario: [317.12] REST generation output is unchanged
    Given a Python GeneratorConfig with apiType "rest" and the entities of the python.test.ts fixtures
    When PythonGenerator generates all files
    Then no file "graphql_api.py" is generated
    And every generated file except "permissions.py" equals the output of the CLI before this change for the same config
    And pyproject.toml gets no strawberry-graphql dependency
    And the permission cases of "node scripts/auth-smoke.mjs python" pass with apiType "rest"

  @e2e @critical @security
  Scenario Outline: [317.13] Each GraphQL operation is held to its entity's permission rule
    Given a Python GraphQL service generated from the auth smoke schema is running on Postgres
    And the "Invoice" entity sets "permissions" with "<op>" for the roles "owner" and "admin"
    When a user with the role "member" POSTs the GraphQL operation "<operation>"
    Then "errors[0].extensions.code" is "FORBIDDEN"
    When a caller with a valid x-api-key header sends the same operation
    Then the response has no "errors"

    Examples:
      | op     | operation                                                   |
      | read   | invoices { id }                                             |
      | update | updateInvoice(id: <invoice id>, input: { number: "X" }) { id } |
      | delete | deleteInvoice(id: <invoice id>)                             |

  @e2e @critical @security
  Scenario: [317.14] A write cannot name a parent row in another tenant through a nested scopeBy
    Given a Python GraphQL service generated from the auth smoke schema is running on Postgres
    And "Task" sets "scopeBy" to "project.organizationId"
    And a user of organization 2 created a project with the id <their project id>
    When a user of organization 1 POSTs the mutation "createTask(input: { title: \"T\", projectId: <their project id> }) { id }"
    Then "errors[0].extensions.code" is "FORBIDDEN"
    And no Task row has the title "T"

  @e2e @regression @edge-case
  Scenario: [317.15] Two root fields in one query read through one request without a session error
    Given a Python GraphQL service generated from the auth smoke schema is running on Postgres
    When a user of organization 1 POSTs the query "a: projects { id } b: projects(limit: 1, offset: 1) { id } notes { id }"
    Then the response status is 200
    And the response has no "errors"
    And "data.b" has at most 1 row

  @api @regression @edge-case
  Scenario: [317.16] An update mutation passes on only the fields the input sets
    Given a Python GraphQL config where "Project" has the fields "title" and the nullable "note"
    When PythonGenerator generates the index module with apiType "graphql"
    Then every field of "ProjectUpdateInput" in "graphql_api.py" defaults to "strawberry.UNSET"
    And the "updateProject" resolver builds "ProjectUpdate" only from the input fields that are not "strawberry.UNSET"
    And an input field set to null reaches "ProjectUpdate" as None

  @api @regression @negative
  Scenario: [317.17] An invalid input or list argument is refused as BAD_REQUEST
    Given a Python GraphQL service generated from the auth smoke schema is running on Postgres
    When a user of organization 1 POSTs the query "projects(limit: -1) { id }"
    Then "errors[0].extensions.code" is "BAD_REQUEST"
    When that user POSTs a createProject mutation whose input fails the Pydantic ProjectCreate validation
    Then "errors[0].extensions.code" is "BAD_REQUEST"
    And no Project row is created

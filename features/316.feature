@issue-316
Feature: Generate a guarded GraphQL API for TypeScript services
  As a developer who sets "apiType": "graphql" on a TypeScript service
  I want a GraphQL query and mutations for every entity, with the same guards as the REST routes
  So that GraphQL callers get the same auth, permission and tenant checks as REST callers

  @api @smoke @positive
  Scenario: [316.1] Generate a TypeScript GraphQL service with a query and mutations for every entity
    Given a version 2 .apsorc with language "typescript", apiType "graphql" and entities "Organization" and "Project"
    And "Project" sets "scopeBy" to "organizationId" and has an enum field "status" and a json field "meta"
    When I run "apso generate --skip-format"
    Then the file "src/autogen/Project/Project.module.ts" imports "NestjsQueryGraphQLModule" from "@ptc-org/nestjs-query-graphql"
    And the file "src/autogen/Project/dtos/Project.dto.ts" declares the class "ProjectDTO" with the decorator "@ObjectType()"
    And the file "src/autogen/index.ts" lists "GuardsModule"
    And after "npm ci" in the project, "./node_modules/.bin/tsc --noEmit" exits 0
    And the GraphQL schema of the started service defines the query fields "organization", "organizations", "project" and "projects"
    And it defines the mutations "createOneOrganization", "updateOneOrganization", "deleteOneOrganization", "createOneProject", "updateOneProject" and "deleteOneProject"
    And it defines no mutation whose name starts with "createMany", "updateMany" or "deleteMany"
    And no file "src/autogen/Project/Project.controller.ts" exists

  @api @regression @positive
  Scenario: [316.2] Validation of a TypeScript GraphQL config gives no error
    Given a TypeScript GeneratorConfig with apiType "graphql" and one entity "Project"
    When TypeScriptGenerator.validateConfig runs on it
    Then the result is valid
    And "apso schema validate" on a version 2 .apsorc with apiType "Graphql" and language "typescript" reports no GraphQL error

  @e2e @critical @positive
  Scenario: [316.3] A signed-in caller reads an entity through a GraphQL query
    Given a TypeScript GraphQL service generated from the auth smoke schema is running on Postgres
    And a user of organization 1 created the project "Roadmap" through the createOneProject mutation
    When that user POSTs to "/graphql" the query "projects { edges { node { id title organizationId } } }" with a valid bearer token
    Then the response status is 200
    And the response has no "errors"
    And "data.projects.edges" contains the project "Roadmap" with organizationId 1

  @e2e @critical @security
  Scenario: [316.4] A GraphQL query with no credentials is refused
    Given a TypeScript GraphQL service generated from the auth smoke schema is running on Postgres
    When I POST to "/graphql" the query "projects { edges { node { id } } }" with no x-api-key header and no Authorization header
    Then "errors[0].extensions.code" is "UNAUTHENTICATED"
    And the response field "data" is null
    When I POST the same query with the x-api-key header "wrong-key"
    Then "errors[0].extensions.code" is "UNAUTHENTICATED"
    And the response field "data" is null
    When I POST the same query with an expired bearer token
    Then "errors[0].extensions.code" is "UNAUTHENTICATED"
    And the response field "data" is null

  @e2e @critical @security
  Scenario: [316.5] A caller cannot read or change another tenant's rows through a scopeBy entity
    Given a TypeScript GraphQL service generated from the auth smoke schema is running on Postgres
    And a user of organization 1 created the project "Roadmap"
    When a user of organization 2 POSTs the query "project(id: <Roadmap id>) { id }"
    Then "errors[0].extensions.code" is "FORBIDDEN"
    And "data.project" is null
    When the user of organization 2 POSTs the query "projects { edges { node { id } } }"
    Then "data.projects.edges" does not contain the id of "Roadmap"
    When the user of organization 2 POSTs the query "projects(filter: { organizationId: { eq: 1 } }) { edges { node { id } } }"
    Then "data.projects.edges" is empty
    When the user of organization 2 POSTs the mutation "updateOneProject(input: { id: <Roadmap id>, update: { title: \"Taken\" } }) { id }"
    Then "errors[0].extensions.code" is "FORBIDDEN"
    When the user of organization 2 POSTs the mutation "deleteOneProject(input: { id: <Roadmap id> }) { id }"
    Then "errors[0].extensions.code" is "FORBIDDEN"
    And the project "Roadmap" still has the title "Roadmap" for the user of organization 1

  @e2e @critical @security
  Scenario: [316.6] A mutation keeps the caller's tenant whatever the input says
    Given a TypeScript GraphQL service generated from the auth smoke schema is running on Postgres
    When a user of organization 1 POSTs the mutation "createOneProject(input: { project: { title: \"Spoof\", organizationId: 2 } }) { id organizationId }"
    Then the response has no "errors"
    And "data.createOneProject.organizationId" is 1
    When the same user POSTs the mutation "updateOneProject(input: { id: <Spoof id>, update: { organizationId: 2 } }) { organizationId }"
    Then "data.updateOneProject.organizationId" is 1

  @e2e @critical @negative
  Scenario: [316.7] A caller without the required role cannot run a GraphQL mutation
    Given a TypeScript GraphQL service generated from the auth smoke schema is running on Postgres
    And the "Invoice" entity sets "permissions" with "create" for the roles "owner" and "admin"
    When a user with the role "member" POSTs the mutation "createOneInvoice(input: { invoice: { number: \"INV-1\" } }) { id }"
    Then "errors[0].extensions.code" is "FORBIDDEN"
    And "errors[0].message" starts with "Missing permission"
    And no Invoice row has the number "INV-1"
    When a user with the role "admin" sends the same mutation
    Then "data.createOneInvoice.id" is set
    When a caller with a valid x-api-key header sends the same mutation with the number "INV-2"
    Then the response has no "errors"

  @e2e @critical @security
  Scenario: [316.8] A write cannot name a parent row in another tenant through a nested scopeBy
    Given a TypeScript GraphQL service generated from the auth smoke schema is running on Postgres
    And "Task" sets "scopeBy" to "project.organizationId"
    And a user of organization 2 created a project with the id <their project id>
    When a user of organization 1 POSTs the mutation "createOneTask(input: { task: { title: \"T\", projectId: <their project id> } }) { id }"
    Then "errors[0].extensions.code" is "FORBIDDEN"
    And no Task row has the title "T"
    Given a user of organization 1 created the task "Mine" under a project of organization 1
    When that user POSTs the mutation "updateOneTask(input: { id: <Mine id>, update: { projectId: <their project id> } }) { id }"
    Then "errors[0].extensions.code" is "FORBIDDEN"
    And the task "Mine" keeps its projectId
    When a user of organization 2 POSTs the query "tasks { edges { node { id } } }"
    Then "data.tasks.edges" does not contain the id of "Mine"

  @api @critical @security
  Scenario: [316.9] Auth entities are not in the GraphQL schema
    Given a TypeScript GraphQL config with an auth block whose provider is "better-auth" and the auth entities "User" and "Session"
    When TypeScriptGenerator generates the index module with apiType "graphql"
    Then "src/autogen/index.ts" lists no module for "User" or "Session"
    And the started service defines no query field and no mutation for "User" or "Session"

  @api @critical @security
  Scenario: [316.10] GraphQL object types expose columns and foreign key ids only
    Given a TypeScript GraphQL config where "Task" has a ManyToOne relationship to "Project"
    When TypeScriptGenerator generates the DTOs with apiType "graphql"
    Then the class "TaskDTO" has the field "projectId"
    And "TaskDTO" has no "@Relation" or "@UnPagedRelation" decorator
    And "ProjectDTO" has no field "tasks"

  @api @regression @negative
  Scenario: [316.11] apiType Graphql with apsorc version 1 fails validation
    Given a version 1 .apsorc with apiType "Graphql"
    When the .apsorc is parsed
    Then it throws an error that contains "Graphql is not supported for apsorc version 1"

  @api @regression @positive
  Scenario: [316.12] REST generation output is unchanged
    Given a TypeScript GeneratorConfig with apiType "rest" and the entities of the typescript.test.ts fixtures
    When TypeScriptGenerator generates all files
    Then no file imports "@ptc-org/nestjs-query-graphql"
    And every generated file outside "guards/" equals the output of the CLI before this change for the same config
    And the cases of "node scripts/auth-smoke.mjs typescript" pass with apiType "rest"

  @e2e @critical @security
  Scenario Outline: [316.13] Each GraphQL operation is held to its entity's permission rule
    Given a TypeScript GraphQL service generated from the auth smoke schema is running on Postgres
    And the "Invoice" entity sets "permissions" with "<op>" for the roles "owner" and "admin"
    When a user with the role "member" POSTs the GraphQL operation "<operation>"
    Then "errors[0].extensions.code" is "FORBIDDEN"
    When a caller with a valid x-api-key header sends the same operation
    Then the response has no "errors"

    Examples:
      | op     | operation                                                                     |
      | read   | invoices { edges { node { id } } }                                            |
      | update | updateOneInvoice(input: { id: <invoice id>, update: { number: "X" } }) { id } |
      | delete | deleteOneInvoice(input: { id: <invoice id> }) { id }                          |

  @e2e @regression @edge-case
  Scenario: [316.14] Root fields in one request keep their own scope and filter
    Given a TypeScript GraphQL service generated from the auth smoke schema is running on Postgres
    And a user of organization 1 created the projects "Roadmap" and "Backlog"
    When that user POSTs the query "a: projects { edges { node { id } } } b: projects(filter: { title: { eq: \"Backlog\" } }) { edges { node { id } } } c: invoices { edges { node { id } } }"
    Then the response has no "errors"
    And "data.a.edges" has 2 rows
    And "data.b.edges" has 1 row

  @api @regression @edge-case
  Scenario: [316.15] An entity with a uuid primary key gets an ID field of type String
    Given a TypeScript GraphQL config where "Project" sets "primaryKeyType" to "uuid" and "Task" has a ManyToOne relationship to "Project"
    When TypeScriptGenerator generates the DTOs with apiType "graphql"
    Then "ProjectDTO" declares "id" with "@IDField(() => ID)" and the type "string"
    And "TaskDTO" declares "projectId" with the type "string"
    And after "npm ci" in the project, "./node_modules/.bin/tsc --noEmit" exits 0

  @api @regression @negative
  Scenario: [316.16] A GraphQL config with only auth entities fails validation
    Given a TypeScript GeneratorConfig with apiType "graphql", an auth block whose provider is "better-auth" and only the auth entities
    When TypeScriptGenerator.validateConfig runs on it
    Then the result is not valid
    And the errors contain "apiType graphql needs at least one entity that is not an auth entity"

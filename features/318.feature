@issue-318
Feature: Guarded GraphQL service for Go
  As a developer who generates a Go service with apiType "Graphql"
  I want a GraphQL endpoint with a query and mutations for every entity
  So that GraphQL callers meet the same sign-in, permission and tenant checks as REST callers

  @api @smoke @positive
  Scenario: [318.1] Generate a Go GraphQL service with a query and mutations for every entity
    Given an .apsorc with apiType "Graphql", auth provider "jwt" and the entities "Organization" and "Project"
    When the Go generator writes the service
    Then the output has the file "gqlapi/schema.go"
    And "gqlapi/schema.go" defines the queries "organizations", "organization", "projects" and "project"
    And "gqlapi/schema.go" defines the mutations "createProject", "updateProject" and "deleteProject"
    And "gqlapi/schema.go" defines the mutations "createOrganization", "updateOrganization" and "deleteOrganization"
    And "routes/routes.go" registers POST "/graphql" after "r.Use(middleware.AuthMiddleware(db))"

  @api @critical @positive
  Scenario: [318.2] Generated resolvers call the existing services and the shared access check
    Given an .apsorc with apiType "Graphql", auth provider "jwt" and "Project" with scopeBy "organizationId"
    And "Project" has permissions {"delete": ["owner"]}
    When the Go generator writes the service
    Then each resolver in "gqlapi/schema.go" calls "middleware.Authorize(p.Context, db" with its route and operation
    And the "deleteProject" resolver calls it with the route "projects" and the operation "delete"
    And the "deleteProject" resolver calls "projectService.Delete(p.Context"
    And "gqlapi/schema.go" does not contain "db.Where" or "db.Table"
    And "PermissionMiddleware" in "middleware/permission.go" decides through the same rule function as "middleware.Authorize"

  @api @critical @security
  Scenario: [318.3] Generated GraphQL types expose no relation fields
    Given an .apsorc with apiType "Graphql" and a ManyToOne relationship from "Project" to "Organization"
    When the Go generator writes the service
    Then the "Project" GraphQL type has the field "organizationId"
    And the "Project" GraphQL type has no field "organization"
    And the "Organization" GraphQL type has no field "projects"

  @api @regression @negative
  Scenario: [318.4] Go generation with apiType graphql gives no limited-support warning
    Given an .apsorc with apiType "graphql" and the entity "Organization"
    When validateConfig runs for the Go generator
    Then no warning contains "GraphQL support for Go is limited"
    And the errors list is empty

  @api @regression @positive
  Scenario: [318.5] REST generation output is unchanged
    Given an .apsorc with apiType "Rest" and the entities "Organization" and "Project"
    When the Go generator writes the service
    Then the output has no file under "gqlapi/"
    And "routes/routes.go" does not contain "graphql"
    And every generated file matches the file from origin/main for the same .apsorc, except "middleware/auth.go" and "middleware/permission.go"

  @e2e @regression @positive
  Scenario: [318.6] The generated Go GraphQL service compiles with go build
    Given a Go project generated with apiType "Graphql" from the auth-smoke schema
    When I run "go mod tidy" and then "go build ./..."
    Then each command exits with code 0
    And "go.mod" requires "github.com/graphql-go/graphql"

  @e2e @critical @positive
  Scenario: [318.7] A signed-in caller reads an entity through a GraphQL query
    Given a Go GraphQL service from the auth-smoke schema is running on Postgres
    And a Project "Alpha" exists in organization 1
    When I POST "/api/graphql" with query "{ projects { id title } }" as an owner of organization 1
    Then the response status is 200
    And "data.projects" has a row with title "Alpha"
    And the response has no "errors"

  @e2e @critical @security
  Scenario: [318.8] A GraphQL query with no credentials is refused
    Given a Go GraphQL service from the auth-smoke schema is running on Postgres
    When I POST "/api/graphql" with query "{ projects { id } }" and no Authorization header
    Then the response status is 401
    And the response has no "data"
    When I POST "/api/graphql" with the same query and a wrong API key
    Then the response status is 401

  @e2e @critical @security
  Scenario: [318.9] A caller without the required role cannot run a mutation
    Given a Go GraphQL service from the auth-smoke schema is running on Postgres
    And an Invoice exists in organization 1
    When I POST "/api/graphql" with mutation "deleteInvoice" for that Invoice as a member of organization 1
    Then "errors[0].message" starts with "Missing permission"
    And "data" is not null
    And "data.deleteInvoice" is null
    And the Invoice still exists

  @e2e @critical @security
  Scenario: [318.10] A caller cannot read another tenant's rows through a scopeBy entity
    Given a Go GraphQL service from the auth-smoke schema is running on Postgres
    And a Project "Alpha" exists in organization 1
    When I POST "/api/graphql" with query "{ projects { id title } }" as an owner of organization 2
    Then "data.projects" has no row with title "Alpha"
    And a "project" query for the id of "Alpha" as an owner of organization 2 returns "errors[0].message" ending with "not found"

  @e2e @critical @security
  Scenario: [318.11] A GraphQL create puts the row in the caller's tenant
    Given a Go GraphQL service from the auth-smoke schema is running on Postgres
    When I POST "/api/graphql" with mutation "createNote(input: {body: \"x\", orgId: 1})" as an owner of organization 2
    Then "data.createNote.orgId" is 2

  @e2e @critical @security
  Scenario: [318.12] A signed-in user cannot read an auth entity through GraphQL
    Given a Go GraphQL service with the "better-auth" provider is running on Postgres
    When I POST "/api/graphql" with query "{ sessions { id } }" as a signed-in user
    Then "errors[0].message" is "Forbidden"
    And "data.sessions" is null
    When I send the same query with a valid API key
    Then the response has no "errors"

  @api @regression @edge-case
  Scenario: [318.13] An entity with http false has no GraphQL operations
    Given an .apsorc with apiType "Graphql" and the entity "AuditLog" with http false
    When the Go generator writes the service
    Then "gqlapi/schema.go" does not contain "auditLogs" or "createAuditLog"

  @api @regression @edge-case
  Scenario: [318.14] An entity whose plural is its singular gets distinct operation names
    Given an .apsorc with apiType "Graphql" and the entity "Species"
    When the Go generator writes the service
    Then "gqlapi/schema.go" defines the query "speciesList" for the list
    And "gqlapi/schema.go" defines the query "species" for one row

  @e2e @regression @edge-case
  Scenario: [318.15] A Go GraphQL service with no auth block and no permissions compiles
    Given a Go project generated with apiType "Graphql" from an .apsorc with no auth block and no permissions
    When I run "go mod tidy" and then "go build ./..."
    Then each command exits with code 0

  @e2e @critical @security
  Scenario: [318.16] A caller cannot change or delete another tenant's row through GraphQL
    Given a Go GraphQL service from the auth-smoke schema is running on Postgres
    And a Project "Alpha" exists in organization 1
    When I POST "/api/graphql" with mutation "updateProject" for "Alpha" with title "Beta" as an owner of organization 2
    Then "errors[0].message" ends with "not found"
    When I POST "/api/graphql" with mutation "deleteProject" for "Alpha" as an owner of organization 2
    Then "errors[0].message" ends with "not found"
    And the Project "Alpha" still exists with title "Alpha"

  @e2e @critical @security
  Scenario: [318.17] A user token with no tenant is refused on a scopeBy entity
    Given a Go GraphQL service from the auth-smoke schema is running on Postgres
    When I POST "/api/graphql" with query "{ projects { id } }" as a user with no tenant claim
    Then "errors[0].message" is "no tenant in the auth context"
    And "data.projects" is null

  @e2e @critical @negative
  Scenario: [318.18] A malformed request or key is refused before a service call
    Given a Go GraphQL service from the auth-smoke schema is running on Postgres
    When I POST "/api/graphql" with the body "not json" as an owner of organization 1
    Then the response status is 400
    When I POST "/api/graphql" with query "{ project(id: \"1 OR 1=1\") { id } }" as an owner of organization 1
    Then "errors[0].message" contains "id"
    And "data.project" is null

  @e2e @critical @negative
  Scenario: [318.19] A create without a required field is refused
    Given a Go GraphQL service from the auth-smoke schema is running on Postgres
    When I POST "/api/graphql" with mutation "createProject" with no title as an owner of organization 1
    Then the response has "errors"
    And no Project row was added

  @e2e @regression @positive
  Scenario: [318.20] Variables and a successful delete work
    Given a Go GraphQL service from the auth-smoke schema is running on Postgres
    And a Project "Alpha" exists in organization 1
    When I POST "/api/graphql" with mutation "deleteProject(id: $id)" and variables {"id": "<id of Alpha>"} as an owner of organization 1
    Then "data.deleteProject" is true
    And the Project "Alpha" no longer exists

  @e2e @regression @edge-case
  Scenario: [318.21] A request with more than 20 root fields is refused before a service call
    Given a Go GraphQL service from the auth-smoke schema is running on Postgres
    When I POST "/api/graphql" with 21 aliased "projects" fields as an owner of organization 1
    Then the response status is 400
    And "errors[0].message" contains "at most 20 root fields"
  @e2e @critical @negative
  Scenario: [318.22] A body with data after the JSON object is refused before a service call
    Given a Go GraphQL service from the auth-smoke schema is running on Postgres
    And a Project "Alpha" exists in organization 1
    When I POST "/api/graphql" with a valid "deleteProject" mutation for "Alpha" followed by the text "garbage" as an owner of organization 1
    Then the response status is 400
    And the Project "Alpha" still exists

  @e2e @regression @edge-case
  Scenario: [318.23] The root field limit counts only the operation that runs, with its fragments
    Given a Go GraphQL service from the auth-smoke schema is running on Postgres
    When I POST "/api/graphql" with two named operations of 11 root fields each and operationName "A" as an owner of organization 1
    Then the response status is 200
    And the response has no "errors"
    When I POST "/api/graphql" with one operation of 21 root fields in a named fragment and an inline fragment as an owner of organization 1
    Then the response status is 400
    And "errors[0].message" contains "at most 20 root fields"

  @api @regression @edge-case
  Scenario: [318.24] apso schema validate and apso generate agree when top-level http is false
    Given an .apsorc with language "go", apiType "Graphql", top-level http false and the entities "Specie" and "Species"
    When accessRuleErrors runs on the parsed .apsorc
    Then the errors list has the same entries as validateConfig for the generate configuration
    And no error names a GraphQL name collision

  @api @regression @edge-case
  Scenario: [318.25] The name check reserves no update input for an entity with no update mutation
    Given an .apsorc with apiType "Graphql", the entity "Signal" with no fields and the entity "SignalUpdateInput" with the text field "note"
    When validateConfig runs for the Go generator
    Then the errors list has no entry that contains "SignalUpdateInput"
    And "gqlapi/schema.go" defines the mutation "createSignal" with no argument
    And "gqlapi/schema.go" does not define "SignalCreateInput"
  @e2e @regression @edge-case
  Scenario: [318.26] A Go GraphQL service with no exposed entity has no GraphQL route
    Given an .apsorc with language "go", apiType "Graphql" and top-level http false
    When I run "apso generate --language go"
    Then the output has no file under "gqlapi/"
    And a warning contains "GraphQL has no entity to serve"
    And "go build ./..." exits with code 0

  @api @regression @negative
  Scenario: [318.27] An entity name that gives a reserved GraphQL type name is refused
    Given an .apsorc with apiType "Graphql" and the entity "Query"
    When validateConfig runs for the Go generator
    Then the errors list has an entry that contains "Query"
    And the Go generator writes no file

  @e2e @critical @security
  Scenario: [318.28] A database grant allows a GraphQL mutation only in its own tenant
    Given a Go GraphQL service from the auth-smoke schema is running on Postgres
    And an owner of organization 1 grants members the permission "invoice:delete"
    And an Invoice exists in organization 1
    When I POST "/api/graphql" with mutation "deleteInvoice" for that Invoice as a member of organization 2
    Then "errors[0].message" starts with "Missing permission"
    When I POST "/api/graphql" with mutation "deleteInvoice" for that Invoice as a member of organization 1
    Then "data.deleteInvoice" is true

@issue-382
Feature: Tenant scoped read repositories for TypeScript extensions
  As a developer extending a generated TypeScript service
  I want injectable repositories that apply the caller's tenant scope
  So that extension reads preserve tenant isolation

  @api @critical @positive
  Scenario: [382.1] Find rows in the caller's tenant
    Given Project scopes organizationId to request.auth.organizationId
    And tenant "A" owns project "a1"
    And tenant "B" owns project "b1"
    When a caller from tenant "A" calls the generated Project scoped repository find
    Then the returned project IDs are ["a1"]

  @api @critical @positive
  Scenario: [382.2] Count rows in the caller's tenant
    Given tenant "A" owns 1 project
    And tenant "B" owns 2 projects
    When a caller from tenant "A" calls the generated Project scoped repository count
    Then the returned count is 1

  @api @critical @security
  Scenario: [382.3] Refuse another tenant's row through findOne
    Given tenant "B" owns project "b1"
    When a caller from tenant "A" calls the generated Project scoped repository findOne for ID "b1"
    Then the returned project is null

  @api @critical @negative
  Scenario: [382.4] Reject reads without request context
    Given no request context exists
    When each generated Project scoped repository read method is called
    Then each call throws before the underlying repository reads

  @api @critical @negative
  Scenario: [382.5] Reject reads without a tenant
    Given the request has an authenticated caller without organizationId or workspaceId
    And the caller has no bypass role or serviceId
    When each generated Project scoped repository read method is called
    Then each call throws before the underlying repository reads

  @api @regression @positive
  Scenario: [382.6] Return the underlying repository through unscoped
    Given tenant "A" owns project "a1"
    And tenant "B" owns project "b1"
    When an extension calls the generated Project scoped repository unscoped method
    Then the result is the underlying TypeORM repository
    And its find method returns project IDs ["a1", "b1"]
    And the unscoped method returns the same repository with no request context

  @api @regression @edge-case
  Scenario: [382.7] Allow a service caller without a tenant
    Given request.auth.serviceId is "service-1"
    And request.auth has no organizationId or workspaceId
    When the service caller uses each generated Project scoped repository read method
    Then each result includes matching rows from both tenants

  @api @regression @edge-case
  Scenario: [382.8] Allow an explicit bypass role without a tenant
    Given Project bypassRoles contains "admin"
    And request.auth.roles contains "admin"
    And request.auth has no organizationId or workspaceId
    When the caller uses each generated Project scoped repository read method
    Then each result includes matching rows from both tenants

  @e2e @critical @positive
  Scenario: [382.9] Inject a generated provider into an extension
    Given a generated service has scoped Project and unscoped Country entities
    And an extension imports GuardsModule
    And the extension injects the exported Project scoped repository provider
    When an authenticated caller from tenant "A" calls the extension read route
    Then the route returns only tenant "A" projects
    And no scoped Country provider is generated

  @api @critical @negative
  Scenario: [382.10] Exclude write methods from the generated provider
    When generateGuards renders the Project scoped repository
    Then its public interface exposes find, findOne, count and unscoped
    And save, update and delete are absent from its interface and runtime object

  @api @critical @security
  Scenario: [382.11] Preserve scope across caller supplied OR filters
    Given tenant "A" owns project "a1" titled "alpha"
    And tenant "B" owns project "b1" titled "beta"
    When tenant "A" calls find with OR conditions for titles "alpha" and "beta"
    Then the returned project IDs are ["a1"]
    And findOne with organizationId "B" returns null
    And count with organizationId "B" returns 0
    And find with an OR list that holds title "beta" and an empty object returns no project "b1"

  @api @critical @security
  Scenario: [382.12] Apply nested and multiple scope rules
    Given Task scopes project.organizationId to request.auth.organizationId
    And Task also scopes userId to request.auth.userId
    And caller "user-a" belongs to tenant "A"
    When the caller uses each generated Task scoped repository read method
    Then only tasks matching both scope rules contribute to each result

  @e2e @critical @security
  Scenario: [382.13] Keep concurrent request callers separate
    Given one extension request belongs to tenant "A"
    And another extension request belongs to tenant "B"
    When their delayed scoped reads run concurrently
    Then each response contains only its caller's projects
    And a scoped read after both requests without context throws

  @api @critical @positive
  Scenario: [382.14] Resolve a scope field through the existing tenant fallback
    Given Project scopes tenantId
    And request.auth.workspaceId is "A"
    And request.auth has no tenantId
    When the caller uses each generated Project scoped repository read method
    Then only tenant "A" projects contribute to each result

  @api @critical @negative
  Scenario: [382.15] Refuse anonymous callers on an extension route
    Given one extension route has the Public decorator
    And one extension route has the SkipScopeCheck decorator
    When a request with no caller and no tenant calls each route
    Then each Project scoped repository read throws before the underlying repository reads
    And a caller from tenant "A" gets only project IDs ["a1"] from each route

  @api @regression @edge-case
  Scenario: [382.16] Generate providers without a sign-in configuration
    Given a scoped Project entity with no auth block
    When generateGuards renders the guards files
    Then the output contains no auth.guard.ts
    And the generated guards index compiles
    And find for a service caller returns project IDs ["a1", "b1"]
    And find with request.user.organizationId "A" returns project IDs ["a1"]
    And find with only request.auth.organizationId "A" throws

  @api @critical @security
  Scenario: [382.17] Limit reads to the caller's list of allowed values
    Given Visit has scopeBy ["organizationId", "facilityId"]
    And organization 1 has Visit rows v1 with facilityId "f1", v2 with facilityId "f2" and v3 with facilityId "f3"
    And organization 2 has a Visit row v4 with facilityId "f1"
    And the caller belongs to organization 1 and request.facilityId is ["f1", "f2"]
    When the caller calls the generated Visit scoped repository find
    Then the returned visit IDs are ["v1", "v2"]
    And count returns 2
    And findOne for ID "v3" returns null
    And findOne for ID "v4" returns null

  @api @regression @edge-case
  Scenario: [382.18] Return no rows for an empty list of allowed values
    Given Visit has scopeBy ["organizationId", "facilityId"]
    And organization 1 has a Visit row v1 with facilityId "f1"
    And the caller belongs to organization 1 and request.facilityId is []
    When the caller calls the generated Visit scoped repository find
    Then the returned visit IDs are []
    And count returns 0
    And findOne for ID "v1" returns null

  @api @critical @security
  Scenario: [382.19] Refuse a list of allowed values on a nested scope path
    Given VisitComment has scopeBy "visit.facilityId" and a many-to-one relation to Visit
    And request.facilityId is ["f1"]
    When the caller uses each generated VisitComment scoped repository read method
    Then each call throws before the underlying repository reads

  @api @critical @security
  Scenario Outline: [382.20] Refuse a query cache with a fixed identifier
    Given I call as <caller>
    When the caller calls find, findOne and count with cache id "projects"
    Then each call throws a BadRequestException before the underlying repository reads

    Examples:
      | caller                                |
      | a user of tenant "A"                  |
      | a service with a valid API key        |
      | a user with the bypass role "admin"   |

  @api @critical @security
  Scenario: [382.21] Apply two scope paths that share a relation
    Given Comment has scopeBy ["task.project.organizationId", "task.userId"]
    And comment "c1" is on a task of tenant "A" and user "user-a"
    And comment "c2" is on a task of tenant "A" and user "user-b"
    And comment "c3" is on a task of tenant "B" and user "user-a"
    When caller "user-a" of tenant "A" calls the generated Comment scoped repository find
    Then the returned comment IDs are ["c1"]
    And count returns 1
    And findOne for ID "c2" returns null
    And findOne for ID "c3" returns null

  @api @regression @edge-case
  Scenario Outline: [382.22] Compare a list with the column type as generated routes do
    Given Visit has a direct scope field with a column of type <type>
    And visit "v1" holds the value 1 in that field
    And the caller's value for that field is <list>
    When the caller calls the generated Visit scoped repository find
    Then the returned visit IDs are <ids>

    Examples:
      | type    | list        | ids    |
      | integer | [1, "02"]   | ["v1"] |
      | integer | ["01"]      | []     |
      | integer | [1, null]   | []     |
      | decimal | [1]         | []     |

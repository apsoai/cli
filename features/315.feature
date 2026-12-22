Feature: Go tenant checks for custom routes and extension queries

  Background:
    Given the generated Go access test service with projects in two tenants

  Scenario: [315.1] A custom Gin route returns a row from the caller's tenant
    When a tenant member reads its project through the custom route
    Then the response contains that project

  Scenario: [315.2] A custom Gin route requires the complete key and refuses a row outside the tenant
    When a tenant member requests a project outside its tenant or omits a required key mapping
    Then the custom route returns 403

  Scenario: [315.3] Scoped queries and counts apply the caller's tenant and query filters
    When a member queries for projects with a title that occurs in both tenants
    Then the response lists and counts only the projects in the member's tenant with that title

  Scenario: [315.4] A custom route or repository refuses a caller without a tenant
    When a caller without a tenant invokes the route or repository
    Then the request returns 403
    And a repository query outside a request returns ErrForbidden

  Scenario: [315.5] Scoped writes keep the tenant and refuse a cross-tenant delete
    When a member creates and updates a project
    Then the stored tenant equals the member's tenant
    And a different tenant cannot delete the project

  Scenario: [315.6] An authorized audit can explicitly request an unscoped query
    When an authorized service caller uses the audit route
    Then the response contains projects from both tenants
    And a member cannot access the audit

  Scenario: [315.7] A custom route can enforce scope through a parent
    When a member reads a task through the custom route
    Then the route permits the request only if the task's project is in the caller's tenant

  Scenario: [315.8] Existing bypass roles and service callers retain access
    When a support role or service caller reads another tenant's row
    Then the response contains that row
    And a member without the bypass role receives 403

  Scenario: [315.9] A custom route and a scoped repository enforce entity permissions
    When a member tries to grant a permission through a custom route or repository
    Then the request returns 403
    And an owner can grant the permission

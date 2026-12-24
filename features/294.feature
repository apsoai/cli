Feature: A TypeScript scope resolver narrows the caller's authorized scope

  Scenario: [294.1] Resolver values narrow reads and extension repository queries
    Given a caller has access to two facilities in its tenant
    When the resolver returns only one of those facilities
    Then generated routes, custom routes and scoped repositories use the narrower scope

  Scenario: [294.2] A service without a resolver keeps its existing scope
    When a signed-in caller reads a scoped entity with no resolver registered
    Then the guard uses the existing authenticated scope

  Scenario: [294.3] Generate preserves the extension resolver source
    When apso generate rewrites its generated files
    Then the resolver file in src/extensions has the same content

  Scenario: [294.4] A resolver failure refuses the request before a query
    When the resolver throws
    Then the scope guard returns 403 before it checks entity rows

  Scenario: [294.5] Resolver values and query filters cannot add to the authorized scope
    When the resolver supplies a facility list and the request also has a query filter
    Then the scope contains only the intersection with the caller's authorized facilities

  Scenario: [294.6] A write must use a facility inside the narrowed scope
    When the caller sends a write that names a facility excluded by the resolver
    Then the scope guard returns 403

  Scenario: [294.7] An empty resolver list yields no rows and refuses writes
    When the resolver returns an empty list for a scope field
    Then the scoped repository returns an empty list and the guard refuses a write

  Scenario: [294.8] A service caller skips the resolver
    When a service caller sends a request
    Then the resolver is not called

  Scenario: [294.9] Calls for the same request share one resolution
    When the scope guard is called twice for the same request
    Then the resolver runs once

  Scenario: [294.10] A resolver cannot supply a missing tenant
    When a signed-in caller without a tenant sends a scoped request
    Then the guard returns 403 even if the resolver supplies a tenant

@issue-206
Feature: Caller kind and tenant messages in the generated guard
  As the owner of a generated Apso service
  I want every accepted request to record whether a user or a service is calling
  So that tenant scope, permissions and logs act on the caller kind, and a missing tenant is easy to fix

  Background:
    Given a service generated in TypeScript, Python and Go from the auth smoke schema
    And tenants 1 and 2 each have one "Project" row and one "Note" row

  @api @critical @positive
  Scenario: [206.1] A user token makes a user caller limited to its tenant
    When a user of tenant 1 sends GET "/projects" with a valid token
    Then the response status is 200
    And the response holds only the tenant 1 row

  @api @critical @positive
  Scenario: [206.2] An API key makes a service caller that lists both tenants
    When a service caller sends GET "/projects" with the service's API key
    Then the response status is 200
    And the response holds the tenant 1 row and the tenant 2 row

  @api @critical @edge-case
  Scenario: [206.3] A request with both an API key and a user token is one service caller
    When a request sends GET "/projects" with the service's API key and a valid user token of tenant 1
    Then the response status is 200
    And the response holds the tenant 1 row and the tenant 2 row
    And in TypeScript the request's log line has caller type "service" and no userId

  @api @critical @security
  Scenario: [206.4] A claim in the user token cannot make the caller a service
    When a user of tenant 1 sends GET "/projects" with a valid token that also carries "kind": "service" and "serviceId": "abc"
    Then the response status is 200
    And the response holds only the tenant 1 row

  @api @critical @negative
  Scenario: [206.5] The 403 for a missing tenant names the claim the service looked for
    Given the provider maps the tenant to the claim "https://apso.test/org_id"
    When a user sends GET "/projects" with a valid token that has no "https://apso.test/org_id" claim
    Then the response status is 403
    And the error says "No tenant in the auth context: the token has no \"https://apso.test/org_id\" claim"
    And POST "/projects" with the same token gets status 403 and the same error

  @api @regression @edge-case
  Scenario: [206.6] With two issuers, the 403 names the claim of the issuer that signed the token
    Given a service with two jwt providers, issuer A mapping the tenant to "org" and issuer B mapping it to "tenant_id"
    When a user sends GET "/projects" with a valid issuer B token that has no "tenant_id" claim
    Then the response status is 403
    And the error says "the token has no \"tenant_id\" claim"
    And the error does not mention "org"

  @api @regression @edge-case
  Scenario: [206.7] A provider with no tenant claim gets a 403 that says so
    Given a jwt provider with no claims.organizationId and no claims.workspaceId
    When a user sends GET "/projects" with a valid token from that provider
    Then the response status is 403
    And the error says "No tenant in the auth context: auth provider \"jwt\" maps no tenant claim"

  @api @critical @positive
  Scenario: [206.8] A service caller's create stores the tenant it names
    When a service caller sends POST "/projects" with title "Roadmap" and organizationId of tenant 2
    Then the response status is 201
    And the stored row has organizationId of tenant 2

  @api @critical @negative
  Scenario: [206.9] A service caller's create with no tenant field is refused
    When a service caller sends POST "/projects" with title "Roadmap" and no organizationId
    Then the response status is 400
    And the error says "organizationId is required"
    And no "Project" row with title "Roadmap" is stored

  @api @regression @edge-case
  Scenario: [206.10] A service caller's bulk create with one row missing the tenant stores nothing
    When a service caller sends POST "/projects/bulk" with two rows, the second with no organizationId
    Then the response status is 400
    And no row from that request is stored

  @api @regression @edge-case
  Scenario: [206.11] A nullable tenant field is still required from a service caller
    When a service caller sends POST "/notes" with body "hello" and no orgId
    Then the response status is 400
    And the error says "orgId is required"

  @api @smoke @positive
  Scenario: [206.12] Rule R4 is enforced in every language and has a case and a removal
    When the access rule tests run with "npm test -- test/lib/access/rules.test.ts"
    Then rule "R4" has status "enforced" for typescript, python and go and no "issue"
    And the suite has at least one case labelled "[R4]"
    And "scripts/access-mutations.mjs" has an entry with rules ["R4"] that sets kind "user" on the key and service token path
    And it has an entry with rules ["R4"] that sets kind "service" on the bearer token path
    And it has an entry with rules ["R13"] that removes the service caller's tenant field check on create

  @api @critical @edge-case
  Scenario: [206.13] A gateway service token that names an Apso user is a service caller
    Given the service checks gateway service tokens
    When a request sends GET "/projects" with a valid gateway service token whose sub is "user:42"
    Then the response status is 200
    And the response holds the tenant 1 row and the tenant 2 row

  @api @critical @negative
  Scenario: [206.14] A service caller's create with a null or empty tenant is refused
    When a service caller sends POST "/projects" with title "Roadmap" and organizationId null
    Then the response status is 400
    And the error says "organizationId is required"
    And POST "/notes" with orgId "" gets status 400
    And no row from those requests is stored

  @api @regression @negative
  Scenario: [206.15] A service caller cannot clear the tenant of a stored row
    When a service caller sends PATCH "/notes/<tenant 1 note id>" with orgId null
    Then the response status is 400
    And the stored note still has orgId of tenant 1

  @api @regression @negative
  Scenario: [206.16] A service caller's create through a parent scope must name the parent
    When a service caller sends POST "/tasks" with title "Write spec" and no projectId
    Then the response status is 400
    And the error says "projectId is required"
    And no "Task" row with title "Write spec" is stored

  @api @regression @positive
  Scenario: [206.17] Public routes carry no caller and stay open
    When a request with no credential sends GET "/health"
    Then the response status is 200

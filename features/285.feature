@issue-285
Feature: Limit an agent's token to the operations opted in as MCP tools (TypeScript)
  As the owner of a generated TypeScript service with MCP sign-in
  I want a token issued for the MCP address to reach only the routes marked as MCP tools
  So that an MCP client cannot use its token to call any other REST route

  Background:
    Given a TypeScript service generated with a "jwt" auth block and MCP_RESOURCE_URL set to "<base>/mcp"
    And entity "Project" has mcp ["read"], entity "Note" has no mcp, and entity "Invoice" has mcp true and permissions read ["owner"]
    And the service has the hand-written route POST "/invoices/:id/approve" marked @McpTool with @Permission("invoice:approve", "owner")

  @api @critical @positive
  Scenario: [285.1] Allow a token issued for the MCP address on an operation opted in as a tool
    Given a user token for tenant "1" whose aud is MCP_RESOURCE_URL
    When I GET "/projects" with that token
    Then the response status is 200

  @api @critical @security
  Scenario: [285.2] Refuse a token issued for the MCP address on a REST route that is not opted in as a tool
    Given a user token for tenant "1" whose aud is MCP_RESOURCE_URL
    When I GET "/notes" with that token
    Then the response status is 403
    And the error says "This route is not an MCP tool"

  @api @critical @positive
  Scenario: [285.3] Allow an agent on a hand-written route marked as a tool
    Given a user token for tenant "1" with role "owner" whose aud is MCP_RESOURCE_URL
    When I POST "/invoices/1/approve" with that token
    Then the response status is 201
    And the response has "approved" set to true

  @api @regression @negative
  Scenario: [285.4] Refuse an agent on an opted-in operation when the user lacks the permission
    Given a user token for tenant "1" with role "member" whose aud is MCP_RESOURCE_URL
    When I GET "/invoices" with that token
    Then the response status is 403
    And the error says "Missing permission invoice:read"

  @api @regression @positive
  Scenario: [285.5] Allow a token issued for the service's own audience on a route that is not a tool
    Given a user token for tenant "1" whose aud is the service's configured audience
    When I GET "/notes" with that token
    Then the response status is 200

  @api @regression @edge-case
  Scenario: [285.6] Treat an API key caller as a service caller and never as an agent
    Given a valid API key in the "x-api-key" header
    When I GET "/notes" with that key
    Then the response status is 200

  @api @regression @edge-case
  Scenario: [285.7] Generate the permission guard for a service with MCP sign-in and no declared permissions
    Given an .apsorc with a "jwt" auth block, entity "Project" with mcp ["read"], entity "Note" with no mcp, and no permissions on any entity
    When I run "apso generate" for TypeScript
    Then "src/autogen/guards/permission.guard.ts" is generated
    And "src/autogen/guards/guards.module.ts" registers PermissionGuard as an APP_GUARD after ApiKeyGuard
    And the generated guard's ENTITY_PERMISSIONS is an empty object
    And no generated relations interceptor imports PermissionGuard

  @api @critical @security
  Scenario: [285.8] Refuse an agent on an operation the entity does not opt in
    Given a user token for tenant "1" whose aud is MCP_RESOURCE_URL
    When I POST "/projects" with title "agent write" and that token
    Then the response status is 403
    And the error says "This route is not an MCP tool"
    And no Project titled "agent write" is stored

  @api @regression @edge-case
  Scenario: [285.9] Refuse an agent on a handler of an opted-in operation that carries no tool mark
    Given a user token for tenant "1" with role "owner" whose aud is MCP_RESOURCE_URL
    When I PUT "/invoices/1" with total 9 and that token
    Then the response status is 403
    And the error says "This route is not an MCP tool"

  @api @regression @edge-case
  Scenario: [285.10] Treat the gateway's service token as a service caller and never as an agent
    Given the service runs with the platform gateway as its key source
    And a valid gateway service token for an API key in the "x-apso-service-token" header
    When I GET "/notes" with that token
    Then the response status is 200

  @api @critical @security
  Scenario: [285.11] Refuse a token issued for the derived MCP address when MCP_RESOURCE_URL is unset
    Given the service runs with MCP_RESOURCE_URL unset and its auth block sets no audience
    And a user token for tenant "1" whose aud is "https://<host>/mcp"
    When I POST "/notes" with that token
    Then the response status is 403
    And the error says "This route is not an MCP tool"

  @api @critical @edge-case @security
  Scenario: [285.12] Preserve a configured ordinary audience with the MCP path suffix
    Given MCP_RESOURCE_URL is unset
    And the ordinary audience is "https://identity.example.com/mcp"
    And a valid user token has that audience
    When I GET "/notes" with that token
    Then the response status is 200

  @api @critical @edge-case @security
  Scenario: [285.13] Refuse a user dispatch to an unmarked operation
    Given a user request has req.apso.mcp set by the MCP dispatcher
    When the dispatcher calls GET "/notes"
    Then the response status is 403

  @api @critical @edge-case @security
  Scenario: [285.14] Preserve service access on an internal MCP dispatch
    Given a verified service request has req.apso.mcp set by the MCP dispatcher
    When the dispatcher calls GET "/notes"
    Then the response status is 200

  @api @critical @edge-case @security
  Scenario: [285.15] Preserve permission refusal in the access cases
    Given an MCP read tool requires explicit permission grants
    And the synthetic agent has no grant
    When the access cases call that tool
    Then the tool response status is 403
    And the access case accepts the permission refusal

  @api @critical @edge-case @security
  Scenario: [285.16] Detect a new ordinary user refusal in the access cases
    Given a Note route requires no read permission
    And its ordinary user request returns 401
    When the R32 access case checks that response
    Then the access case fails

  @api @critical @edge-case @security
  Scenario: [285.17] Reject failed verification reads in the denied create case
    Given an agent create request returns the expected MCP refusal
    And the API key verification read returns 500
    When the R31 access case checks the stored rows
    Then the access case fails
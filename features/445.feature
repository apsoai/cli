@issue-445
Feature: Roleless Clerk OAuth token case in auth-smoke.mjs
  As a CLI maintainer
  I want auth-smoke.mjs to test roleless Clerk OAuth access tokens with mocked Clerk membership responses
  So that Clerk Backend API role lookup is verified over REST and MCP without changing generated templates

  Background:
    Given the generated templates keep the "https://api.clerk.com" host unchanged

  @e2e @smoke @positive
  Scenario: [445.1] Allow REST and MCP admin-only operations for a roleless Clerk OAuth token with org:admin membership
    Given a TypeScript service generated with a "clerk" auth block and MCP_RESOURCE_URL set to "<base>/mcp"
    And Invoice requires role "admin" for read and delete operations
    And the service runs with CLERK_SECRET_KEY set to "sk_test_smoke"
    And two invoices are seeded with the API key
    And the mock Clerk membership API call log is reset and set to mode "admin"
    And a Clerk OAuth token with typ "at+jwt", org_id "org_1", sub "user_2abc", aud "<base>/mcp", and no o or o.rol claim
    When I GET "/Invoices" with that token
    Then the response status is 200
    And the response JSON contains both seeded invoice IDs
    When I call MCP tool "list_invoices" with that token
    Then the MCP tool result has isError false and contains both seeded invoice IDs
    When I DELETE the first seeded invoice over REST with that token
    Then the response status is 200 or 204
    And an API-key GET for the first seeded invoice returns status 404
    When I call MCP tool "delete_invoice" for the second seeded invoice with that token
    Then the MCP tool result has isError false
    And an API-key GET for the second seeded invoice returns status 404
    And the mock Clerk membership API recorded authenticated requests with Authorization "Bearer sk_test_smoke" for org_id "org_1" and user_id "user_2abc" returning status 200

  @e2e @critical @negative
  Scenario: [445.2] Refuse REST and MCP admin-only operations for a roleless Clerk OAuth token with org:member membership
    Given a TypeScript service generated with a "clerk" auth block and MCP_RESOURCE_URL set to "<base>/mcp"
    And Invoice requires role "admin" for read and delete operations
    And the service runs with CLERK_SECRET_KEY set to "sk_test_smoke"
    And two invoices are seeded with the API key
    And the mock Clerk membership API call log is reset and set to mode "member"
    And a Clerk OAuth token with typ "at+jwt", org_id "org_1", sub "user_2abc", aud "<base>/mcp", and no o or o.rol claim
    When I GET "/Invoices" with that token
    Then the response status is 403
    When I DELETE the first seeded invoice over REST with that token
    Then the response status is 403
    When I call MCP tool "list_invoices" with that token
    Then the MCP tool result has isError true and mentions "invoice:read"
    When I call MCP tool "delete_invoice" for the first seeded invoice with that token
    Then the MCP tool result has isError true and mentions "invoice:delete"
    And the mock Clerk membership API recorded authenticated requests with Authorization "Bearer sk_test_smoke" for org_id "org_1" and user_id "user_2abc" returning status 200
    And an API-key GET for the first seeded invoice returns status 200

  @e2e @critical @security
  Scenario: [445.3] Refuse admin-only operations when the roleless Clerk OAuth token audience does not match MCP_RESOURCE_URL
    Given a TypeScript service generated with a "clerk" auth block and MCP_RESOURCE_URL set to "<base>/mcp"
    And Invoice requires role "admin" for read and delete operations
    And the service runs with CLERK_SECRET_KEY set to "sk_test_smoke"
    And two invoices are seeded with the API key
    And the mock Clerk membership API call log is reset and set to mode "admin"
    And a Clerk OAuth token with typ "at+jwt", org_id "org_1", sub "user_2abc", aud "https://other.example", and no o or o.rol claim
    When I GET "/Invoices" with that token
    Then the response status is 403
    When I DELETE the first seeded invoice over REST with that token
    Then the response status is 403
    When I call MCP tool "list_invoices" with that token
    Then the MCP operation is refused with transport status 401 or tool result isError true
    When I call MCP tool "delete_invoice" for the first seeded invoice with that token
    Then the MCP operation is refused with transport status 401 or tool result isError true
    And the mock Clerk membership API received 0 requests
    And an API-key GET for the first seeded invoice returns status 200

  @e2e @critical @security
  Scenario: [445.4] Refuse admin-only operations when the Clerk membership API is unavailable
    Given a TypeScript service generated with a "clerk" auth block and MCP_RESOURCE_URL set to "<base>/mcp"
    And Invoice requires role "admin" for read and delete operations
    And the service runs with CLERK_SECRET_KEY set to "sk_test_smoke"
    And two invoices are seeded with the API key
    And the mock Clerk membership API call log is reset and set to mode "unavailable"
    And a Clerk OAuth token with typ "at+jwt", org_id "org_1", sub "user_2abc", aud "<base>/mcp", and no o or o.rol claim
    When I GET "/Invoices" with that token
    Then the response status is 403
    When I DELETE the first seeded invoice over REST with that token
    Then the response status is 403
    When I call MCP tool "list_invoices" with that token
    Then the MCP tool result has isError true and mentions "invoice:read"
    When I call MCP tool "delete_invoice" for the first seeded invoice with that token
    Then the MCP tool result has isError true and mentions "invoice:delete"
    And the mock Clerk membership API recorded authenticated requests with Authorization "Bearer sk_test_smoke" for org_id "org_1" and user_id "user_2abc" returning status 503
    And an API-key GET for the first seeded invoice returns status 200

  @e2e @critical @edge-case @security
  Scenario: [445.5] Refuse admin-only operations when granted_orgs excludes org_id
    Given a TypeScript service generated with a "clerk" auth block and MCP_RESOURCE_URL set to "<base>/mcp"
    And Invoice requires role "admin" for read and delete operations
    And the service runs with CLERK_SECRET_KEY set to "sk_test_smoke"
    And two invoices are seeded with the API key
    And the mock Clerk membership API call log is reset and set to mode "admin"
    And a Clerk OAuth token with typ "at+jwt", org_id "org_1", granted_orgs '[{"id":"org_2"}]', sub "user_2abc", aud "<base>/mcp", and no o or o.rol claim
    When I GET "/Invoices" with that token
    Then the response status is 403
    When I DELETE the first seeded invoice over REST with that token
    Then the response status is 403
    When I call MCP tool "list_invoices" with that token
    Then the MCP tool result has isError true and mentions "invoice:read"
    When I call MCP tool "delete_invoice" for the first seeded invoice with that token
    Then the MCP tool result has isError true and mentions "invoice:delete"
    And the mock Clerk membership API received 0 requests
    And an API-key GET for the first seeded invoice returns status 200

  @e2e @regression @positive
  Scenario: [445.6] Keep existing Clerk session token checks passing
    Given the existing "clerk" fixture in "scripts/auth-smoke.mjs" with o.id "org_1", o.rol "admin", and o.slg "acme"
    And the mock Clerk membership API call log is reset
    When the generated Clerk AuthGuard and PermissionGuard verify that session token
    Then auth.organizationId is "org_1" and auth.roles contains "admin"
    And admin-only Invoice read and delete operations are allowed
    And the mock Clerk membership API received 0 requests

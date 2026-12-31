@issue-444
Feature: Clerk OAuth membership role lookup in generated Python guards
  As a CLI maintainer
  I want runtime tests for generated Python Clerk auth and permission guards
  So that regressions in organization membership role lookup fail the test suite

  Background:
    Given generated Python "auth.py" and "permissions.py" for a "clerk" provider and entity "Project" with "delete" restricted to "admin"
    And the Python test patches "http.client.HTTPSConnection" to capture requests and "close" calls for "api.clerk.com"

  @api @smoke @positive
  Scenario: [444.1] Allow admin delete for a roleless Clerk OAuth token with org:admin membership
    Given "CLERK_SECRET_KEY" is "mock-clerk-secret"
    And the bearer token has header "typ" set to "at+jwt" and claims sub "user_1", aud "api", and org_id "org_1" without o.rol
    And "api.clerk.com" returns status 200 with one membership row for org_id "org_1", user_id "user_1", and role "org:admin"
    When the test runs "_require_user" and "_checker" for "ENTITY_PERMISSIONS['projects']['delete']"
    Then the test sends one GET request to "/v1/organizations/org_1/memberships?user_id=user_1" on "api.clerk.com" with header "Authorization: Bearer mock-clerk-secret"
    And the connection "close" method runs once
    And the returned AuthContext has organization_id "org_1", workspace_id "org_1", roles [], and membership_role "admin"
    And "_checker" returns true

  @api @critical @negative
  Scenario: [444.2] Refuse admin delete for a roleless Clerk OAuth token with org:member membership
    Given "CLERK_SECRET_KEY" is "mock-clerk-secret"
    And the bearer token has header "typ" set to "at+jwt" and claims sub "user_1", aud "api", and org_id "org_1" without o.rol
    And "api.clerk.com" returns status 200 with one membership row for org_id "org_1", user_id "user_1", and role "org:member"
    When the test runs "_require_user" and "_checker" for "ENTITY_PERMISSIONS['projects']['delete']"
    Then the test sends one GET request to "/v1/organizations/org_1/memberships?user_id=user_1" on "api.clerk.com" with header "Authorization: Bearer mock-clerk-secret"
    And the connection "close" method runs once
    And the returned AuthContext has organization_id "org_1", roles [], and membership_role "member"
    And "_checker" returns false

  @api @critical @security
  Scenario: [444.3] Refuse admin delete when CLERK_SECRET_KEY is unset
    Given "CLERK_SECRET_KEY" is unset
    And the bearer token has header "typ" set to "at+jwt" and claims sub "user_1", aud "api", and org_id "org_1" without o.rol
    When the test runs "_require_user" and "_checker" for "ENTITY_PERMISSIONS['projects']['delete']"
    Then the test sends zero requests to "api.clerk.com"
    And the returned AuthContext has organization_id "org_1", roles [], and membership_role null
    And "_checker" returns false

  @api @critical @security
  Scenario: [444.4] Refuse admin delete when the Clerk membership request fails
    Given "CLERK_SECRET_KEY" is "mock-clerk-secret"
    And the bearer token has header "typ" set to "at+jwt" and claims sub "user_1", aud "api", and org_id "org_1" without o.rol
    And "api.clerk.com" returns status 500 or raises "OSError"
    When the test runs "_require_user" and "_checker" for "ENTITY_PERMISSIONS['projects']['delete']"
    Then each case sends one GET request to "/v1/organizations/org_1/memberships?user_id=user_1" on "api.clerk.com" with header "Authorization: Bearer mock-clerk-secret"
    And the connection "close" method runs once for each case
    And each case returns an AuthContext with roles [] and membership_role null
    And "_checker" returns false for each case

  @api @critical @security
  Scenario: [444.5] Refuse membership lookup when the OAuth token audience does not match
    Given "CLERK_SECRET_KEY" is "mock-clerk-secret"
    And the bearer token has header "typ" set to "at+jwt" and claims sub "user_1", aud "other", and org_id "org_1" without o.rol
    When the test runs "_require_user" with configured audience "api"
    Then the response status is 401 and the detail is "Invalid token"
    And the test sends zero requests to "api.clerk.com"
    When the test runs "_require_user" and "_checker" in a separate process with no configured audience, entity mcp true, and "MCP_RESOURCE_URL" set to "https://api.example.test/mcp"
    Then the test sends zero requests to "api.clerk.com"
    And the returned AuthContext has organization_id null, workspace_id null, and membership_role null
    And "_checker" returns false

  @api @critical @edge-case
  Scenario: [444.6] Refuse membership lookup when granted_orgs excludes org_id
    Given "CLERK_SECRET_KEY" is "mock-clerk-secret"
    And the bearer token has header "typ" set to "at+jwt" and claims sub "user_1", aud "api", org_id "org_1", and granted_orgs [{"id":"org_2"}]
    When the test runs "_require_user" and "_checker" for "ENTITY_PERMISSIONS['projects']['delete']"
    Then the test sends zero requests to "api.clerk.com"
    And the returned AuthContext has organization_id null, workspace_id null, and membership_role null
    And "_checker" returns false

  @api @critical @edge-case
  Scenario: [444.7] Reject Clerk membership responses with mismatched org_id, mismatched user_id, or multiple rows
    Given "CLERK_SECRET_KEY" is "mock-clerk-secret"
    And the bearer token has header "typ" set to "at+jwt" and claims sub "user_1", aud "api", and org_id "org_1" without o.rol
    When the test runs "_require_user" and "_checker" for three status 200 responses: org_id "org_2", user_id "user_2", and two valid rows
    Then each case sends one GET request to "/v1/organizations/org_1/memberships?user_id=user_1" on "api.clerk.com" with header "Authorization: Bearer mock-clerk-secret"
    And the connection "close" method runs once for each case
    And each case returns an AuthContext with roles [] and membership_role null
    And "_checker" returns false for each case

  @api @regression @negative
  Scenario: [444.8] Skip membership lookup when the token has o.rol set to member
    Given "CLERK_SECRET_KEY" is "mock-clerk-secret"
    And the bearer token has header "typ" set to "JWT" and claims sub "user_1", aud "api", and o {"id":"org_1","rol":"member"}
    When the test runs "_require_user" and "_checker" for "ENTITY_PERMISSIONS['projects']['delete']"
    Then the test sends zero requests to "api.clerk.com"
    And the returned AuthContext has organization_id "org_1", roles ["member"], and membership_role null
    And "_checker" returns false

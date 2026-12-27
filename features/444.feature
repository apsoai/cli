@issue-444
Feature: Python runtime tests for Clerk OAuth membership role lookup
  As a developer who uses Clerk with a generated Python API
  I want runtime tests for generated membership role lookup and permission checks
  So that admin-only routes grant or refuse access correctly for Clerk OAuth tokens

  Background:
    Given Python `auth.py` and `permissions.py` are generated for provider "clerk" and issuer "https://issuer.example.com/"
    And entity "Project" has `scopeBy` "organizationId" and delete permission for role "admin"
    And `ENTITY_PERMISSIONS["projects"]["delete"]` is {"permission": "project:delete", "roles": ["admin"]}
    And `http.client.HTTPSConnection` is patched to mock responses from "api.clerk.com"

  @api @smoke @positive
  Scenario: [444.1] Allow admin delete for a roleless Clerk OAuth token with org:admin membership
    Given `CLERK_SECRET_KEY` is "mock" and `jwt.audience` is "api"
    And the Clerk token has `typ` "at+jwt", `sub` "user_1", `aud` "api", `org_id` "org_1", `granted_orgs` [{"id": "org_2"}, {"id": "org_1"}], and no `o.rol`
    And Clerk returns HTTP 200 with one membership for organization "org_1", user "user_1", and role "org:admin"
    When the test runs `_require_user` and `_checker` with `ENTITY_PERMISSIONS["projects"]["delete"]`, resets the mock request log, and runs `_clerk_membership_role`
    Then `_require_user` sends 1 closed request to host "api.clerk.com" with timeout 3 for "GET /v1/organizations/org_1/memberships?user_id=user_1" and header "Authorization: Bearer mock"
    And `_require_user` returns `organization_id` "org_1", `workspace_id` "org_1", `roles` [], and `membership_role` "admin"
    And `_checker` returns true for `ENTITY_PERMISSIONS["projects"]["delete"]`
    And the direct `_clerk_membership_role` call sends 1 closed request to "api.clerk.com" and returns "admin"

  @api @critical @negative
  Scenario: [444.2] Refuse admin delete for a roleless Clerk OAuth token with org:member membership
    Given `CLERK_SECRET_KEY` is "mock" and `jwt.audience` is "api"
    And the Clerk token has `typ` "at+jwt", `sub` "user_1", `aud` "api", `org_id` "org_1", and no `granted_orgs` or `o.rol`
    And Clerk returns HTTP 200 with one membership for organization "org_1", user "user_1", and role "org:member"
    When the test runs `_require_user` and `_checker` with `ENTITY_PERMISSIONS["projects"]["delete"]`, resets the mock request log, and runs `_clerk_membership_role`
    Then `_require_user` sends 1 closed request to "api.clerk.com"
    And `_require_user` returns `roles` [] and `membership_role` "member"
    And `_checker` returns false for `ENTITY_PERMISSIONS["projects"]["delete"]`
    And the direct `_clerk_membership_role` call sends 1 closed request to "api.clerk.com" and returns "member"

  @api @critical @security
  Scenario: [444.3] Refuse admin delete when CLERK_SECRET_KEY is unset or Clerk returns an error
    Given `jwt.audience` is "api" and the Clerk token has `typ` "at+jwt", `sub` "user_1", `aud` "api", and `org_id` "org_1"
    When the test runs `_require_user` and `_checker` with `CLERK_SECRET_KEY` unset, then with HTTP 500, and then with `OSError`, resetting the mock log before each direct `_clerk_membership_role` call
    Then with `CLERK_SECRET_KEY` unset `_require_user` sends 0 requests, `membership_role` is `None`, and `_checker` returns false
    And with HTTP 500 `_require_user` sends 1 closed request, `membership_role` is `None`, `_checker` returns false, and direct `_clerk_membership_role` sends 1 closed request and returns `None`
    And with `OSError` `_require_user` sends 1 closed request, `membership_role` is `None`, `_checker` returns false, and direct `_clerk_membership_role` sends 1 closed request and returns `None`

  @api @critical @security
  Scenario: [444.4] Refuse membership lookup when the OAuth token audience does not match
    Given `Project` has `mcp` set to true, `jwt.audience` is unset, `MCP_RESOURCE_URL` is "https://api.example.test/mcp", and `CLERK_SECRET_KEY` is "mock"
    And the Clerk token has `typ` "at+jwt", `sub` "user_1", `aud` "https://other.example.test/mcp", and `org_id` "org_1"
    When the test runs `_require_user` and `_checker` with `ENTITY_PERMISSIONS["projects"]["delete"]`
    Then `HTTPSConnection` receives 0 requests
    And `_require_user` returns `workspace_id` `None`, `organization_id` `None`, and `membership_role` `None`
    And `_checker` returns false for `ENTITY_PERMISSIONS["projects"]["delete"]`

  @api @critical @edge-case
  Scenario: [444.5] Refuse membership lookup when granted_orgs excludes org_id
    Given `CLERK_SECRET_KEY` is "mock" and `jwt.audience` is "api"
    And the Clerk token has `typ` "at+jwt", `sub` "user_1", `aud` "api", `org_id` "org_1", and `granted_orgs` [{"id": "org_2"}]
    When the test runs `_require_user` and `_checker` with `ENTITY_PERMISSIONS["projects"]["delete"]`
    Then `HTTPSConnection` receives 0 requests
    And `_require_user` returns `workspace_id` `None`, `organization_id` `None`, and `membership_role` `None`
    And `_checker` returns false for `ENTITY_PERMISSIONS["projects"]["delete"]`

  @api @critical @edge-case
  Scenario: [444.6] Refuse admin delete when Clerk returns mismatched org or user IDs or multiple rows
    Given `CLERK_SECRET_KEY` is "mock" and `jwt.audience` is "api"
    And the Clerk token has `typ` "at+jwt", `sub` "user_1", `aud` "api", and `org_id` "org_1"
    When the test runs `_require_user` and `_checker`, resets the mock request log, and runs `_clerk_membership_role` for organization "org_2", for user "user_2", and for 2 valid membership rows
    Then for each case `_require_user` sends 1 closed request to "api.clerk.com", returns `membership_role` `None`, and `_checker` returns false
    And for each case direct `_clerk_membership_role` sends 1 closed request to "api.clerk.com" and returns `None`

  @api @regression @negative
  Scenario: [444.7] Skip membership lookup when the token has o.rol set to member
    Given `CLERK_SECRET_KEY` is "mock" and `jwt.audience` is "api"
    And the Clerk token has `typ` "at+jwt", `sub` "user_1", `aud` "api", `org_id` "org_1", and `o` {"rol": "member"}
    When the test runs `_require_user` and `_checker` with `ENTITY_PERMISSIONS["projects"]["delete"]`
    Then `HTTPSConnection` receives 0 requests
    And `_require_user` returns `roles` ["member"] and `membership_role` `None`
    And `_checker` returns false for `ENTITY_PERMISSIONS["projects"]["delete"]`

  @api @regression @positive
  Scenario: [444.8] Allow admin delete when the OAuth token audience matches MCP_RESOURCE_URL
    Given `Project` has `mcp` set to true, `jwt.audience` is unset, `MCP_RESOURCE_URL` is "https://api.example.test/mcp", and `CLERK_SECRET_KEY` is "mock"
    And the Clerk token has `typ` "at+jwt", `sub` "user_1", `aud` "https://api.example.test/mcp", `org_id` "org_1", and no `o.rol`
    And Clerk returns HTTP 200 with one membership for organization "org_1", user "user_1", and role "org:admin"
    When the test runs `_require_user` and `_checker` with `ENTITY_PERMISSIONS["projects"]["delete"]`
    Then `_require_user` sends 1 closed request to "api.clerk.com"
    And `_require_user` returns `organization_id` "org_1", `workspace_id` "org_1", `roles` [], and `membership_role` "admin"
    And `_checker` returns true for `ENTITY_PERMISSIONS["projects"]["delete"]`

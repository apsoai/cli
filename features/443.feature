@issue-443
Feature: Go runtime tests for Clerk OAuth membership role lookup
  As a developer who generates a Go service with Clerk auth
  I want runtime tests for generated Clerk membership role lookup
  So that permission grants and refusals are verified by go test

  Background:
    Given a Go service generated with a "clerk" auth block, issuer "https://clerk.example.test", and audience "api"
    And entity "Project" has permissions delete ["admin"]
    And the Go test replaces http.DefaultTransport to serve a local JWKS and mock "https://api.clerk.com" responses

  @api @smoke @positive
  Scenario: [443.1] Allow admin delete for a roleless Clerk OAuth token with org:admin membership
    Given CLERK_SECRET_KEY is "fixture-secret"
    And the bearer token has header typ "at+jwt", sub "user_1", aud "api", org_id "org_1", and no o claim
    And mock Clerk returns status 200 with one membership for org "org_1", user "user_1", and role "org:admin"
    When I DELETE "/api/projects/1" with that bearer token
    Then the response status is 200
    And Clerk receives 1 GET request to "https://api.clerk.com/v1/organizations/org_1/memberships?user_id=user_1" with header "Authorization: Bearer fixture-secret"
    And AuthContext has UserID "user_1", OrganizationID "org_1", WorkspaceID "org_1", and empty Roles

  @api @critical @negative
  Scenario: [443.2] Refuse admin delete for a roleless Clerk OAuth token with org:member membership
    Given CLERK_SECRET_KEY is "fixture-secret"
    And the bearer token has header typ "at+jwt", sub "user_1", aud "api", org_id "org_1", and no o claim
    And mock Clerk returns status 200 with one membership for org "org_1", user "user_1", and role "org:member"
    When I DELETE "/api/projects/1" with that bearer token
    Then the response status is 403
    And the error says "Missing permission project:delete"
    And Clerk receives 1 GET request to "https://api.clerk.com/v1/organizations/org_1/memberships?user_id=user_1" with header "Authorization: Bearer fixture-secret"
    And AuthContext has UserID "user_1", OrganizationID "org_1", WorkspaceID "org_1", and empty Roles

  @api @critical @security
  Scenario: [443.3] Refuse admin delete when CLERK_SECRET_KEY is unset
    Given CLERK_SECRET_KEY is unset
    And the bearer token has header typ "at+jwt", sub "user_1", aud "api", org_id "org_1", and no o claim
    When I DELETE "/api/projects/1" with that bearer token
    Then the response status is 403
    And the error says "Missing permission project:delete"
    And Clerk receives 0 requests
    And AuthContext has empty Roles

  @api @critical @security
  Scenario: [443.4] Refuse admin delete when Clerk returns an error response
    Given CLERK_SECRET_KEY is "fixture-secret"
    And the bearer token has header typ "at+jwt", sub "user_1", aud "api", org_id "org_1", and no o claim
    And mock Clerk returns status 500 with body {"errors":[{"message":"server error"}]}
    When I DELETE "/api/projects/1" with that bearer token
    Then the response status is 403
    And the error says "Missing permission project:delete"
    And Clerk receives 1 GET request to "https://api.clerk.com/v1/organizations/org_1/memberships?user_id=user_1" with header "Authorization: Bearer fixture-secret"
    And AuthContext has empty Roles

  @api @critical @security
  Scenario: [443.5] Refuse membership lookup when the OAuth token audience does not match
    Given CLERK_SECRET_KEY is "fixture-secret"
    And the bearer token has header typ "at+jwt", sub "user_1", aud "other", org_id "org_1", and no o claim
    When I DELETE "/api/projects/1" with that bearer token
    Then the response status is 401
    And the error says "Unauthorized"
    And Clerk receives 0 requests
    And no AuthContext is attached

  @api @critical @edge-case
  Scenario: [443.6] Refuse membership lookup when granted_orgs excludes org_id
    Given CLERK_SECRET_KEY is "fixture-secret"
    And the bearer token has header typ "at+jwt", sub "user_1", aud "api", org_id "org_1", granted_orgs [{"id":"org_2"}], and no o claim
    When I DELETE "/api/projects/1" with that bearer token
    Then the response status is 403
    And the error says "Missing permission project:delete"
    And Clerk receives 0 requests
    And AuthContext has empty OrganizationID, empty WorkspaceID, and empty Roles

  @api @critical @edge-case
  Scenario: [443.7] Refuse admin delete when Clerk returns mismatched IDs or multiple rows
    Given CLERK_SECRET_KEY is "fixture-secret"
    And the bearer token has header typ "at+jwt", sub "user_1", aud "api", org_id "org_1", and no o claim
    When I DELETE "/api/projects/1" with each invalid Clerk payload: mismatched org "org_2", mismatched user "user_2", and 2 membership rows
    Then each response status is 403
    And each error says "Missing permission project:delete"
    And Clerk receives 1 request for each payload
    And AuthContext has empty Roles for each payload

  @api @regression @negative
  Scenario: [443.8] Skip membership lookup when the token has o.rol set to member
    Given CLERK_SECRET_KEY is "fixture-secret"
    And the bearer token has header typ "JWT", sub "user_1", aud "api", o {"id":"org_1","rol":"member"}, no org_id, and no granted_orgs
    When I DELETE "/api/projects/1" with that bearer token
    Then the response status is 403
    And the error says "Missing permission project:delete"
    And Clerk receives 0 requests
    And AuthContext has OrganizationID "org_1" and Roles ["member"]

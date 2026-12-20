@issue-125
Feature: Do not repeat non-idempotent API writes on timeout or server error
  As a CLI user creating a service or a GitHub repository
  I want a POST or PATCH that times out or gets a 5xx response to be sent only once
  So that the client never sends a POST or PATCH again after it times out or gets a 5xx response

  Background:
    Given I am signed in to the CLI with access token "token-1"
    And the platform API URL is "https://api.test"

  @api @critical @positive
  Scenario: [125.1] Send a POST that times out only once and report the timeout
    Given the platform does not answer "POST /api/services" before the request timeout
    When I call api.post on "/api/services" with name "orders"
    Then fetch is called 1 time
    And the call rejects with an ApiClientError with status 408 and message "Request timeout"

  @api @critical @positive
  Scenario: [125.2] Send a POST that gets a 5xx response only once and report the server error
    Given the platform answers "POST /api/services" with status 503 and message "Service unavailable"
    When I call api.post on "/api/services" with name "orders"
    Then fetch is called 1 time
    And the call rejects with an ApiClientError with status 503 and message "Service unavailable"

  @api @critical @positive
  Scenario: [125.3] Send a PATCH that times out only once and report the timeout
    Given the platform does not answer "PATCH /api/services/svc-1" before the request timeout
    When I call api.patch on "/api/services/svc-1" with name "orders-v2"
    Then fetch is called 1 time
    And the call rejects with an ApiClientError with status 408 and message "Request timeout"

  @api @critical @positive
  Scenario: [125.4] Send a PATCH that gets a 5xx response only once and report the server error
    Given the platform answers "PATCH /api/services/svc-1" with status 500 and message "Internal error"
    When I call api.patch on "/api/services/svc-1" with name "orders-v2"
    Then fetch is called 1 time
    And the call rejects with an ApiClientError with status 500 and message "Internal error"

  @api @regression @positive
  Scenario: [125.5] Retry a GET that times out up to the retry limit
    Given the platform does not answer "GET /api/services" before the request timeout on any attempt
    When I call api.get on "/api/services"
    Then fetch is called 3 times
    And the call rejects with an ApiClientError with status 408 and message "Request timeout"

  @api @regression @positive
  Scenario: [125.6] Retry a GET that gets a 5xx response up to the retry limit
    Given the platform answers "GET /api/services" with status 502 and message "Bad gateway" on every attempt
    When I call api.get on "/api/services"
    Then fetch is called 3 times
    And the call rejects with an ApiClientError with status 502 and message "Bad gateway"

  @api @regression @edge-case
  Scenario: [125.7] Retry a POST after a 429 response
    Given the platform answers "POST /api/services" with status 429 and header "retry-after" "1" on the first attempt
    And the platform answers "POST /api/services" with status 201 and body {"id": "svc-1"} on the second attempt
    When I call api.post on "/api/services" with name "orders"
    Then fetch is called 2 times
    And the call resolves with id "svc-1"

  @api @regression @edge-case
  Scenario: [125.8] Retry a POST once after a 401 response and a token refresh
    Given the platform answers "POST /api/services" with status 401 on the first attempt
    And "POST /api/auth/cli/refresh" returns a new access token "token-2"
    And the platform answers "POST /api/services" with status 201 and body {"id": "svc-1"} on the second attempt
    When I call api.post on "/api/services" with name "orders"
    Then "POST /api/services" is sent 2 times
    And the first "POST /api/services" carries the header "Authorization" "Bearer token-1"
    And the second "POST /api/services" carries the header "Authorization" "Bearer token-2"
    And the call resolves with id "svc-1"

  @api @critical @negative
  Scenario: [125.9] Create no second repository when the create-repo POST times out
    Given the platform does not answer "POST /api/github/repos" before the request timeout
    When I call githubApi.createRepo with connection "conn-1" and service name "orders"
    Then "POST /api/github/repos" is sent 1 time
    And the call rejects with an ApiClientError with status 408 and message "Request timeout"

  @api @regression @edge-case
  Scenario: [125.10] Send a POST once when the 5xx response body is JSON null
    Given the platform answers "POST /api/services" with status 503 and the JSON body null
    When I call api.post on "/api/services" with name "orders"
    Then fetch is called 1 time
    And the call rejects with an ApiClientError with status 503 and message "Server error"

  @api @regression @positive
  Scenario: [125.11] Retry a DELETE that times out up to the retry limit
    Given the platform does not answer "DELETE /api/services/svc-1" before the request timeout on any attempt
    When I call api.delete on "/api/services/svc-1"
    Then fetch is called 3 times
    And the call rejects with an ApiClientError with status 408 and message "Request timeout"

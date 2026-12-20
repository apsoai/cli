@issue-320
Feature: Do not resend a POST or PATCH after a network error or a bad 5xx message
  As a CLI user creating a service or a GitHub repository
  I want a POST or PATCH that fails with a network error to be sent only once
  So that the client never sends a write again after the server possibly ran it

  Background:
    Given I am signed in to the CLI with access token "token-1"
    And the platform API URL is "https://api.test"

  @api @critical @positive
  Scenario: [320.1] Send a POST that fails with a network error only once and report the network error
    Given the connection drops for "POST /api/services" with the error "fetch failed"
    When I call api.post on "/api/services" with name "orders"
    Then fetch is called 1 time
    And the call rejects with an ApiClientError with status 0 and message "fetch failed"
    And no timer is left pending

  @api @critical @positive
  Scenario: [320.2] Send a PATCH that fails with a network error only once and report the network error
    Given the connection drops for "PATCH /api/services/svc-1" with the error "fetch failed"
    When I call api.patch on "/api/services/svc-1" with name "orders-v2"
    Then fetch is called 1 time
    And the call rejects with an ApiClientError with status 0 and message "fetch failed"
    And no timer is left pending

  @api @regression @positive
  Scenario: [320.3] Retry a GET that fails with a network error up to the retry limit
    Given the connection drops for "GET /api/services" with the error "fetch failed" on every attempt
    When I call api.get on "/api/services"
    Then fetch is called 3 times
    And the call rejects with an ApiClientError with status 0 and message "fetch failed"

  @api @critical @negative
  Scenario: [320.4] Send a POST once when the 5xx response has an object-valued message
    Given the platform answers "POST /api/services" with status 503 and the JSON body {"message": {"code": "E1"}}
    When I call api.post on "/api/services" with name "orders"
    Then fetch is called 1 time
    And the call rejects with an ApiClientError with status 503 and message "Server error"
    And no timer is left pending

  @api @regression @edge-case
  Scenario: [320.5] Send a POST once when the 5xx message object cannot convert to a string
    Given the platform answers "POST /api/services" with status 500 and the JSON body {"message": {"toString": 1}}
    When I call api.post on "/api/services" with name "orders"
    Then fetch is called 1 time
    And the call rejects with an ApiClientError with status 500 and message "Server error"
    And no timer is left pending

  @api @regression @edge-case
  Scenario: [320.6] Report "Server error" for a 5xx response whose message is not a string
    Given the platform answers "GET /api/services" with status 502 and the JSON body {"message": ["a", "b"]} on every attempt
    When I call api.get on "/api/services"
    Then fetch is called 3 times
    And the call rejects with an ApiClientError with status 502 and message "Server error"

  @api @regression @negative
  Scenario: [320.7] Create no second repository when the create-repo POST fails with a connection reset
    Given the connection drops for "POST /api/github/repos" with the error "read ECONNRESET"
    When I call githubApi.createRepo with connection "conn-1" and service name "orders"
    Then "POST /api/github/repos" is sent 1 time
    And the call rejects with an ApiClientError with status 0 and message "read ECONNRESET"

  @api @regression @edge-case
  Scenario: [320.8] Report the string error field when the 5xx message is not a string
    Given the platform answers "POST /api/services" with status 503 and the JSON body {"message": {"code": "E1"}, "error": "Upstream down"}
    When I call api.post on "/api/services" with name "orders"
    Then fetch is called 1 time
    And the call rejects with an ApiClientError with status 503 and message "Upstream down"

  @api @regression @edge-case
  Scenario: [320.9] Report the string message before the string error field in a 5xx response
    Given the platform answers "POST /api/services" with status 503 and the JSON body {"message": "Service unavailable", "error": "Upstream down"}
    When I call api.post on "/api/services" with name "orders"
    Then fetch is called 1 time
    And the call rejects with an ApiClientError with status 503 and message "Service unavailable"

  @api @regression @edge-case
  Scenario: [320.10] Report "Server error" when the 5xx message is not a string and the error field is empty
    Given the platform answers "POST /api/services" with status 503 and the JSON body {"message": {"code": "E1"}, "error": ""}
    When I call api.post on "/api/services" with name "orders"
    Then fetch is called 1 time
    And the call rejects with an ApiClientError with status 503 and message "Server error"

  @api @regression @positive
  Scenario: [320.11] Retry a DELETE that fails with a network error up to the retry limit
    Given the connection drops for "DELETE /api/services/svc-1" with the error "fetch failed" on every attempt
    When I call api.delete on "/api/services/svc-1"
    Then fetch is called 3 times
    And the call rejects with an ApiClientError with status 0 and message "fetch failed"

  @api @critical @negative
  Scenario: [320.12] Send a POST once when the 4xx message object cannot convert to a string
    Given the platform answers "POST /api/services" with status 400 and the JSON body {"message": {"toString": 1}}
    When I call api.post on "/api/services" with name "orders"
    Then fetch is called 1 time
    And the call rejects with an ApiClientError with status 400 and message "Request failed"

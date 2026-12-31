@issue-493
Feature: Storage application tokens in generated Python services
  As a developer of a Python service with declared storage buckets
  I want the service to sign its own token for each storage request
  So that the file tools operate with any sign-in provider and the sign-in token stays in the service

  Background:
    Given a generated Python service with a "jwt" auth block and the storage bucket "invoices" is running
    And APSO_STORAGE_CONFIG has workspace "1", service "2" and environment "staging"
    And APSO_STORAGE_SIGNING_KEY is a P-256 private key in PKCS#8 PEM format
    And the sign-in provider signs user tokens with a different P-256 key
    And the storage API stub accepts only a token that the storage signing key signed
    And "user_1" is a signed-in user with the tenant claim "1"

  @e2e @smoke @positive
  Scenario: [493.1] Use the file tools when the sign-in key differs from the storage signing key
    Given the user token has no serviceId claim and no environmentId claim
    When "user_1" calls upload_file with bucket "invoices", name "a.bin", an attemptId UUID and the bytes 00 FF 80
    Then the result has an object ID and a version ID
    When "user_1" calls list_files with bucket "invoices"
    Then the result has the name "a.bin" and that version ID
    When "user_1" calls download_file with that object ID and version ID
    Then contentBase64 decodes to the bytes 00 FF 80
    When "user_1" calls delete_file with that object ID and version ID
    Then the tool result has success true
    And the stub stores no file

  @e2e @critical @positive
  Scenario: [493.2] Sign each storage request with a 60 second token
    When "user_1" calls list_files two times with bucket "invoices"
    Then the stub receives 2 requests with an ES256 "ApsoApplication" token that the storage signing key signed
    And each token has issuer "apso:service:2:staging" and audience "apso-storage"
    And each token has subject "user_1" and tenantId "default"
    And each token has serviceId "2" and environmentId "staging"
    And each token has no other claim than iss, aud, sub, serviceId, environmentId, tenantId and exp
    And each token expires after the request, and 60 seconds or less after it
    And the two tokens are different

  @e2e @critical @security
  Scenario: [493.3] Keep the sign-in token and the signing key in the service
    Given the stub permits the operator token "operator-1"
    When "user_1" calls upload_file, list_files, download_file, create_file_link and delete_file
    Then no stub request contains the sign-in token of "user_1"
    And the link request has the header "Authorization" equal to "Bearer operator-1" and has no application token
    And no generated file, service log line, tool result or stub request contains the signing key
    And no service log line or tool result contains an application token

  @e2e @critical @security
  Scenario: [493.4] Refuse a caller without a verified sign-in token
    When a client sends no credential to "/mcp"
    Then the response status is 401
    When a client sends a token with the sign-in issuer that the storage signing key signed
    Then the response status is 401
    When a client sends a valid application token of the service as its Bearer token
    Then the response status is 401
    And the stub receives no request

  @e2e @critical @negative
  Scenario Outline: [493.5] List no storage tools without a valid storage signing key
    Given an entity in .apsorc has mcp set to true
    And APSO_STORAGE_CONFIG is valid
    And APSO_STORAGE_SIGNING_KEY is <value>
    When "user_1" lists the tools on "/mcp"
    Then the tools include the entity tools and no storage tool
    And the service log has 1 line that says "[apso] The storage tools are off. Absent, not valid or without a bucket from .apsorc: APSO_STORAGE_SIGNING_KEY"
    And the service log does not contain the value of APSO_STORAGE_SIGNING_KEY

    Examples:
      | value                    |
      | absent                   |
      | the text "private-value" |
      | an RSA private key       |
      | a P-384 private key      |
      | a P-256 public key       |

  @e2e @regression @negative
  Scenario: [493.6] Return the storage error when a different key signed the token
    Given APSO_STORAGE_SIGNING_KEY is a valid P-256 private key that the stub does not trust
    When "user_1" calls list_files with bucket "invoices"
    Then the tool result is an error that says "HTTP 401"
    And the stub receives 1 request

  @e2e @regression @negative
  Scenario: [493.7] Name each incorrect storage variable in one log line
    Given APSO_STORAGE_CONFIG and APSO_STORAGE_SIGNING_KEY are absent
    When the service starts
    Then the service log has 1 line that says "[apso] The storage tools are off. Absent, not valid or without a bucket from .apsorc: APSO_STORAGE_CONFIG, APSO_STORAGE_SIGNING_KEY"
    And the tools on "/mcp" do not include a storage tool

  @e2e @regression @edge-case
  Scenario: [493.8] Use the file tools with an RS256 sign-in provider
    Given the auth block has no algorithms setting and the sign-in provider signs user tokens with an RSA key
    When "user_1" calls list_files with bucket "invoices"
    Then the tool result has no error
    And the stub receives 1 request with an ES256 "ApsoApplication" token that the storage signing key signed

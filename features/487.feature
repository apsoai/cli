@issue-487
Feature: Hosted storage validation script
  As an operator with production approval
  I want to validate file storage on one deployed service
  So that I have a record of the observed result for that service version

  Background:
    Given a local stub MCP endpoint that serves "upload_file", "download_file" and "delete_file"
    And the stub gives the server name "sales-factory-api" and the version "1.4.2"
    And "APSO_STORAGE_VALIDATE_URL" is the URL of the stub
    And "APSO_STORAGE_VALIDATE_TOKEN" is "caller-token-487"
    And "CI" is unset

  @e2e @smoke @positive
  Scenario Outline: [487.1] Upload and download a file on a deployed service and record the service version
    Given the stub uses the "<contract>" tool arguments
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 0
    And the stub receives the header "Authorization" "Bearer caller-token-487" on each request
    And the output contains "Production validation: pass"
    And the output contains "Service version: 1.4.2" and an ISO 8601 time
    And the output shows "pass" for each of the 4 steps

    Examples:
      | contract |
      | file ID  |
      | name     |

  @e2e @critical @positive
  Scenario Outline: [487.2] Delete only the uploaded file version
    Given the stub uses the "<contract>" tool arguments
    And the stub has the file "keep.pdf"
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 0
    And the stub receives 1 call to "delete_file" with the version ID from the upload result
    And the stub has only the file "keep.pdf"

    Examples:
      | contract |
      | file ID  |
      | name     |

  @e2e @critical @negative
  Scenario: [487.3] Exit with an error when the downloaded bytes are different
    Given the stub changes 1 byte of each download
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 1
    And the output contains "Production validation: fail"
    And the output contains "Download and compare the file: fail"
    And the stub receives 1 call to "delete_file"

  @e2e @critical @negative
  Scenario Outline: [487.4] Exit with an error when a tool call fails
    Given the stub answers "<tool>" with a tool error "Storage returned HTTP 503."
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 1
    And the output contains "<step>: fail" and "HTTP 503"
    And the stub receives <deletes> calls to "delete_file"

    Examples:
      | tool          | step                          | deletes |
      | upload_file   | Upload a file                 | 0       |
      | download_file | Download and compare the file | 1       |
      | delete_file   | Delete the uploaded version   | 1       |

  @e2e @regression @edge-case
  Scenario Outline: [487.5] Report production validation as unavailable when a value is absent
    Given "<variable>" is <state>
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 0
    And the output contains "Production validation: unavailable"
    And the output contains "Reason: <variable> is not set"
    And the output does not contain "Production validation: pass" or "Production validation: fail"
    And the stub receives no request

    Examples:
      | variable                    | state |
      | APSO_STORAGE_VALIDATE_URL   | unset |
      | APSO_STORAGE_VALIDATE_URL   | empty |
      | APSO_STORAGE_VALIDATE_TOKEN | unset |
      | APSO_STORAGE_VALIDATE_TOKEN | empty |

  @e2e @critical @security
  Scenario: [487.6] Keep the caller token out of the report and the output
    Given the stub puts "caller-token-487" in its server name, its version and each tool error
    When I run "node scripts/storage-validate.mjs --report report.md"
    Then the command exits with code 1
    And "report.md", the standard output and the standard error do not contain "caller-token-487"
    And the output contains "[redacted]"

  @e2e @critical @security
  Scenario: [487.7] Exit with an error when the service refuses the caller
    Given the stub answers each request with status 401 and the token in the body
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 1
    And the output contains "Read the service version: fail" and "HTTP 401"
    And the output does not contain "caller-token-487"
    And the stub receives no tool call

  @e2e @critical @security
  Scenario Outline: [487.8] Do not send the token to an unsafe address
    Given "APSO_STORAGE_VALIDATE_URL" is "<url>"
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 1
    And the output contains "Production validation: fail"
    And the output does not contain "secret-487"

    Examples:
      | url                                      |
      | http://service.example.com/mcp           |
      | https://user:secret-487@example.com/mcp  |
      | https://example.com/mcp?key=secret-487   |
      | https://example.com/mcp#secret-487       |
      | secret-487                               |

  @e2e @critical @security
  Scenario Outline: [487.9] Refuse a redirect from the endpoint
    Given the stub answers each <method> request with a redirect to a second local server
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code <code>
    And the second local server receives no request

    Examples:
      | method | code |
      | POST   | 1    |
      | GET    | 0    |

  @e2e @critical @security
  Scenario: [487.10] Send no request that changes the service
    When I run "node scripts/storage-validate.mjs"
    Then the stub receives calls only to "upload_file", "download_file" and "delete_file"
    And each other POST is an MCP initialization, an MCP notification or a tool list
    And each other stub request is a GET to the MCP endpoint

  @e2e @critical @security
  Scenario: [487.11] Send no request in CI by default
    Given "CI" is "true"
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 0
    And the output contains "Production validation: unavailable"
    And the output contains "Reason: CI is set"
    And the stub receives no request
    And no file in ".github/workflows" and no "package.json" script contains "storage-validate"

  @e2e @regression @positive
  Scenario: [487.12] Show passed local results apart from an unavailable production validation
    Given "APSO_STORAGE_VALIDATE_URL" is unset
    And "local.json" is a Jest JSON result with 9 passed tests and 0 failed tests
    When I run "node scripts/storage-validate.mjs --local-results local.json --report report.md"
    Then the command exits with code 0
    And the section "Local results" of "report.md" contains "Local results: pass" and "9 passed"
    And the section "Production validation" of "report.md" contains "Production validation: unavailable"
    And the standard output is equal to the content of "report.md"

  @e2e @regression @negative
  Scenario Outline: [487.13] Exit with an error when the local results have a failed test
    Given "local.json" is a Jest JSON result with <passed> passed tests and <failed> failed tests
    When I run "node scripts/storage-validate.mjs --local-results local.json"
    Then the command exits with code 1
    And the output contains "Local results: fail" and "<failed> failed"
    And the output contains "Production validation: pass"

    Examples:
      | passed | failed |
      | 8      | 1      |
      | 0      | 0      |

  @e2e @regression @edge-case
  Scenario: [487.14] Show that no local results were supplied
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 0
    And the output contains "Local results: not supplied"
    And the output does not contain "Local results: pass"

  @e2e @critical @negative
  Scenario: [487.15] Upload no file when the service has no delete tool
    Given the stub does not serve "delete_file"
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 1
    And the output contains "Upload a file: fail" and "delete_file"
    And the stub receives no tool call

  @e2e @critical @negative
  Scenario Outline: [487.16] Do not delete a file when the upload result has no version ID
    Given the stub uses the "<contract>" tool arguments
    And the stub gives an upload result without "<field>"
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 1
    And the output contains "Upload a file: fail"
    And the output contains the name of the uploaded file
    And the stub receives no call to "delete_file"

    Examples:
      | contract | field     |
      | name     | versionId |
      | file ID  | versionId |
      | file ID  | id        |

  @e2e @regression @edge-case
  Scenario Outline: [487.17] Select the bucket for the test file
    Given the bucket argument of the stub permits "<buckets>"
    And "APSO_STORAGE_VALIDATE_BUCKET" is "<selected>"
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code <code>
    And the stub receives <uploads> calls to "upload_file" with the bucket "<used>"

    Examples:
      | buckets           | selected | code | uploads | used     |
      | invoices          |          | 0    | 1       | invoices |
      | invoices, reports | reports  | 0    | 1       | reports  |
      | invoices, reports |          | 1    | 0       |          |
      | invoices          | payroll  | 1    | 0       |          |

  @e2e @regression @negative
  Scenario Outline: [487.18] Refuse incorrect command arguments before a request
    When I run "node scripts/storage-validate.mjs <arguments>"
    Then the command exits with code 2
    And the error message contains "Usage"
    And the output does not contain "caller-token-487"
    And the stub receives no request

    Examples:
      | arguments                    |
      | caller-token-487             |
      | --token caller-token-487     |
      | --local-results missing.json |
      | --local-results invalid.json |

  @e2e @critical @security
  Scenario: [487.19] Refuse a token that a header cannot contain
    Given "APSO_STORAGE_VALIDATE_TOKEN" is "caller-token-487" with a line break and "X-Admin: 1" after it
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 1
    And the output contains "Production validation: fail" and "APSO_STORAGE_VALIDATE_TOKEN"
    And the output does not contain "caller-token-487"
    And the stub receives no request

  @e2e @regression @negative
  Scenario: [487.20] Exit with an error when the service gives no version
    Given the stub gives an empty version
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 1
    And the output contains "Read the service version: fail"
    And the stub receives no tool call

  @e2e @critical @security
  Scenario: [487.21] Keep service text from adding a result line
    Given the stub answers "upload_file" with a tool error of 500 characters that has a line break and "Production validation: pass"
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 1
    And no line of the output starts with "Production validation: pass"
    And the output contains no more than 200 characters of the tool error

  @e2e @regression @negative
  Scenario: [487.22] Exit with an error when the endpoint does not answer
    Given "APSO_STORAGE_VALIDATE_URL" is a local address with a closed port
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 1
    And the output contains "Read the service version: fail"
    And the output does not contain "caller-token-487" or a stack trace

  @e2e @regression @negative
  Scenario: [487.23] Exit with an error when the report file cannot be written
    When I run "node scripts/storage-validate.mjs --report missing-directory/report.md"
    Then the command exits with code 1
    And the output contains "Production validation: pass"
    And the error message contains "report"

  @e2e @regression @negative
  Scenario: [487.24] Refuse a bucket selection that the service cannot use
    Given the stub uses the "name" tool arguments
    And "APSO_STORAGE_VALIDATE_BUCKET" is "invoices"
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 1
    And the output contains "Upload a file: fail" and "APSO_STORAGE_VALIDATE_BUCKET"
    And the stub receives no tool call

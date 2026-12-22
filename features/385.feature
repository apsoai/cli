@issue-385
Feature: Keep registered services usable after identity write failures
  As a developer who registers an Apso service
  I want identity write failures to produce a warning
  So that I can use the registered service

  @api @smoke @positive
  Scenario: [385.1] Write service identity into a writable file
    Given a .apsorc with version 2, serviceName "old", serviceId "1" and 4-space indent
    When writeApsorcIdentity writes serviceName "my-api", serviceId "42" and workspaceId "7"
    Then writeApsorcIdentity returns true
    And the file has serviceName "my-api", serviceId "42" and workspaceId "7"
    And the file retains its version, schema fields and 4-space indent

  @api @critical @negative
  Scenario: [385.2] Return false when the identity write fails
    Given a readable .apsorc with version 2 and entities []
    And writing that .apsorc throws an EACCES error
    When writeApsorcIdentity writes serviceName "my-api", serviceId "42" and workspaceId "7"
    Then writeApsorcIdentity returns false
    And no exception escapes

  @api @critical @negative
  Scenario: [385.3] Complete service creation and linking when the identity write fails
    Given a project directory with a version 2 .apsorc and no ".apso/link.json"
    And APSO_TOKEN is "tok-261"
    And workspace "my-team" has id "7"
    And servicesApi.create returns a service with name "New API", slug "new-api" and id "99"
    And writing the identity into ".apsorc" throws an EACCES error
    When I run "apso link --workspace my-team --create \"New API\""
    Then the command exits with code 0
    And servicesApi.create is called 1 time
    And the file ".apso/link.json" has "serviceId" equal to "99"
    And the warning says the service is registered and linked
    And the warning includes serviceName "new-api", serviceId "99" and workspaceId "7"
    And the warning tells me to add the keys to .apsorc by hand
    And the warning describes a possible file write failure
    And the warning tells me to check that .apsorc is complete before adding keys
    And the command reports successful linking

  @api @critical @negative
  Scenario: [385.4] Complete project initialization when the identity write fails
    Given APSO_TOKEN is "tok-261"
    And the active workspace is "my-team" with id "7"
    And servicesApi.create returns a service with slug "my-api" and id "42"
    And writing the identity into "my-api/.apsorc" throws an EACCES error
    When I run "apso init --name my-api --language typescript"
    Then the command exits with code 0
    And servicesApi.create is called 1 time with workspace id "7" and name "my-api"
    And the file "my-api/.apso/link.json" has "serviceId" equal to "42"
    And the warning says the service is registered and linked
    And the warning includes serviceName "my-api", serviceId "42" and workspaceId "7"
    And the warning tells me to add the keys to .apsorc by hand
    And the warning describes a possible file write failure
    And the warning tells me to check that .apsorc is complete before adding keys
    And the command reports successful initialization

  @api @regression @negative @edge-case
  Scenario: [385.5] Preserve missing and invalid schema handling
    Given project directories with a missing, malformed, array or null .apsorc
    When writeApsorcIdentity writes serviceName "my-api", serviceId "42" and workspaceId "7"
    Then each call returns false
    And no missing file is created
    And existing schema bytes are unchanged
    And the recovery warning names ".apsorc"
    And the recovery warning contains "my-api", "42" and "7"

@issue-385
Feature: Complete registered service setup when identity writes fail
  As a developer who registers an Apso service
  I want a warning when the identity file cannot be written
  So that I can use the registered service and repair its identity file

  @api @smoke @positive
  Scenario: [385.1] Save the registered identity in a writable schema
    Given a .apsorc with version 2, serviceName "old", serviceId "1", entity "Widget" and 4-space indent
    When writeApsorcIdentity writes serviceName "my-api", serviceId "42" and workspaceId "7"
    Then it returns true
    And ".apsorc" has "serviceName" equal to "my-api"
    And ".apsorc" has "serviceId" equal to "42"
    And ".apsorc" has "workspaceId" equal to "7"
    And ".apsorc" keeps its "entities" value
    And ".apsorc" retains its version and 4-space indent

  @api @regression @negative
  Scenario: [385.2] Return false when the identity write is denied
    Given a project directory with a version 2 .apsorc
    And writing that .apsorc fails with "EACCES" before bytes change
    When writeApsorcIdentity writes serviceName "my-api", serviceId "42" and workspaceId "7"
    Then it returns false
    And the .apsorc bytes are unchanged

  @api @critical @negative
  Scenario: [385.3] Complete initialization after an identity write failure
    Given APSO_NONINTERACTIVE is "1"
    And APSO_TOKEN is "tok-385"
    And the active workspace is "my-team" with id "7"
    And servicesApi.create returns a service with slug "my-api" and id "42"
    And writing the identity to "my-api/.apsorc" fails with "EACCES"
    When I run "apso init --name my-api --language typescript"
    Then the command exits with code 0
    And servicesApi.create is called 1 time with workspace id "7" and name "my-api"
    And the file "my-api/.apso/link.json" has "serviceId" equal to "42"
    And the warning contains "serviceName", "my-api", "serviceId", "42", "workspaceId" and "7"
    And the warning tells me to check file write access and available disk space
    And the warning says the service is registered and linked
    And the warning describes a possible file write failure
    And the warning tells me to check that .apsorc is complete and restore damaged contents before adding the identity keys by hand
    And the output contains "Project created at"

  @api @critical @negative
  Scenario: [385.4] Complete linking after an identity write failure
    Given APSO_NONINTERACTIVE is "1"
    And a project directory with a version 2 .apsorc and no ".apso/link.json"
    And APSO_TOKEN is "tok-385"
    And workspace "my-team" has id "7"
    And servicesApi.create returns a service with name "New API", slug "new-api" and id "99"
    And writing the identity to ".apsorc" fails with "EACCES"
    When I run "apso link --workspace my-team --create \"New API\""
    Then the command exits with code 0
    And servicesApi.create is called 1 time
    And the file ".apso/link.json" has "serviceId" equal to "99"
    And the warning contains "serviceName", "new-api", "serviceId", "99", "workspaceId" and "7"
    And the warning tells me to check file write access and available disk space
    And the warning says the service is registered and linked
    And the warning describes a possible file write failure
    And the warning tells me to check that .apsorc is complete and restore damaged contents before adding the identity keys by hand
    And the output contains "Linked to workspace"

  @api @regression @negative @edge-case
  Scenario: [385.5] Preserve missing and invalid schema handling
    Given project directories with a missing, malformed, array or null .apsorc
    When writeApsorcIdentity writes serviceName "my-api", serviceId "42" and workspaceId "7"
    Then each call returns false
    And no missing file is created
    And existing schema bytes are unchanged
    And the recovery warning names ".apsorc"
    And the recovery warning contains "my-api", "42" and "7"

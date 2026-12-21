@issue-352
Feature: Generate missing Swagger docs on apso dev and list swag init for Go
  As a developer on a new Go project
  I want apso dev to create missing Swagger docs and apso generate to list every required Go step
  So that apso dev compiles and serves GET /health without a manual discovery step

  @e2e @smoke @positive
  Scenario: [352.1] Generate docs/docs.go with go run and start the Go dev server when docs/docs.go is absent
    Given a project directory with a version 2 .apsorc with language "go" and no "docs/docs.go" file
    And "swag" is not on PATH
    When I run "apso dev"
    Then "apso dev" spawns "go" with arguments "run github.com/swaggo/swag/cmd/swag@latest init -g cmd/main.go -o docs"
    And "apso dev" spawns that swag step before "npm run db" and before "go run cmd/main.go"
    And "apso dev" spawns "go" with arguments "run cmd/main.go" after the swag step exits 0

  @e2e @critical @positive
  Scenario: [352.2] Serve GET /health with status 200 on a new Go project
    Given a project directory made by scripts/new-test-project.mjs with "--name app-go --language go"
    And an entity is added to ".apsorc"
    And "apso generate" and "go mod tidy" exited 0
    And "docs/docs.go" does not exist
    When I run "apso dev"
    And I send "GET /health" to the local Go server
    Then the file "docs/docs.go" exists
    And the response status is 200
    And the response JSON has "status" equal to "ok"

  @e2e @critical @edge-case
  Scenario: [352.3] Skip the swag step when docs/docs.go already exists
    Given a project directory with a version 2 .apsorc with language "go" and an existing "docs/docs.go" file
    When I run "apso dev"
    Then "apso dev" does not spawn "swag"
    And "apso dev" does not spawn "go" with arguments containing "github.com/swaggo/swag/cmd/swag@latest"
    And "apso dev" spawns "go" with arguments "run cmd/main.go"

  @e2e @critical @negative
  Scenario: [352.4] Stop apso dev and show the swag command when the swag step fails
    Given a project directory with a version 2 .apsorc with language "go" and no "docs/docs.go" file
    And "swag" is not on PATH
    And the swag command exits with code 1
    When I run "apso dev"
    Then the command fails
    And the error message contains "go run github.com/swaggo/swag/cmd/swag@latest init -g cmd/main.go -o docs"
    And "apso dev" does not spawn "npm run db"
    And "apso dev" does not spawn "go run cmd/main.go"

  @e2e @smoke @positive
  Scenario: [352.5] List go mod tidy and swag init in apso generate output for Go
    Given a project directory with a version 2 .apsorc with language "go" and entity "Widget"
    When I run "apso generate --skip-format"
    Then the command exits with code 0
    And stdout contains "go mod tidy"
    And stdout contains "go run github.com/swaggo/swag/cmd/swag@latest init -g cmd/main.go -o docs"
    And stdout contains "swag init -g cmd/main.go -o docs"

  @api @regression @edge-case
  Scenario: [352.6] Use the local swag binary when swag is on PATH and docs/docs.go is absent
    Given a project directory with a version 2 .apsorc with language "go" and no "docs/docs.go" file
    And "swag" is on PATH
    When I run "apso dev"
    Then "apso dev" spawns "swag" with arguments "init -g cmd/main.go -o docs"
    And "apso dev" does not spawn "go" with arguments containing "github.com/swaggo/swag/cmd/swag@latest"
    And "apso dev" spawns "go" with arguments "run cmd/main.go" after the swag step exits 0

  @api @critical @negative
  Scenario: [352.7] Stop apso dev when a signal stops the swag step
    Given a project directory with a version 2 .apsorc with language "go" and no "docs/docs.go" file
    And "swag" is not on PATH
    And the swag child closes with code null and signal "SIGTERM"
    When I run "apso dev"
    Then the command fails
    And the error message contains "go run github.com/swaggo/swag/cmd/swag@latest init -g cmd/main.go -o docs"
    And the error message contains "SIGTERM"
    And "apso dev" does not spawn "npm run db"
    And "apso dev" does not spawn "go run cmd/main.go"

  @api @critical @negative
  Scenario: [352.8] Stop apso dev and remove the child when swag spawn emits an error event
    Given a project directory with a version 2 .apsorc with language "go" and no "docs/docs.go" file
    And "swag" is not on PATH
    And spawning "go" emits an error event with message "spawn go ENOENT"
    When I run "apso dev"
    Then the command fails
    And the error message contains "go run github.com/swaggo/swag/cmd/swag@latest init -g cmd/main.go -o docs"
    And the error message contains "spawn go ENOENT"
    And "Dev" removes the failed child from "this.children"
    And "apso dev" does not spawn "npm run db"
    And "apso dev" does not spawn "go run cmd/main.go"

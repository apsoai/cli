# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Field shorthands (apsoai/cli#296).** A field can set `values` (text,
  varchar or string), `min` and `max` (integer, float, decimal, numeric),
  `minLength` and `maxLength` (text, varchar or string), and an optional
  `checkName`. Each field with a shorthand gets one CHECK constraint in the
  TypeScript entity, the migrations, the Python model and the Go schema sync.
  TypeScript create and update requests get `@IsIn`, `@Min`, `@Max`,
  `@Length`, `@MinLength` or `@MaxLength`, and the create, update and
  replace routes of that entity check the body with a ValidationPipe, so a
  value outside the rule gets a 400 even in a service scaffolded before the
  template's global pipe. `apso test smoke` picks sample values that meet the
  rules, and `apso migrate` maps a removed text value before a narrower
  column length is applied. `apso schema lint`, `apso schema validate`, `apso generate`
  and the MCP tools report FIELD_SHORTHAND_TYPE, FIELD_SHORTHAND_NAME,
  FIELD_SHORTHAND_EMPTY_VALUES and FIELD_SHORTHAND_RANGE. `values` on an enum
  field is unchanged. A `values` list on a text field was ignored before and
  is now enforced; `values: []` on a text field is an error, and on any other
  non-enum field it is still ignored.

### Changed
- **Domain events (`emitEvents`) realigned to the Apso Distribution Model
  (apsoai/cli#91).** The CLI no longer generates the domain-event engine
  (`DomainEvent` entity, subscriber, mapper, relay, and `DomainEventsModule`)
  into `autogen/events/`. Instead, when at least one entity opts in via
  `emitEvents`, the generator emits a single schema-derived manifest at
  `autogen/events/event-emitting.entities.ts` that exports
  `EVENT_EMITTING_ENTITIES` (the opted-in entity classes) and
  `EVENT_EMITTING_ENTITY_NAMES`. The runtime engine now ships in the
  `@apso/domain-events` library (see apsoai/apso-packages#3) and is wired into
  the application by the `domain-events` skill.

### Fixed
- **MCP endpoint of a deployed Go service (apsoai/cli#495).** `/mcp` and
  `/mcp/internal` answer requests for the public host name of a hosted
  service. Before, the MCP SDK refused them with a 403 "invalid Host header".
  The sign-in check is unchanged, and the localhost protection stays on where
  the service is not hosted. `apso generate` also requires
  `github.com/modelcontextprotocol/go-sdk` at `v1.9.1` or later in `go.mod`.
  Regenerate the service, run `go mod tidy` and deploy it again.

### Migration
- Replace the previously generated engine under `autogen/events/` by installing
  `@apso/domain-events` and running the `domain-events` skill to wire the
  library's `DomainEventsModule`. The `.apsorc` `emitEvents` flag (per-entity or
  top-level default) is unchanged and now drives only the manifest.

## [0.8.3] - 2025-12-01

### Added
- TypeDoc generation support for API documentation
- Python/FastAPI service template support
- Go/Gin service template support

### Fixed
- Enum generation improvements for entity fields
- Template rendering edge cases

## [0.8.0] - 2025-06-01

### Added
- Multi-language support: TypeScript/NestJS, Python/FastAPI, Go/Gin
- BetterAuth integration for authentication scaffolding
- Data scoping and multi-tenancy support
- Input validation generation from schema constraints

## [0.7.0] - 2025-01-01

### Added
- GraphQL resolver generation
- Relationship scaffolding (OneToMany, ManyToOne, OneToOne, ManyToMany)
- Index generation from schema definitions
- Enum type support

## [0.6.0] - 2024-06-01

### Added
- Initial public release
- NestJS/TypeScript service scaffolding from `.apsorc` schema
- REST API endpoint generation
- TypeORM entity generation
- Database migration support

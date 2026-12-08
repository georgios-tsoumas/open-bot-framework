# Dependency security maintenance

The dependency-security workflow audits the root workspace lockfile and the separately built client lockfile on pull requests, pushes to develop, and daily. Any reported severity fails the job. An audit-service error also fails the job; it must not be interpreted as a clean scan. Make the `Dependency security / audit` job a required branch-protection check in each repository. Committing the workflow alone does not configure branch protection.

Dependabot is configured for weekly npm and GitHub Actions updates. Enable the dependency graph, Dependabot alerts and security updates in each repository's GitHub settings; the configuration file does not enable those repository settings. Review and test update PRs before merging. Do not ignore or dismiss an alert merely to pass CI.

## Runtime and upgrade notes

This update moves the framework to Nest 12 and its companion packages. The application remains CommonJS and TypeORM stays on 0.3.x; no entities or migrations are changed. Runtime/build tooling requires Node 22.22.3 or newer on the supported LTS lines. The Jest 30 suite requires Node 24.9+ and runs with experimental VM modules for Nest's ESM dependencies; CI uses Node 24. Use Node 24 LTS for local development and tests.

TypeScript 6 configuration explicitly retains the previous strictness settings, declares Node/Jest types, and replaces deprecated `baseUrl` resolution with a `src/*` mapping. The numeric trusted-proxy hop count is expressed as Fastify's supported predicate, preserving the existing hop limit.

The client keeps React 18, upgrades React Router to 7 and Vite to 7, and explicitly retains the previous browser build targets. Both client installation paths are checked because Docker builds the client independently of the root workspace.

The startup banner was restored verbatim from Git history in this update. It has since been removed: every role now writes ECS JSON only (see `docs/obf-stack-deployment.md`, "Log format and Elastic APM").

## S3-compatible uploads

The AWS S3 SDK replaces the MinIO SDK. Existing `STORAGE_ENDPOINT`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`, `STORAGE_REGION_S3` and `STORAGE_FORCE_S3_PATH_STYLE` settings remain in use. Path-style access remains the default. Region defaults to `us-east-1`; set the actual region explicitly for AWS S3 or region-sensitive endpoints. Unlike MinIO's old client, the S3 client does not discover the bucket region before upload.

Attachment URLs, object-key generation, MIME types and uploaded bytes are preserved. Optional request checksums are disabled for PutObject to preserve raw bodies for S3-compatible endpoints; required checksums remain enabled. HTTP-level tests cover signed uploads and rejected uploads.

## Temporary dependency overrides

Some upstream packages still pin vulnerable transitive versions. Overrides select patched glob/minimatch releases for the CLI, test tooling and TypeORM, and patched uuid/zod for the development-only Bot Framework schema package. OBF consumes the schema package for TypeScript activity types, not runtime schema validation. Do not use its runtime validators without checking compatibility with the overridden Zod major. Recheck these overrides with each maintenance update and remove them when upstream ranges include patched versions. Do not broaden an override without build, test and API compatibility evidence.

## Routine process

- Triage critical alerts within one day and high alerts within three working days; identify the affected execution path and assign an owner.
- Fix runtime, browser and build dependencies; development dependencies can execute in CI and must not be ignored.
- Require clean installs, backend/client builds, launcher tests and Redis/Kafka integration tests before merging coordinated upgrades.
- Test protocol behavior with isolated services. Production load tests are not a prerequisite for dependency maintenance.
- Treat a clean npm audit as evidence about known package advisories, not a complete application or container security assessment. Container image and application-code review remain separate work.

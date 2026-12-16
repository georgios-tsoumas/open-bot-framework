# Open Bot Framework

**A self-hosted, open-source emulator of Microsoft Bot Framework's Direct Line and Bot Connector APIs, written in TypeScript on NestJS.**

[![Tests](https://github.com/georgios-tsoumas/open-bot-framework/actions/workflows/test.yml/badge.svg?branch=develop)](https://github.com/georgios-tsoumas/open-bot-framework/actions/workflows/test.yml)
[![Dependency security](https://github.com/georgios-tsoumas/open-bot-framework/actions/workflows/security.yml/badge.svg?branch=develop)](https://github.com/georgios-tsoumas/open-bot-framework/actions/workflows/security.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-22.22.3%2B%20%7C%2024.15%2B%20%7C%2026%2B-339933?logo=node.js&logoColor=white)](.nvmrc)
[![TypeScript](https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![NestJS](https://img.shields.io/badge/NestJS-12-E0234E?logo=nestjs&logoColor=white)](https://nestjs.com)

Open Bot Framework (OBF) lets Direct Line clients such as [Bot Framework Web Chat](https://github.com/microsoft/BotFramework-WebChat) and [DirectLineJS](https://github.com/microsoft/BotFramework-DirectLineJS) talk to your bot without Azure Bot Service. It issues Direct Line tokens, accepts user activities, delivers them to your bot's HTTP endpoint through Kafka with per-conversation ordering, accepts the bot's Bot Connector style replies, and streams them back to clients over WebSockets.

OBF 2.0 runs the API, the Kafka dispatch worker and the WebSocket gateway as three isolated Node processes in one container. `npm run start:prod` and the Docker default supervise the complete stack; scale whole pods together. Per-conversation FIFO and the Direct Line acknowledgement contract are preserved.

## Table of contents

- [Why OBF](#why-obf)
- [Features](#features)
- [Architecture](#architecture)
  - [Components](#components)
  - [Message lifecycle](#message-lifecycle)
- [Project structure](#project-structure)
- [Getting started](#getting-started)
  - [Prerequisites](#prerequisites)
  - [1. Clone and install](#1-clone-and-install)
  - [2. Start the dependencies](#2-start-the-dependencies)
  - [3. Configure](#3-configure)
  - [4. Build and run](#4-build-and-run)
  - [5. Register a bot and a Web Chat channel](#5-register-a-bot-and-a-web-chat-channel)
  - [6. Connect your bot](#6-connect-your-bot)
  - [7. Connect a Direct Line client](#7-connect-a-direct-line-client)
  - [Run the full stack with Docker Compose](#run-the-full-stack-with-docker-compose)
- [Configuration](#configuration)
- [API reference](#api-reference)
- [Deployment and scaling](#deployment-and-scaling)
- [Testing](#testing)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Code of conduct](#code-of-conduct)
- [Security](#security)
- [License](#license)
- [Acknowledgements](#acknowledgements)

## Why OBF

Bots and chat front ends built for Microsoft Bot Framework expect two HTTP surfaces: **Direct Line 3.0** for clients and the **Bot Connector** API for the bot's replies. Normally both are provided by Azure Bot Service. OBF implements the parts of those surfaces that a Web Chat style integration needs, so you can:

- keep conversations and attachments on infrastructure you control,
- run the full client-to-bot loop locally or in your own Kubernetes cluster,
- manage bots, bot credentials and Web Chat channels through a small admin UI and REST API.

## Features

- **Direct Line 3.0 client API**: token generation and refresh, conversation start and reconnect, sending activities, multipart attachment upload, and a WebSocket activity stream with watermark-based replay.
- **Bot Connector style callbacks**: bots reply with `POST /v3/conversations/{id}/activities/{activityId}` or send proactively with `POST /v3/conversations/{id}/activities`, authenticated by a client-credentials token from `POST /oauth2/v2.0/token`.
- **Direct Line acknowledgement contract**: a user `POST` returns `200 {"id": "..."}` only after the bot's HTTP endpoint acknowledges the activity; bot errors and timeouts return `502 BotError`.
- **Kafka dispatch with per-conversation FIFO**: activities are keyed by conversation ID; a bounded scheduler keeps one in-flight send per conversation while different conversations run concurrently.
- **Ordered at-least-once retries** for `429`, `5xx` and transient network failures, with jittered exponential backoff and `Retry-After` support.
- **Shared backpressure**: optional per-endpoint rate and burst budget shared across all worker replicas, plus a shared cooldown after bot `429`/`503`.
- **Experimental adaptive delivery** (opt-in): learns a per-bot sending rate from actual reply delay and failure rate. Enabling it includes reply-pressure protection and bounded recovery toward recently proven capacity, with optional elastic worker slots.
- **Horizontally scalable gateways**: replies are stored in Redis streams and fanned out by pub/sub, so any replica can receive a bot callback and any gateway can hold the client's socket. Reconnecting clients replay what they missed.
- **Operations dashboard at `/`**: per-connection throughput, actual reply latency, backpressure, decision reasons and fleet capacity, with bounded shared Redis history. See [the dashboard guide](docs/operations-dashboard.md).
- **Advanced live tuning**: review and save per-connection adaptive rate, recovery, backoff and learning settings from each bot’s configuration without a release. Includes persistent revisions, history and a minimum 10 msg/s allowance. See [advanced settings](docs/operations-dashboard.md#advanced-throughput-settings).
- **Admin UI** (React + Vite) served by the API, plus an admin REST API protected by a bcrypt-hashed admin password and JWT.
- **Attachments** stored in any S3-compatible object store.
- **Database agnostic schema**: TypeORM migrations for PostgreSQL and MySQL, run automatically at API startup.
- **Operations ready**: liveness, readiness, load and admission probes, Prometheus metrics, graceful drain on `SIGTERM`, Redis-backed rate limits, ECS JSON logs and optional Elastic APM tracing across all three roles.
- **Testing-only void endpoint**: an in-process dummy bot for exercising the client-facing path without a real bot.

## Architecture

```mermaid
flowchart LR
    client["Web Chat / DirectLineJS client"]
    bot["Your bot<br/>(HTTP endpoint)"]

    subgraph pod["OBF container (one per pod)"]
        sup["Supervisor<br/>scripts/start-stack.cjs"]
        api["API process<br/>REST on :1986"]
        worker["Dispatch worker"]
        gw["WebSocket gateway<br/>on :1992"]
    end

    kafka[("Kafka<br/>dispatch topic")]
    redis[("Redis<br/>streams, pub/sub,<br/>receipts, counters")]
    db[("PostgreSQL or MySQL<br/>bots, credentials, channels")]
    s3[("S3-compatible storage<br/>attachments")]

    client -- "1. POST activity" --> api
    api -- "2. produce, key = conversationId" --> kafka
    kafka -- "3. consume" --> worker
    worker -- "4. POST activity" --> bot
    worker -- "5. receipt, completion, user echo" --> redis
    redis -. "6. wake waiter, HTTP 200 with id" .-> api
    bot -- "7. POST reply to /v3/conversations" --> api
    api -- "8. store and publish" --> redis
    redis -- "9. subscribe" --> gw
    gw -- "10. WebSocket stream" --> client
    api --- db
    api --- s3
    sup -.-> api
    sup -.-> worker
    sup -.-> gw
```

### Components

| Component | Entry point | Responsibility |
| --- | --- | --- |
| Supervisor | `scripts/start-stack.cjs` | Validates ports and public URLs, forks the three roles and waits for readiness. If any child exits, it stops the whole stack and exits nonzero so the orchestrator restarts the container. Coordinates graceful drain on `SIGTERM`. |
| API | `src/main.ts` (`AppModule`) | Direct Line REST API, bot callbacks, token issuing, admin API and UI, attachment upload, combined health and metrics. Produces dispatch records to Kafka and waits for the bot's acknowledgement receipt. Runs database migrations on startup. |
| Dispatch worker | `src/main-worker.ts` (`WorkerModule`) | Kafka consumer. Schedules one send at a time per conversation, applies rate limits, retries and adaptive admission, POSTs activities to the bot, and writes receipts to Redis. |
| WebSocket gateway | `src/main-gateway.ts` (`GatewayModule`) | Serves `/v3/directline/conversations/{id}/stream` on `SOCKET_PORT`, authenticates stream tokens, replays stored activities after the client's watermark, and forwards live activities from Redis pub/sub. Needs only Redis and `JWT_SECRET`. |
| Admin UI | `client/` | React 18 + Vite + Tailwind operations dashboard, bot management, client credentials and Web Chat channels. Built into `client/dist` and served by the API. |
| Redis | external | Activity counters, retained activity streams, pub/sub fan-out, dispatch receipts and admission, conversation ownership, rate-limit counters. |
| Kafka | external | Durable dispatch log. The topic must exist with exactly `KAFKA_DISPATCH_PARTITIONS` partitions; OBF never creates production topics. |
| Database | external | Bots (`OpenBot`), bot client credentials (`OpenBotSecret`) and Web Chat channels (`WebChatChannel`). Only the API connects to it. |
| Object storage | external | Uploaded attachments, via the AWS S3 SDK. Only the API connects to it. |

### Message lifecycle

1. **Token.** Your server exchanges a Web Chat channel secret for a short-lived Direct Line JWT (`POST /v3/directline/tokens/generate`). The token is bound to a bot, a channel and a new conversation ID.
2. **Send.** The client posts an activity. The API assigns an ordered activity ID (`<conversationId>|<sequence>`) from a Redis counter, admits the send against a shared pending limit, and produces a record to Kafka keyed by conversation ID.
3. **Ordered dispatch.** Kafka routes each conversation to one partition. Inside the worker a bounded scheduler keeps a FIFO lane per conversation, so only the head of each lane occupies a bot-call slot while other conversations proceed in parallel. Offsets are committed only through a contiguous prefix of completed records, and a Redis ownership token guards each conversation across workers. See [Kafka dispatch](docs/obf-v2-kafka.md).
4. **Acknowledgement contract.** The worker POSTs the activity to the bot. When the bot returns 2xx, the worker stores a terminal receipt and publishes a completion notification; the waiting API request returns `200 {"id": "..."}` and the user's message is echoed to the stream. Bot errors, timeouts and unconfirmed deliveries return `502 {"error": {"code": "BotError", ...}}`. Queue admission alone never produces a success. See [Kafka dispatch](docs/obf-v2-kafka.md#direct-line-contract).
5. **Retries.** `429`, `5xx` and transient transport failures are retried in order with equal-jitter exponential backoff, within the original send deadline. Delivery is at-least-once, so a bot can see duplicates; the activity ID is sent as an `Idempotency-Key` header on every attempt. See [ordered delivery retries](docs/obf-delivery-retries.md).
6. **Backpressure.** An optional token bucket per bot endpoint is shared by all workers through Redis, and bot `429`/`503` responses trigger a shared cooldown. See [dispatch backpressure](docs/obf-dispatch-backpressure.md).
7. **Adaptive admission (experimental).** When `BOT_ADAPTIVE_ENABLED=true`, OBF probes and learns a per-connection sending rate from actual reply delay and failure fraction, and grants waiting requests FIFO admission tickets across workers. Reply-pressure protection and recovery are included automatically: recently demonstrated capacity survives quiet traffic, while pending LLM replies keep their original deadlines and are never assumed successful. See [adaptive bot delivery](docs/adaptive-bot-delivery.md) and [recovery behavior and measurements](docs/careful-adaptive-delivery.md).
8. **Reply.** The bot authenticates with client credentials and posts its reply to the `serviceUrl` it received (`DIRECTLINE_HOST`). The API stores it in a retained Redis stream and publishes it on the conversation channel.
9. **Stream and replay.** The gateway holding the client's socket forwards the reply. Reconnecting clients send their last watermark and receive everything after it, from any gateway replica. See [multi-instance delivery](docs/multi-instance.md).

## Project structure

```text
.
├── src/
│   ├── main.ts                 # API process entry point
│   ├── main-worker.ts          # Kafka dispatch worker entry point
│   ├── main-gateway.ts         # WebSocket gateway entry point
│   ├── app.module.ts           # API module (TypeORM, admin, Direct Line, health)
│   ├── worker.module.ts        # Worker module
│   ├── gateway.module.ts       # Gateway module
│   ├── runtime.module.ts       # Shared Redis/JWT/logging + worker/gateway health
│   ├── apm.ts, logging.ts      # Elastic APM bootstrap, ECS JSON logging
│   ├── dto/, entities/         # Request/response DTOs, TypeORM entities
│   ├── filters/, guards/       # Exception filter, admin JWT guard
│   └── features/
│       ├── authorization/      # Admin login, bot client-credentials tokens
│       ├── openbot/            # Bot registry
│       ├── openbotsecret/      # Bot client credentials
│       ├── channels/webchat/   # Web Chat channels and secret pairs
│       ├── directline/         # Direct Line REST, bot callbacks, tokens, WebSocket gateway, activity store
│       ├── dispatch/           # Kafka producer/consumer, scheduler, retries, rate limits, adaptive delivery
│       ├── health/             # Health, load, metrics, drain state
│       ├── redis/              # Typed atomic commands, Lua scripts and Redis clients
│       ├── atomicity/          # Redis-backed activity counters
│       ├── storage/            # S3-compatible attachment uploads
│       └── dummy-response/     # Testing-only in-process bot
├── client/                     # Admin UI (React 18, Vite, Tailwind), npm workspace
├── migrations/                 # TypeORM migrations (PostgreSQL and MySQL)
├── scripts/                    # Stack supervisor, Docker entrypoint, local Kafka provisioning
├── load-tests/resilience/      # Load, failure and replay harness with an emulated bot
├── docs/                       # Design notes, deployment and operations guides
├── .github/                    # CI workflows and Dependabot configuration
├── Dockerfile                  # Multi-stage build: client, server, slim runtime
├── docker-compose.yml          # App container + PostgreSQL + Redis
├── .env.example                # Configuration template: copy to .env.local or .env
└── ormconfig.ts                # TypeORM CLI data source for migration scripts
```

## Getting started

### Prerequisites

| Requirement | Notes |
| --- | --- |
| Node.js | `.nvmrc` pins **24**. `engines` allows `^22.22.3`, `^24.15.0` or `>=26`. The Jest suite needs Node 24.9+. |
| npm | Uses npm workspaces (`client/`). |
| PostgreSQL or MySQL | `docker-compose.yml` uses PostgreSQL 16. |
| Redis | Required by every role. Use `noeviction`; durable persistence is recommended for dispatch receipts. |
| Kafka | Required by the API and worker. The dispatch topic must be created up front. |
| S3-compatible storage | Required by the API for attachments (AWS S3, MinIO and similar). `STORAGE_ENDPOINT` and `STORAGE_BUCKET` must be set or the API refuses to start. |
| Docker | Optional, for dependencies or the full container. |

### 1. Clone and install

```bash
git clone https://github.com/georgios-tsoumas/open-bot-framework.git
cd open-bot-framework
nvm use          # Node 24
npm ci           # installs the server and the client workspace
```

### 2. Start the dependencies

Use your own services or start disposable local ones. The commands below are examples for a development machine; the Kafka settings mirror the CI workflow and the `localhost:19092` default in `.env.example`.

<details>
<summary>Example: PostgreSQL, Redis, Kafka and MinIO with Docker</summary>

```bash
docker run -d --name obf-postgres -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=obf \
  postgres:16-alpine

docker run -d --name obf-redis -p 127.0.0.1:6379:6379 \
  redis:7-alpine redis-server --appendonly yes --maxmemory-policy noeviction

docker run -d --name obf-kafka -p 127.0.0.1:19092:19092 \
  -e CLUSTER_ID=mkriFC1pT9C7QaQk0NwPPA \
  -e KAFKA_NODE_ID=1 \
  -e KAFKA_PROCESS_ROLES=broker,controller \
  -e KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:9093 \
  -e KAFKA_LISTENERS=PLAINTEXT://0.0.0.0:19092,CONTROLLER://0.0.0.0:9093 \
  -e KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://localhost:19092 \
  -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER \
  -e KAFKA_INTER_BROKER_LISTENER_NAME=PLAINTEXT \
  -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT \
  -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 \
  -e KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1 \
  -e KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1 \
  confluentinc/cp-kafka:7.6.1

docker run -d --name obf-minio -p 127.0.0.1:9000:9000 -p 127.0.0.1:9001:9001 \
  minio/minio server /data --console-address :9001
# Then create the bucket `obf` (the STORAGE_BUCKET default), for example via the console on :9001.
# The default MinIO credentials match STORAGE_ACCESS_KEY / STORAGE_SECRET_KEY in .env.example.
```

</details>

Create the local dispatch topic. The helper only accepts loopback brokers and topic names starting with `obf-local-`, and never changes an existing topic:

```bash
node scripts/provision-local-kafka.cjs
# Defaults: KAFKA_BROKERS=localhost:19092, KAFKA_DISPATCH_TOPIC=obf-local-v2-dispatch, KAFKA_DISPATCH_PARTITIONS=32
```

### 3. Configure

Configuration is read from the process environment, then `.env.local`, then `.env` (earlier sources win). Both files are git-ignored. Copy the template:

```bash
cp .env.example .env.local
```

Its defaults match the local services from step 2, including `DIRECTLINE_HOST=http://127.0.0.1:1986` and `DIRECTLINE_SOCKET_URL=ws://127.0.0.1:1992`. Set the two secrets before the first start. `ADMIN_PASSWORD` is a bcrypt hash; generate it with the bundled `bcrypt` package:

```bash
node -e "console.log(require('bcrypt').hashSync(process.argv[1], 10))" 'choose-a-password'
```

```dotenv
JWT_SECRET=<a long random string; identical on every replica>
# Single quotes keep the $ characters in the hash literal (Docker Compose interpolates unquoted values).
ADMIN_PASSWORD='<bcrypt hash from the command above>'
```

See [Configuration](#configuration) for every setting.

### 4. Build and run

```bash
npm run build:all     # builds client/dist and the server into dist/
npm run start:local   # supervisor with local URL defaults: API + worker + gateway
```

- Operations dashboard: <http://127.0.0.1:1986/> (sign in with the admin credentials).
- Admin REST API: `/api/*` on the same origin.
- Direct Line WebSocket streams: `ws://127.0.0.1:1992`
- Readiness: <http://127.0.0.1:1986/health/ready>

Database migrations run automatically when the API starts.

For UI or API work, `npm run start:dev` rebuilds the client and runs the API in watch mode. It starts **only the API process**, so start a worker and a gateway separately (for example `npm run start:worker` and `npm run start:gateway` after `npm run build`, each with a distinct `PORT`) if you need end-to-end message flow.

### 5. Register a bot and a Web Chat channel

Use the admin UI, or the admin API:

```bash
API=http://127.0.0.1:1986

# Log in as the admin
ADMIN_TOKEN=$(curl -s -X POST $API/api/login -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"choose-a-password"}' | jq -r .access_token)

# Register the bot and its messaging endpoint
BOT_ID=$(curl -s -X POST $API/api/bots -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"handle":"my-bot","endpoint":"http://127.0.0.1:3978/api/messages"}' | jq -r .id)

# Client credentials the bot uses to call back. The plain secret is returned only once.
curl -s -X POST $API/api/bots/$BOT_ID/credentials -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' -d '{"description":"local bot"}'
# => { "secretId": "<client id>", "secret": "<client secret>", ... }

# A Web Chat channel with two rotating secrets
curl -s -X POST $API/api/bots/$BOT_ID/webchat -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' -d '{"name":"my-site"}'
# => { "id": "<site id>", "secret1": "<site id>.<secret>", "secret2": "...", ... }
```

Bot handles start with a letter, are 4 to 64 characters long, and may contain letters, digits, `-` and `_`. Set `"useDummyEndpoint": true` to answer messages with the [testing-only dummy bot](docs/dummy-responses.md) instead of calling an endpoint.

### 6. Connect your bot

OBF POSTs each user activity as JSON to the bot's `endpoint`. The activity carries `serviceUrl` (your `DIRECTLINE_HOST`), `conversation.id` and an `id`. OBF waits for a 2xx response (within `BOT_HTTP_TIMEOUT_MS`) before acknowledging the client.

To reply, the bot gets an access token with the client credentials from step 5 and calls back into OBF:

```bash
# 1. Access token (client-credentials grant, JSON body)
curl -s -X POST $API/oauth2/v2.0/token -H 'Content-Type: application/json' \
  -d '{"grant_type":"client_credentials","client_id":"<secretId>","client_secret":"<secret>"}'
# => { "token_type": "Bearer", "expires_in": 3600, "access_token": "..." }

# 2. Reply to an activity
curl -s -X POST "$SERVICE_URL/v3/conversations/$CONVERSATION_ID/activities/$ACTIVITY_ID" \
  -H "Authorization: Bearer $BOT_TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"message","text":"Hello from the bot"}'
# => { "id": "<conversationId>|0000002" }
```

Use `POST /v3/conversations/{conversationId}/activities` (without an activity ID) for messages that are not replies, such as proactive or agent messages.

Compatibility notes:

- OBF does not sign its outbound requests to the bot (no `Authorization` header), so disable inbound Bot Framework authentication on bots that only talk to OBF, or validate traffic at the network level.
- The token endpoint accepts a JSON request body.
- Each attempt includes an `Idempotency-Key` header with the activity ID. Retries can deliver the same activity more than once.

### 7. Connect a Direct Line client

Exchange a channel secret for a token **on your server**, never in the browser:

```bash
curl -s -X POST $API/v3/directline/tokens/generate -H "Authorization: Bearer <secret1>"
# => { "conversationId": "...", "token": "...", "expires_in": 3600 }
```

Point the client at OBF by overriding the Direct Line `domain`. With [DirectLineJS](https://github.com/microsoft/BotFramework-DirectLineJS) (as used by OBF's own integration tests):

```js
import { DirectLine } from 'botframework-directlinejs';

const directLine = new DirectLine({
  token,                    // from tokens/generate
  conversationId,           // from tokens/generate
  domain: 'https://obf.example.com/v3/directline',
  webSocket: true
});
```

Web Chat's `createDirectLine` takes the same `token`, `conversationId` and `domain` options:

```js
window.WebChat.renderWebChat(
  {
    directLine: window.WebChat.createDirectLine({
      token,
      conversationId,
      domain: 'https://obf.example.com/v3/directline'
    })
  },
  document.getElementById('webchat')
);
```

The client receives a `streamUrl` built from `DIRECTLINE_SOCKET_URL`, so that URL must be reachable from browsers. Tokens are refreshed with `POST /v3/directline/tokens/refresh`.

### Run the full stack with Docker Compose

`docker-compose.yml` builds the image and runs one application container (all three roles) with PostgreSQL 16 and Redis 7. **Kafka and object storage are not included**; point the container at existing ones.

Compose reads `.env` (not `.env.local`), so create it from the template with `cp .env.example .env` and set `JWT_SECRET` and `ADMIN_PASSWORD` as in step 3. Compose overrides the database, Redis and port settings for its own containers. Point `KAFKA_BROKERS` and `STORAGE_ENDPOINT` at addresses reachable from inside the container: the `localhost` and `127.0.0.1` defaults refer to the container itself, and every advertised Kafka broker address must be reachable too. `KAFKA_BROKERS`, `KAFKA_DISPATCH_TOPIC`, `DIRECTLINE_HOST` and `DIRECTLINE_SOCKET_URL` are required.

```bash
docker compose up --build
```

The API is published on port `1986` and WebSockets on `1992`. The container health check calls `/health/ready`.

## Configuration

The tables list the most important settings. Defaults are the values used by the code when a variable is unset. [`.env.example`](.env.example) contains every setting with comments; [docs/obf-v2-production.md](docs/obf-v2-production.md) has recommended production values.

<details open>
<summary><strong>Core, auth and public URLs</strong></summary>

| Variable | Default | Description |
| --- | --- | --- |
| `DIRECTLINE_HOST` | none (local launcher: `http://127.0.0.1:<API_PORT>`) | Public API URL reachable by the bot. Sent to bots as `serviceUrl`. Required by `start:prod`. |
| `DIRECTLINE_SOCKET_URL` | none (local launcher: `ws://127.0.0.1:<SOCKET_PORT>`) | Public WebSocket URL reachable by clients, used to build `streamUrl`. Required by `start:prod`. |
| `DIRECTLINE_REGION` | empty | Suffix appended to generated conversation IDs. |
| `JWT_SECRET` | none | Signs admin, bot and Direct Line tokens. Must be identical on every role and replica. |
| `JWT_EXPIRATION_SECONDS` | `3600` | Lifetime of issued tokens. |
| `ADMIN_USERNAME` | none | Admin login for the UI and admin API. |
| `ADMIN_PASSWORD` | none | **bcrypt hash** of the admin password. |
| `TRUST_PROXY_HOPS` | `1` | Number of trusted reverse-proxy hops for client IPs (`X-Forwarded-For`). Use `0` when exposed directly. |
| `BIND_HOST` | `0.0.0.0` | API bind address. Under the supervisor, worker and gateway health ports bind to `127.0.0.1`. |

</details>

<details>
<summary><strong>Database, Redis and storage</strong></summary>

| Variable | Default | Description |
| --- | --- | --- |
| `TYPEORM_CONNECTION` | none | TypeORM driver, for example `postgres` or `mysql`. |
| `TYPEORM_HOST`, `TYPEORM_PORT` | none | Database host and port. |
| `TYPEORM_USERNAME`, `TYPEORM_PASSWORD` | none | Database credentials. |
| `TYPEORM_DATABASE` | none | Database name. |
| `REDIS_URI` | none (required) | Redis connection string, shared by all roles. |
| `STORAGE_ENDPOINT` | none (required) | S3-compatible endpoint URL. |
| `STORAGE_BUCKET` | none (required) | Bucket for uploaded attachments. |
| `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY` | empty | Storage credentials. |
| `STORAGE_REGION_S3` | `us-east-1` | Region. Set it explicitly for AWS S3. |
| `STORAGE_FORCE_S3_PATH_STYLE` | `true` | Path-style bucket addressing. |

</details>

<details>
<summary><strong>Ports and stack supervision</strong></summary>

| Variable | Default | Description |
| --- | --- | --- |
| `API_PORT` | `PORT`, else `1986` | Public REST, callback, health and metrics port. |
| `SOCKET_PORT` | `1992` | Public WebSocket port (gateway). |
| `GATEWAY_HEALTH_PORT` | `1987` | Gateway internal health port. |
| `WORKER_HEALTH_PORT` | `1988` | Worker internal health port. |
| `API_INFLIGHT_CAPACITY` | `512` | Scaling reference for load reporting, not a hard request limit. |
| `STACK_HEALTH_TIMEOUT_MS` | `1000` | Timeout for the API's checks of its peer roles. |
| `STACK_STARTUP_TIMEOUT_MS` | `60000` | Stack must become ready within this time. |
| `STACK_DRAIN_MS` | `5000` | Minimum drain time on shutdown. |
| `STACK_SHUTDOWN_TIMEOUT_MS` | `45000` | Hard shutdown deadline before children are killed. |
| `SHUTDOWN_DRAIN_MS` | `5000` | Gateway drain delay before closing sockets with `1001`. |

The four ports must be distinct.

</details>

<details>
<summary><strong>Client limits</strong></summary>

| Variable | Default | Description |
| --- | --- | --- |
| `RATE_LIMIT_TOKENS_PER_MINUTE` | `30` | Per client IP: token generate/refresh and new conversations. |
| `RATE_LIMIT_MESSAGES_PER_MINUTE` | `20` | Per conversation: activity POSTs. |
| `RATE_LIMIT_UPLOADS_PER_MINUTE` | `5` | Per conversation: multipart uploads. |
| `UPLOAD_MAX_FILE_MB` | `10` | Maximum size per uploaded file. |
| `UPLOAD_MAX_FILES` | `5` | Maximum files per upload. |
| `MAX_WS_CONNECTIONS` | unlimited | WebSocket cap per gateway. Docker Compose sets `600`. |
| `WS_MAX_BUFFERED_BYTES` | `4194304` | Outbound bytes queued per socket. |
| `WS_MAX_TOTAL_BUFFERED_BYTES` | `67108864` | Outbound bytes queued per gateway. |
| `WS_MAX_REPLAY_QUEUE_BYTES` | `1048576` | Live messages queued per socket during replay. |
| `WS_REPLAY_PAGE_SIZE` | `128` | Activities read per replay page. |
| `WS_REPLAY_TIMEOUT_MS` | `30000` | Replay deadline. |
| `WS_HEARTBEAT_MS` | `30000` | Ping interval. |
| `WS_CLOSE_TIMEOUT_MS` | `1000` | Close handshake timeout. |
| `WS_SEND_TIMEOUT_MS` | `10000` | Per-send deadline before a slow socket is closed. |
| `WS_MAX_INBOUND_BYTES` | `65536` | Maximum inbound WebSocket frame. |

Rate-limit counters live in Redis, so limits hold across replicas.

</details>

<details>
<summary><strong>Kafka</strong></summary>

| Variable | Default | Description |
| --- | --- | --- |
| `KAFKA_BROKERS` | none (required) | Comma-separated bootstrap brokers. |
| `KAFKA_DISPATCH_TOPIC` | none (required) | Dispatch topic. Must already exist. |
| `KAFKA_DISPATCH_PARTITIONS` | `32` | Expected partition count. Startup fails on a mismatch. Do not change it under live traffic. |
| `KAFKA_DISPATCH_GROUP` | `<topic>-workers` | Consumer group, shared by all workers of an environment. |
| `KAFKA_CLIENT_ID` | `obf-dispatch` | Kafka client ID. |
| `KAFKA_SECURITY_PROTOCOL` | `PLAINTEXT` | `PLAINTEXT`, `SSL`, `SASL_SSL` or `SASL_PLAINTEXT`. |
| `KAFKA_SASL_MECHANISM` | `plain` | `plain`, `scram-sha-256` or `scram-sha-512`. |
| `KAFKA_SASL_USERNAME`, `KAFKA_SASL_PASSWORD` | none | Required for SASL protocols. Keep them out of Git. |
| `KAFKA_SESSION_TIMEOUT_MS` | `10000` | Consumer session timeout. |
| `KAFKA_FETCH_WAIT_MS` | `1000` | Maximum fetch wait. |

</details>

<details>
<summary><strong>Dispatch, retries and backpressure</strong></summary>

| Variable | Default | Description |
| --- | --- | --- |
| `DISPATCH_PREFIX` | `obf-v2-kafka` | Redis key namespace. Use one per environment. |
| `DISPATCH_CONCURRENCY` | `256` | Concurrent conversation tasks per worker. |
| `DISPATCH_BUFFER_SIZE` | `1024` | Scheduled tasks per worker. |
| `DISPATCH_MAX_PENDING` | `4096` | Admitted sends across all APIs. Excess sends get `503`. |
| `DISPATCH_SEND_TIMEOUT_MS` | `15000` | Total time a client POST waits, including queue time. |
| `BOT_HTTP_TIMEOUT_MS` | `5000` | Per-attempt bot HTTP timeout. |
| `BOT_DELIVERY_MAX_ATTEMPTS` | `4` | Attempts including the first. `1` disables retries. |
| `BOT_DELIVERY_RETRY_BASE_MS` | `500` | First backoff ceiling. |
| `BOT_DELIVERY_RETRY_MAX_MS` | `5000` | Maximum backoff ceiling. |
| `DISPATCH_MAX_AGE_MS` | `60000` | Maximum age of internal queued work. |
| `DISPATCH_RETENTION_SECONDS` | `86400` | Retention of receipts and idempotency records. |
| `DISPATCH_ACK_POLL_MS` | `100` | Fallback receipt poll interval. |
| `BOT_DISPATCH_RATE_PER_SECOND` | `0` | Shared per-endpoint rate across all workers. `0` disables the cap. |
| `BOT_DISPATCH_BURST` | `1` | Shared token-bucket burst per endpoint. |
| `BOT_DISPATCH_BACKOFF_MS` | `1000` | Minimum shared pause after a bot `429`/`503`. |

</details>

<details>
<summary><strong>Adaptive delivery</strong></summary>

| Variable | Default | Description |
| --- | --- | --- |
| `BOT_ADAPTIVE_ENABLED` | `false` | Enables learned per-connection rate control. Replaces the static rate cap when on. |
| `BOT_ADAPTIVE_EMERGENCY_PROTECTION_MS` | `120000` | Operator emergency protection after the last cut, 1000–86400000 ms. Advanced settings can override it per bot. |
| `BOT_ADAPTIVE_STRATEGY` | `operator` | Deployment default for adaptive connections. Choose `operator` for Empirical or [`capacitor`](docs/capacitor-worker.md) for the RC filter and configurable slow-blow fuse. `equilibrium`, `errors` and `latency` explicitly select earlier policies. |
| `BOT_ADAPTIVE_MIN_RATE` | `10` | Minimum adaptive allowance per bot connection, shared across replicas. May be raised, but cannot be below 10 messages/sec. |
| `BOT_ADAPTIVE_INITIAL_RATE` | `20` | Starting probe rate per bot connection; raised to the minimum if configured lower. |
| `BOT_ADAPTIVE_GUARD_ENABLED` | `true` | Includes reply-pressure protection and recovery in adaptive `errors` mode. Set `false` for the previous error-only policy. |
| `BOT_ADAPTIVE_SLOW_REPLY_GRACE_MS` | `15000` | Legacy `errors` policy age warning; does not classify replies as failures. |
| `BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES` | empty | Comma-separated default activity types requiring replies. Add exact event names in bot configuration. |
| `BOT_ADAPTIVE_REPLY_TIMEOUT_MS` | `120000` | Deadline for a tracked bot reply. Separate from transport and queue timeouts. |
| `BOT_ADAPTIVE_CAPACITY_TTL_MS` | `300000` | Legacy `errors` policy lifetime of recently demonstrated capacity. |
| `DISPATCH_ELASTIC_ENABLED` | `false` | Elastic worker slots between `DISPATCH_CONCURRENCY` and `DISPATCH_MAX_CONCURRENCY`. |
| `DISPATCH_MAX_CONCURRENCY` | `max(DISPATCH_CONCURRENCY, 64)` | Upper bound for elastic slots. |
| `DISPATCH_WORKER_RSS_LIMIT_MB` | `256` | Worker memory pressure threshold for elastic scaling. |

Adaptive allowance never falls below **10 messages/sec per bot connection** by default, including failure backoff, reply-pressure retreats, quiet-traffic revalidation, and the legacy latency policy. Existing Redis models below the floor are repaired automatically without clearing learned history. The floor limits throttling; it neither guarantees 10 replies/sec nor forces traffic without demand. It also means adaptive rate control cannot protect a bot by pacing below that minimum; pending limits, retry backoff, and cooldowns still apply. Use the same `BOT_ADAPTIVE_MIN_RATE` on every replica.

In **2.3.2**, choose **Bots → select a bot → Advanced throughput settings**. Operations displays the current mode and links to the selected bot through **Configure**. **Fixed** holds a shared rate. **Adaptive – Empirical** keeps the 2.2.1 operator. **[Adaptive – Capacitor](docs/capacitor-worker.md)** smooths demand, uses a recovery limiter and shares a slow-blow fuse across workers for each connection. By default the 21st qualifying transport failure in a rolling 10 seconds trips the fuse. Set the threshold to 0 for the 2.3.0 first-failure behavior. Each connection keeps its own settings and each controller retains its own learning. Wait for all roles to finish upgrading before saving new controls. No additional migration is required from 2.2.1.

Set only `BOT_ADAPTIVE_ENABLED=true` to activate the default operator policy. Initial discovery adds 2 msg/s each second toward demand (plus 5 msg/s when queued); near-capacity probes add 2 every two seconds. Transport failures hold or step down the rate. The **Reply expectations** list starts empty. No activity requires a reply unless its type or event name is selected. With an empty list, recovery uses successful POST acknowledgments. Missing required replies trigger 10 msg/s emergency cuts, at most once every five seconds, with a minimum allowance of 10 msg/s. Emergency recovery requires ten error-free seconds and fresh evidence from requests sent after the cut (POST acknowledgments with an empty list, tracked replies otherwise), then approaches a fully successful batch's demonstrated rate. After the protection interval measured from the last cut, a recovered operator clears the emergency ceiling and dangerous boundary and can probe upward by 2 msg/s every two seconds. Legitimate slow replies do not reduce allowance before their deadline. Elastic worker slots remain a separate opt-in. See the [operator plan and rollout](docs/operator-policy-plan.md) and [runtime validation](docs/operator-runtime-validation.md).

The first operator admission starts its state at the configured initial allowance, without treating old allowances as healthy proof. Counters, pending correlation and the shared token budget remain; the prior model is retained at `<model-key>:pre-operator` for the configured retention period. Operator state and healthy evidence survive worker restarts until model expiry. Restarting a worker preserves the remaining emergency protection interval. Use the same deployment defaults across replicas. Advanced settings expose applicable admission controls; the previous equilibrium tuning controls do not alter the operator's tested transition rules. The new durable settings table is installed by the normal startup migrations.

The remaining `BOT_ADAPTIVE_*` tuning variables are listed in [`.env.example`](.env.example) and explained in [docs/adaptive-bot-delivery.md](docs/adaptive-bot-delivery.md). See [measured recovery gains and tradeoffs](docs/careful-adaptive-delivery.md#recovery-verification-on-2026-12-10), including the slower all-LLM initial ramp and remaining first-burst losses.

</details>

<details>
<summary><strong>Logging and APM</strong></summary>

| Variable | Default | Description |
| --- | --- | --- |
| `LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent`. All roles log ECS JSON to stdout. |
| `KAFKAJS_LOG_LEVEL` | derived from `LOG_LEVEL` | Optional KafkaJS override: `DEBUG`, `INFO`, `WARN`, `ERROR`, `NOTHING`. |
| `ELASTIC_APM_SERVER_URL` | unset | Starts the Elastic APM agent in every role when set. |
| `ELASTIC_APM_*` | agent defaults | Any [Elastic APM Node.js option](https://www.elastic.co/guide/en/apm/agent/nodejs/current/configuration.html). See [docs/obf-stack-deployment.md](docs/obf-stack-deployment.md). |

</details>

## API reference

All routes are served by the API process (default port `1986`), except the WebSocket stream.

**Direct Line 3.0 (clients)**

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/v3/directline/tokens/generate` | Channel secret | Issue a token and conversation ID. |
| `POST` | `/v3/directline/tokens/refresh` | Direct Line token | Refresh a token. |
| `POST` | `/v3/directline/conversations` | Secret or token | Start a conversation. Body must include `user.id`. Returns `token` and `streamUrl`. |
| `GET` | `/v3/directline/conversations/{conversationId}?watermark=` | Direct Line token | Reconnect: returns a fresh `streamUrl` that replays after the watermark. |
| `POST` | `/v3/directline/conversations/{conversationId}/activities` | Direct Line token | Send an activity. Optional `Idempotency-Key` header. Returns `{ "id" }` after the bot acknowledges. |
| `POST` | `/v3/directline/conversations/{conversationId}/upload?userId=` | Direct Line token | Multipart upload: one `activity` JSON part and `file` parts. |
| `WS` | `/v3/directline/conversations/{conversationId}/stream?watermark=&t=` | Token in `t` | Activity stream, served by the gateway on `SOCKET_PORT`. |

**Bot Connector (bots)**

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/oauth2/v2.0/token` | Client credentials in body | Issue a bot access token (`grant_type=client_credentials`). |
| `POST` | `/v3/conversations/{conversationId}/activities/{activityId}` | Bot token | Reply to an activity. |
| `POST` | `/v3/conversations/{conversationId}/activities` | Bot token | Send a non-reply activity. |

**Admin**

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/login` | Username and password | Issue an admin token. |
| `GET`, `POST` | `/api/bots` | Admin token | List (`?page=&pageSize=`) or create bots. |
| `GET`, `PUT`, `DELETE` | `/api/bots/{id}` | Admin token | Read, update or delete a bot. |
| `GET`, `POST` | `/api/bots/{botId}/credentials` | Admin token | List or create bot client credentials. |
| `GET`, `PUT`, `DELETE` | `/api/bots/{botId}/credentials/{id}` | Admin token | Read, update or delete a credential. |
| `GET`, `POST` | `/api/bots/{botId}/webchat` | Admin token | List or create Web Chat channels. |
| `GET`, `PATCH`, `DELETE` | `/api/bots/{botId}/webchat/{id}` | Admin token | Read, update (set `secret1`/`secret2` to `null` to regenerate) or delete a channel. |

**Health and metrics**

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | API process liveness only. |
| `GET` | `/health/live` | Combined liveness of all local roles. |
| `GET` | `/health/ready` | Readiness: Redis, database, Kafka dispatch and peer roles. `503` while starting, failing or draining. |
| `GET` | `/health/load` | Pod load as JSON (sockets, buffers, in-flight work, `loadPercent`). |
| `GET` | `/health/metrics` | Prometheus text format (requires the stack launcher). |
| `GET` | `/health/admission` | Capacity-aware load-balancer probe. `503` when full, unready or draining. |

## Deployment and scaling

- **Unit of deployment**: one container runs the supervisor plus API, worker and gateway. Scale by adding complete pods; do not split roles into separate deployments. The Docker image's default command (`node scripts/start-stack.cjs`) is the same as `npm run start:prod`.
- **Probes**: use `/health/ready` for startup and readiness, `/health/live` for liveness, and `/health/admission` for capacity-aware load balancers. Expose only ports `1986` and `1992`.
- **Shutdown**: on `SIGTERM` the stack stops admitting new sends and sockets, waits for pending acknowledgements, stops the worker, then the API and gateway. Set the termination grace period above `STACK_SHUTDOWN_TIMEOUT_MS` (60 seconds with defaults).
- **Autoscaling**: scrape `/health/metrics` from each pod and scale on `obf_stack_load_percent`.
- **Shared state**: every replica must share `JWT_SECRET`, `REDIS_URI`, the Kafka topic and group, `DISPATCH_PREFIX`, and the rate-limit settings. Redis should run with `noeviction`.

Read these before going to production:

- [docs/obf-stack-deployment.md](docs/obf-stack-deployment.md): supervisor behavior, ports, health endpoints, logging, APM, Kubernetes probe and HPA examples.
- [docs/obf-v2-production.md](docs/obf-v2-production.md): replica layout, starting values for every setting, Kafka topic and Redis persistence guidance.
- [docs/obf-v2-kafka.md](docs/obf-v2-kafka.md): ordering, ownership and recovery guarantees.

## Testing

| Command | What it runs |
| --- | --- |
| `npm test` | Jest unit and integration specs (`src/**/*.spec.ts`). Requires Node 24.9+. |
| `npm run test:cov` | Same, with coverage in `coverage/`. |
| `npm run test:watch` / `npm run test:debug` | Watch mode / debugger. |
| `npm run test:launcher` | Node test runner suite for the stack supervisor. |
| `npm run test:apm` | Node test runner suite for the APM bootstrap. |
| `npm run lint` | ESLint with Prettier (applies fixes). |
| `npx tsc --noEmit` | Type check, as run in CI. |

Integration specs are skipped unless real services are provided, which is how CI runs them:

```bash
OBF_TEST_REDIS_URI=redis://127.0.0.1:6379 \
OBF_TEST_KAFKA_BROKERS=127.0.0.1:9092 \
npm test -- --runInBand
```

Set `OBF_TEST_DIRECTLINE_MODULE_DIR` to an installed `botframework-directlinejs` directory to include client-level checks with the real DirectLineJS library.

**Load and resilience tests.** [`load-tests/resilience/`](load-tests/resilience/README.md) starts real OBF processes against an emulated bot to measure acknowledgement delays, slow readers, failover and replay, Kafka dispatch, backpressure, adaptive delivery and admission fairness. For example:

```bash
npm run build
export OBF_TEST_REDIS_URI=redis://127.0.0.1:26379   # a disposable Redis
TEST_V2=1 OBF_TEST_KAFKA_BROKERS=127.0.0.1:19092 \
  node load-tests/resilience/run.cjs /tmp/obf-linger linger
```

Use disposable Redis and Kafka instances; the harness creates and deletes its own test topics and keys.

## Documentation

| Document | Description |
| --- | --- |
| [obf-stack-deployment.md](docs/obf-stack-deployment.md) | Operator guide: one container with three roles, startup and shutdown, ports, health endpoints, logging, APM, Kubernetes and autoscaling. |
| [obf-v2-production.md](docs/obf-v2-production.md) | Production sizing, replica layout, recommended settings, Kafka and Redis configuration. |
| [obf-v2-kafka.md](docs/obf-v2-kafka.md) | Kafka dispatch design: acknowledgement contract, ordering, parallelism, ownership, local startup and benchmark results. |
| [obf-delivery-retries.md](docs/obf-delivery-retries.md) | Ordered at-least-once retry policy and its settings. |
| [obf-dispatch-backpressure.md](docs/obf-dispatch-backpressure.md) | Shared per-endpoint rate limits, `429`/`503` cooldowns and faster acknowledgements. |
| [adaptive-bot-delivery.md](docs/adaptive-bot-delivery.md) | Experimental learned per-connection rate control, FIFO admission and elastic workers. |
| [operations-dashboard.md](docs/operations-dashboard.md) | Live adaptive delivery charts, rate-change reasons, fleet capacity and metric definitions. |
| [careful-adaptive-delivery.md](docs/careful-adaptive-delivery.md) | Default reply-pressure protection, recovery, legitimate LLM delays and measured tradeoffs. |
| [redis-command-pattern.md](docs/redis-command-pattern.md) | Typed atomic Redis operations and before/after refactor verification. |
| [multi-instance.md](docs/multi-instance.md) | Cross-replica delivery, activity IDs, watermarks, replay rules and gateway socket limits. |
| [dummy-responses.md](docs/dummy-responses.md) | The testing-only void endpoint and dummy bot replies. |
| [security-maintenance.md](docs/security-maintenance.md) | Dependency auditing, Dependabot, runtime upgrade notes and temporary overrides. |
| [load-tests/resilience/README.md](load-tests/resilience/README.md) | How to run the load and resilience harness and read its output. |

## Contributing

Contributions are welcome.

1. Fork the repository and create a branch from `develop` (the default branch).
2. Make your change with tests. Keep commits focused.
3. Use [Conventional Commits](https://www.conventionalcommits.org/) style messages (`feat:`, `fix:`, `chore:`, `docs:`), as in the existing history.
4. Before opening a pull request, run:
   ```bash
   npm run lint
   npx tsc --noEmit
   npm run build
   npm test
   npm run test:launcher
   ```
5. Open a pull request against `develop`. CI runs the type check, build, launcher tests and the Jest suite against real Kafka and Redis, plus `npm audit` for the root and client lockfiles.

Dependabot opens weekly update PRs for npm (root and `client/`) and GitHub Actions. The dependency audit fails on any reported severity, so keep lockfiles clean.

## Code of conduct

Be respectful and constructive. Harassment, discrimination and personal attacks are not tolerated in issues, pull requests or any other project space. Maintainers may remove content or contributors that break these expectations.

## Security

Please **do not** report vulnerabilities in public issues. Use GitHub's [private vulnerability reporting](https://github.com/georgios-tsoumas/open-bot-framework/security/advisories/new) to contact the maintainers.

Dependency auditing and update practices are described in [docs/security-maintenance.md](docs/security-maintenance.md).

## License

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attribution.

Copyright 2025 Georgios Tsoumas.

## Acknowledgements

- Microsoft, Bot Framework, Azure and Direct Line are trademarks of Microsoft Corporation. Open Bot Framework is an independent project and is not affiliated with, sponsored by or endorsed by Microsoft.
- Built on [NestJS](https://nestjs.com), [Fastify](https://fastify.dev), [TypeORM](https://typeorm.io), [KafkaJS](https://kafka.js.org), [ioredis](https://github.com/redis/ioredis) and [ws](https://github.com/websockets/ws).
- Activity types come from Microsoft's [`botframework-schema`](https://www.npmjs.com/package/botframework-schema) package.

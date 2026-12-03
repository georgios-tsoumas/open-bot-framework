# Testing-only void endpoint

In the admin UI, create or edit a bot and select **Void endpoint — testing only**.
Confirm the warning, then save. OBF's separate `DummyResponseService` will answer
each `message` activity with `[OBF TEST ONLY] Dummy response from the void endpoint.`
Other activity types are accepted and echoed without a dummy reply.

The endpoint field becomes grey and disabled while this option is enabled. Its
exact value is retained when saving and reopening the form. Turn the option off
to restore external bot delivery; an endpoint is required before saving in that
mode. New testing bots may use an empty endpoint. Existing bots default to normal
external delivery. Both the bot list and detail page identify testing mode.

The admin API exposes the boolean `useDummyEndpoint` on bot create, update and
read responses. Omit it to preserve the existing mode on update. This uses the
existing administrator authentication and DirectLine conversation authentication;
there is no public dummy webhook or new unauthenticated route.

Dummy replies run inside OBF and use its normal activity numbering, publication,
Redis delivery and replay. They include `replyToId` and
`channelData: { obfTestOnly: true, dummyResponse: true }`. The saved external
endpoint is never called while testing mode is enabled. No ngrok connection,
external bot, LLM or bot OAuth callback is involved.

This measures OBF's client-facing delivery path. It does not measure outbound bot
HTTP calls, bot processing or the bot-authenticated callback path. Wait at least
10 seconds after saving a mode change before measuring a multi-replica deployment,
because other replicas may retain the old bot configuration until their existing
cache expires. Verify the marked dummy response before starting a load run.

Deployment includes migration `1796299200000-AddDummyEndpoint`, which adds a
non-null boolean defaulting to false without changing saved endpoint addresses.
Deploy the backend migration and UI together. The normal application startup
runs migrations automatically.

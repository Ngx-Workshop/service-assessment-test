# Handoff

Admin GET collection and detail now include hasAttempts. The historical readiness
report predates the explicit Admin roles currently enforced by the controller.
The optional field lets consumers roll out independently. Deploy the service
first. The admin remote accepts the field alongside contract 0.0.20 until the
next manual package release. No stored definition migration is needed.

## Verification

The service build, OpenAPI generation, contract generation and compilation,
formatting and lint regression gates passed. All 14 assessment domain tests
passed. Six observability tests could not bind a local HTTP server, and the
MongoDB integration suite could not connect to loopback in the sandbox. Rerun
both suites in an environment that permits local sockets. Check the new attempt
index where automatic index creation is disabled.

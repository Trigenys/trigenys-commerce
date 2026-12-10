# Recovery of interrupted initial Commerce provisioning

Date: 2026-12-10. Explicit owner-approved recovery, scoped to this repository. No generic adoption exception is introduced in AppFactory.

Evidence from [first infrastructure run](https://github.com/Trigenys/trigenys-commerce/actions/runs/48349311023):
- 2026-12-09 16:40:29 UTC: initial provisioning invoked.
- 16:40:34.270 UTC: deterministic database trigenys-commerce-db created.
- 16:40:35.229 UTC: canonical Worker trigenys-commerce-api created.
- 16:40:35.565 UTC: one API bootstrap deployment created.
- 16:40:36 UTC: HTTP 502 D1_PROVISIONING_FAILED before repository ownership marker creation.

Read-only provider inspection on 2026-12-10: Worker content matches the AppFactory bootstrap module and exact source; one version/deployment; no secrets, bindings, builds, triggers, cron, custom domains or routes across the three account zones; workers.dev and previews disabled. Exactly one deterministic D1 database, zero tables. Repository main and PR #4 have no previous ownership marker. These observations identify the leftover bootstrap from this initial provisioning, rather than a deployed foreign service.

Recovery: restore canonical name and record the actual resource identity in the existing AppFactory marker schema in the same reviewed PR. Keep the migration gate and normal OIDC workflow. Do not delete the Worker, create a second database, change permissions, or weaken the AppFactory ownership checks. First live build and readiness remain to be verified; this marker is not a deployment receipt.

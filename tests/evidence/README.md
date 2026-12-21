# Evidence

Evidence of defects and of external facts, kept in the repository so that it can be checked
without the original environment. Nothing here is a test suite, and nothing here passes a gate.

Each piece of evidence (a log, a test or a procedure) is labelled with these categories. One defect can have evidence in several of them, and "needs a dedicated environment" can apply alongside any other:

| Category                            | Meaning                                                                                                                                                                                 |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Executed reproduction**           | Run once, by hand, in a disposable environment. The date, the environment and the observed result are recorded. It is not repeatable as it stands, and it is not a regression test      |
| **Automated characterisation test** | A test in the repository that asserts the **current, defective** behaviour. A pass means the defect is still present as recorded. It is **not** a regression test for correct behaviour |
| **Repeatable, not automated**       | A written procedure that anyone can re-run by hand                                                                                                                                      |
| **Proposed**                        | Described only; not written                                                                                                                                                             |
| **Needs a dedicated environment**   | Cannot run against the shared development stack                                                                                                                                         |

| Folder                          | Content                                                  |
| ------------------------------- | -------------------------------------------------------- |
| [gateway/](gateway/README.md)   | VK-1, VK-2, VK-4 (api-gateway audit outbox and sessions) |
| [rabbitmq/](rabbitmq/README.md) | F02-S0: RabbitMQ 4.4.1 digest resolution                 |

Rules: synthetic data only. No secrets, credentials, real user data or environment artefacts (no
`.env` contents, no passwords, no tokens).

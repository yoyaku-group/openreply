# Human Agent on Instagram

## Application and review status

On 3 December 2026 the Instagram use case for Openreply, parent Meta app
`2480002912524211`, offered **Ajouter au Contrôle app** for Human Agent. The
App Review submission was **Non soumis** and did not list the feature. Openreply-IG
`4047290928735084` is the Instagram Login application for this integration.
The feature row lists business verification, App Review, and the data handling
questionnaire. The existing [submission packet](../meta-app-review-brief.md)
records the Yoyaku business verification. Check its current status before submission.

[Openreply Instagram permissions](https://developers.facebook.com/apps/2480002912524211/use_cases/customize/?business_id=1846751622045524&use_case_enum=INSTAGRAM_BUSINESS&selected_tab=Unified-Login-API-Setup)
· [Openreply App Review submissions](https://developers.facebook.com/apps/2480002912524211/app-review/submissions/?business_id=1846751622045524)
· [Meta Human Agent feature](https://developers.facebook.com/documentation/development/features-reference/human-agent)

## Eligible conversation

A human can use the tag to answer a specific, unresolved inquiry after the
standard window, within seven days of the person's last qualifying message or
in-thread action. The response must address that inquiry. A comment, a completed
automated exchange, and an unanswered reservation reminder alone do not qualify.
A scheduled or batch reminder must never enter this path, including through
a queue of identical operator approvals.

Keep delivery disabled in production until Meta approves Human Agent for this
application and the manual workflow is verified. The current standard send and
SAV routes are separate from that workflow. Reading a thread, receiving a
postback, or seeing the account's messaging scope proves neither approval nor
control of that thread.

## Rehearsal and evidence for submission

1. Confirm current business verification and complete the data handling
   questionnaire with the application's actual storage, retention, access and
   deletion practices. Verify current reviewer credentials and expiry for the
   isolated review workspace. Use only a designated test Instagram professional
   account and a distinct test customer.
2. Before asking for review, implement and demonstrate a human-only editor with
   the current customer inquiry in view. The operator reads the history, writes
   an answer, and sends that individual reply. Demonstrate a qualifying thread
   outside 24 hours but within seven days. The same contact does not qualify
   when the issue is closed or the seven-day limit has elapsed. The automatic
   sender must be unable to invoke this delivery path.
3. In a Meta-provided test context permitting the feature, record the actual
   screen flow, the recipient's test inbox, and the provider message ID. Give
   the reviewer the starting URL, working isolated credentials through Meta's
   secure field, and reproducible steps. Keep production customers and tokens
   out of the recording. If Meta does not allow this test, record the exact
   limitation and obtain Meta's supported test procedure. Never label a mock,
   ordinary-window send, or failing test as a successful tagged reply.
4. Only after a successful rehearsal attach the evidence, include the Human
   Agent feature and describe the support case demonstrated. Recheck
   App Review's actual decision before enabling any production delivery. This
   document is preparation. No submission or approval is recorded here.

[Meta App Review FAQ](https://developers.facebook.com/docs/apps/review/faqs/)

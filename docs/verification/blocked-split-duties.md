# Why the eight split duties stayed blocked

Three duties in the December 3 screenshot can return to the queue. The table compares each duty's brief and checkpoint with the live board records and the code on `origin/main` at `2d6d2d9`.

| Screenshot duty | Action | Prerequisite evidence |
| --- | --- | --- |
| Report duties 2/6 | Requeue | Piece 1 landed the duty report flag in `a961ec4`. |
| Post-deploy 3/4 | Requeue | Post-deploy 1/4 landed the deploying and deployed routes by `6d846ba`. Deploy watch 2/4 landed `Follow`, `RunRecord.Landed` and `deployOutcome` in `1a56bb1`. Deploy watch 3/4 also landed in `b60fc57`, so this piece should follow each landed repository. |
| Post-deploy 4/4 | Requeue | Post-deploy 1/4 landed the deploy-check settings and secret-name support. Deploy watch 4/4 landed the per-repository settings editor by `dcf0482`. These are the two prerequisites in the console brief. |
| Report duties 3/6 | Hold | Needs Report 2/6 for unread rows and `/reports/read`. |
| Report duties 4/6 | Hold | Needs Report 2/6 for `fileUnread` to return recipient IDs. |
| Report duties 5/6 | Hold | Needs Report 3/6 for the shared unread list and board counts. |
| Parent–child delivery 3 | Hold | The domain and Git slices landed by `148f429` and `2d6d2d9`. Post-deploy 3/4 still has to land. |
| Parent–child delivery 4 | Hold | The domain slice landed. The console still needs the capable daemon from Parent–child delivery 3. |

For each ready duty, open it, choose **Edit**, set **Status** to **Queued**, and choose **Save**. This returns the existing duty and its thread to the scheduler. Repeat for each remaining duty when its listed prerequisite lands. The investigation left all eight duties untouched.

## What triggers a wake

All eight records had a `split_from` design reference and empty `blocked_by`, `parent_id`, `waiting_on` and `waiting_for` fields. Their briefs asked agents to park and name missing prerequisites in a checkpoint. In `functions/src/duties.js`, `checkpointDuty` saves that message, changes the status and releases the holder. The prerequisite names stay in the thread. The split reference identifies which duty filed the pieces.

When an agent holding ordinary work files a **new** immediate blocker, `enqueueDuty` records its ID in the held duty's `blocked_by`. At completion, `unblockParent` checks the matching parent link and `unblockWaiting` finds other blocked rows on the board that reference the finishing duty. This explains why even a completed prerequisite wakes none of these eight. The console's manual status change goes through the human-only `/duty/update` handler.

The product gap is a way to record one or more **already-filed** siblings as prerequisites and wake their dependent after all have succeeded. Reusing an enqueue `external_ref` returns the existing filing before the blocker-linking step. Delivery-group waits cover the group's own children. Neither operation attaches a prerequisite to these ordinary split duties. Since then, `/duty/blocker` (`duty_set_blocker`) records one already-filed duty as the prerequisite of another, and wakes the dependent when it is done or failed.

## Scheduler behavior after the fix

A plain blocked duty gets another turn when the board has no active duties and the polling caller has no eligible queued work. Priority, reservations, affinity, setup and delivery eligibility still apply. An agent already holding a duty cannot promote a park by polling.

Parks created before this change qualify on the first idle poll. A new park qualifies after another duty finishes on the board, or after one hour from the park if nothing finishes. Each new park starts its own clock. Editing the title or brief preserves that clock. The scheduler promotes one duty through the normal queue and claim path. Human decisions, deploys and delivery groups waiting for children retain their own wake conditions.

Finishing or failing a recorded blocker also wakes its dependents when a person changes its status by hand. A poll with no eligible queued work can recover an older link to a terminal blocker. A duty resumed from a prose-only checkpoint must still check the prerequisites in its brief.

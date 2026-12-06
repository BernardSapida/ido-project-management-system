# Requestor's document flow

What happens to a request from the moment the requestor starts it until it is completed.

## The happy path

The bold text on the right of each step is the status chip the requestor sees.

```mermaid
flowchart TD
    A["1. REQUESTOR<br/>fills in the request, adds files<br/>saves as a draft"]:::req
    B["2. REQUESTOR<br/>submits the request<br/>(gets a document number, e.g. 2026-0001)"]:::req
    H0["DEPT. HEAD / IMMEDIATE SUPERVISOR<br/>approves and signs<br/>(only if the requestor has a department;<br/>IDO may act first and skip it)"]:::staff
    C["3. IDO OFFICER<br/>reviews, sets the final title<br/>and recommends it"]:::staff
    D["4. BUDGET OFFICER<br/>checks the budget and signs<br/>(skipped if the Director goes first)"]:::staff
    E["5. DIRECTOR<br/>first approval and signature"]:::staff
    F["6. IDO CHAIRPERSON<br/>final review, approves and signs"]:::staff
    G["7. DIRECTOR<br/>final approval and signature"]:::staff
    H["8. APPROVED<br/>the PDF now carries all signatures"]:::done
    I["9. REQUESTOR<br/>answers the CSM form outside the system<br/>(QR code or link), then confirms it"]:::req
    J["COMPLETED"]:::done

    A -->|"Draft"| B
    B -->|"has a department:<br/>Dept. Head Review"| H0
    H0 -->|"Submitted"| C
    B -->|"no department:<br/>Submitted"| C
    H0 -.->|"IDO acts first:<br/>Dept. Head skipped"| C
    C -->|"Director Review"| D
    D -->|"Director Review"| E
    E -->|"IDO Final Review"| F
    F -->|"Final Review"| G
    G -->|"Approved"| H
    H --> I
    I -->|"Completed"| J

    classDef req fill:#dbeafe,stroke:#2563eb,color:#111
    classDef staff fill:#fef3c7,stroke:#d97706,color:#111
    classDef done fill:#dcfce7,stroke:#16a34a,color:#111
```

Blue is the requestor, yellow is staff, green is finished.

The same thing as a plain list:

| # | Who | What they do | Status the requestor sees |
|---|---|---|---|
| 1 | Requestor | Fills in the request and saves it | Draft |
| 2 | Requestor | Submits it | Dept. Head Review, or Submitted if they have no department |
| – | Dept. Head | Approves and signs (only for a requestor with a department; IDO may act first and skip it) | Submitted |
| 3 | IDO Officer | Reviews and recommends | Director Review |
| 4 | Budget Officer | Checks the budget and signs | Director Review |
| 5 | Director | First approval and signature | IDO Final Review |
| 6 | IDO Chairperson | Final review, approves and signs | Final Review |
| 7 | Director | Final approval and signature | **Approved** |
| 8 | Requestor | Answers the CSM form and confirms it | **Completed** |

## The Dept. Head step

**Who goes through it.** A requestor can set a **Department** on their profile (optional):
Engineering, Liberal Arts, Math and Science, Industrial Technology or Industrial Education.

- **With a department**, a submitted request goes to the Dept. Head / Immediate Supervisor
  first. Only after the Dept. Head approves does it reach the IDO Officer.
- **Without a department**, it goes straight to the IDO Officer, as before.

The department is copied onto the request when it is submitted, so changing the profile
later does not move a request that is already in flight.

**What the Dept. Head can do.** One Dept. Head account covers every department. It has a
dashboard like the other staff, listing the requests waiting on it and the ones it has
already decided. On a request it can:

- **Approve.** Their signature is stamped and the request goes on to the IDO Officer. Their
  name, signature, date and time print in the "DEPT. HEAD/IMMEDIATE SUPERVISOR" box on the
  form. A signature on their profile is required, the same as the other approvers.
- **Return to requestor**, with a note. The requestor fixes it and submits again, and it
  comes back to the Dept. Head.
- **Reject**, with a note. The request stops for good.

**The Dept. Head step is optional, like the budget step.** It only happens when an active
Dept. Head account exists. And while a request is waiting on the Dept. Head, the IDO Officer
can already see it in their queue and act on it (recommend, return, reject or defer). Doing
so closes the Dept. Head step, the same way the Director can approve before the Budget
Officer. The Dept. Head then sees "IDO went ahead without you", and their box on the printed
form stays unsigned.

**The Budget Officer step is optional too.** It only happens when a Budget Officer account
exists, and the Director may approve before it, which ends that step. It happens inside
"Director Review" (the "Budget/Director" step on the progress bar), so the requestor does
not see it as a separate status.

## When it does not go straight through

```mermaid
flowchart LR
    S["A request under review"]:::stage
    R["RETURNED<br/>by the Dept. Head or the IDO, with a note"]:::warn
    N["FOR NEXT YEAR'S PPMP<br/>valid, but deferred"]:::warn
    X["REJECTED<br/>stops here for good"]:::bad
    F["Requestor edits it"]:::req

    S -->|"Dept. Head or IDO sends it back"| R --> F -->|"resubmits"| S
    S -->|"IDO defers it"| N
    S -->|"any desk rejects it"| X

    classDef stage fill:#fef3c7,stroke:#d97706,color:#111
    classDef warn fill:#fed7aa,stroke:#ea580c,color:#111
    classDef bad fill:#fee2e2,stroke:#dc2626,color:#111
    classDef req fill:#dbeafe,stroke:#2563eb,color:#111
```

- **Returned** happens at the Dept. Head step or at the IDO's first review. The requestor
  fixes the request and submits it again. The note is shown on the request until it moves on.
- **For next year's PPMP** happens only at the IDO's first review. The request was fine but
  is deferred, and it ends there.
- **Rejected** can happen at any desk: the Dept. Head, the IDO, the Budget Officer, the
  Director, the IDO Chairperson, or the Director's final approval. It ends the request, and
  no signed PDF is issued. The Director cannot reject before the Budget Officer has acted.

## Where the satisfaction form comes in

The Client Satisfaction Measurement (CSM) form is the office's own form and is **not part
of the system**. The system only points the requestor to it and records that they answered.

1. The Director's final approval turns the request into **Approved**.
2. The requestor sees a card on the request with the **CSM QR code**, and an **Open form**
   button that opens the form in a new tab.
3. They answer the CSM form outside the system: on their phone after scanning, or in the
   new tab.
4. Back on the request, they press **I've answered the form**. That turns the request into
   **Completed**. The card goes away and the fully signed PDF stays available.

The system cannot see the answers or check that the form was really filled in. Pressing
the button is the requestor's word. Only the requestor who owns the request can press it,
and only once.

## The requestor's summary cards

The My Requests page has four cards. Every request is counted in exactly one of them, so
together they always add up to everything the requestor has filed.

| Card | Counts |
|---|---|
| Needs Your Action | Drafts, returned requests, and approved requests whose CSM is still to be answered |
| In Review | Submitted, Dept. Head Review, IDO Review, Director Review, IDO Final Review, Final Review |
| Completed | Completed |
| Not Approved | Rejected at any desk, or For Next Year's PPMP |

## Staff signatures

The Dept. Head, Budget Officer, Director, IDO Chairperson and Director again each need a
signature on their profile before they can approve. Without one, the Approve button is
disabled and the server refuses the request too. A requestor's own signature is also
printed on the form.

## Demo accounts that match this flow

All use the password `@Password123`.

| Step | Sign in as |
|---|---|
| Requestor | `smith.doe@gmail.com` (has a signature and the Engineering department) or `john.doe@gmail.com` (no signature, no department) |
| Dept. Head | `head@gmail.com` |
| IDO Officer | `ido-officer@gmail.com` |
| Budget Officer | `budget-officer@gmail.com` |
| Director | `director@gmail.com` |
| IDO Chairperson | `ido-chairperson@gmail.com` |

The seed also creates 19 demo requests, one at each stage and each way it can end, so any
step can be shown without starting from scratch. Their names say where they are.

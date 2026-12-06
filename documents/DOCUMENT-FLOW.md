# Requestor's document flow

What happens to a request from the moment the requestor starts it until it is rated.

## The happy path

The bold text on the right of each step is the status chip the requestor sees.

```mermaid
flowchart TD
    A["1. REQUESTOR<br/>fills in the request, adds files<br/>saves as a draft"]:::req
    B["2. REQUESTOR<br/>submits the request<br/>(gets a document number, e.g. 2026-0001)"]:::req
    C["3. IDO OFFICER<br/>reviews, sets the final title<br/>and recommends it"]:::staff
    D["4. BUDGET OFFICER<br/>checks the budget and signs<br/>(skipped if the Director goes first)"]:::staff
    E["5. DIRECTOR<br/>first approval and signature"]:::staff
    F["6. IDO CHAIRPERSON<br/>final review, approves and signs"]:::staff
    G["7. DIRECTOR<br/>final approval and signature"]:::staff
    H["8. APPROVED<br/>the PDF now carries all signatures"]:::done
    I["9. REQUESTOR<br/>rates the service (1 to 5 stars)<br/>and leaves an optional comment"]:::req
    J["COMPLETED"]:::done

    A -->|"Draft"| B
    B -->|"Submitted"| C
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
| 2 | Requestor | Submits it | Submitted |
| 3 | IDO Officer | Reviews and recommends | Director Review |
| 4 | Budget Officer | Checks the budget and signs | Director Review |
| 5 | Director | First approval and signature | IDO Final Review |
| 6 | IDO Chairperson | Final review, approves and signs | Final Review |
| 7 | Director | Final approval and signature | **Approved** |
| 8 | Requestor | Rates the service | **Completed** |

The budget step happens inside "Director Review", so the requestor does not see it as
a separate status. It only exists when a Budget Officer account exists, and the Director
may approve before it, which ends that step.

## When it does not go straight through

```mermaid
flowchart LR
    S["A request under review"]:::stage
    R["RETURNED<br/>by the IDO, with a note"]:::warn
    N["FOR NEXT YEAR'S PPMP<br/>valid, but deferred"]:::warn
    X["REJECTED<br/>stops here for good"]:::bad
    F["Requestor edits it"]:::req

    S -->|"IDO sends it back"| R --> F -->|"resubmits"| S
    S -->|"IDO defers it"| N
    S -->|"any desk rejects it"| X

    classDef stage fill:#fef3c7,stroke:#d97706,color:#111
    classDef warn fill:#fed7aa,stroke:#ea580c,color:#111
    classDef bad fill:#fee2e2,stroke:#dc2626,color:#111
    classDef req fill:#dbeafe,stroke:#2563eb,color:#111
```

- **Returned** happens only at the IDO's first review. The requestor fixes the request and
  submits it again. The IDO's note is shown on the request until it moves on.
- **For next year's PPMP** also happens only at the IDO's first review. The request was
  fine but is deferred, and it ends there.
- **Rejected** can happen at any desk: the IDO, the Budget Officer, the Director, the IDO
  Chairperson, or the Director's final approval. It ends the request, and no signed PDF is
  issued. The Director cannot reject before the Budget Officer has acted.

## Where the rating comes in

1. The Director's final approval turns the request into **Approved** and creates the
   satisfaction form (CSM) for the requestor.
2. The requestor sees a banner on the request. It opens the form.
3. They pick **1 to 5 stars** (required) and may add a comment.
4. Submitting the form turns the request into **Completed**. The banner goes away and the
   fully signed PDF stays available.

The form can be submitted once, and only by the requestor who owns the request.

## Staff signatures

The Budget Officer, Director, IDO Chairperson and Director again each need a signature on
their profile before they can approve. Without one, the Approve button is disabled and the
server refuses the request too. A requestor's own signature is also printed on the form.

## Demo accounts that match this flow

All use the password `@Password123`.

| Step | Sign in as |
|---|---|
| Requestor | `smith.doe@gmail.com` (has a signature) or `john.doe@gmail.com` (uploads one first) |
| IDO Officer | `ido-officer@gmail.com` |
| Budget Officer | `budget-officer@gmail.com` |
| Director | `director@gmail.com` |
| IDO Chairperson | `ido-chairperson@gmail.com` |

The seed also creates 16 demo requests, one at each stage and each way it can end, so any
step can be shown without starting from scratch. Their names say where they are.

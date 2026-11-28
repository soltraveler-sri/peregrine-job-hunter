---
name: peregrine-cover-letter
description: Draft a cover letter for a job Peregrine found, from the candidate profile and the posting, interactively and in the user's own voice, saved to operator/local/letters/. Never sends anything. Use when the user says "write a cover letter for <job>", "draft a letter for that one", "help me apply to <company>", or gives a job id and asks for a letter.
---

# Draft a cover letter

Preconditions to verify: the job exists (`npm run jobs -- show <id> --json`; if the user
names a company or title instead of an id, find it with
`npm run jobs -- list --since 30d --all --text "<words>"` and confirm which one), and
`operator/local/operator-profile.md` exists.

This skill only writes a draft file. Never submit an application, send an email or a
message, or paste the letter into any website.

## Gather

1. Read the posting: `npm run jobs -- show <id> --full --json` (description, company,
   location, pay, the scoring rationale, which already says why it fits).
2. Read `operator/local/operator-profile.md`, and any earlier letters in
   `operator/local/letters/` (they show the user's voice and what they reuse).
3. Ask the user, briefly:
   - Why this company or role, in their words? Anything they know about it (a product they
     use, a person they talked to, a referral)?
   - Which one or two pieces of their experience should lead?
   - Tone and length (default: plain, warm, under 300 words), and anything to avoid.
   - If the posting asks specific questions, how they want to answer them.

## Draft

- Lead with the specific fit, not with "I am writing to apply".
- Two or three concrete proofs from the profile that match what the posting asks for, with
  numbers where the profile has them. Never invent experience, employers, numbers or
  enthusiasm the user did not state; mark a gap as [ASK: ...] instead.
- Address any obvious question the posting raises (location, a career change, contract
  work) if the user wants it addressed.
- Match the user's voice: their phrasing from the interview and earlier letters, not
  generic cover-letter language.

Show the draft, revise with the user until they are happy, then save it as
`operator/local/letters/<YYYY-MM-DD>-<company>-<title>.md` (lowercase, words joined by
hyphens, no special characters), with a short header: job id, company, title, apply URL,
date. Tell the user the path and the apply link; applying is theirs to do. Offer to mark the
job `saved` or, once they have applied, `applied` (`npm run jobs -- status <id> applied`).

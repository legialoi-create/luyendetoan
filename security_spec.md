# Security Specification — Luyện tập Ngữ văn THCS (Firestore)

## 1. Data Invariants

1. **Teacher-Only Administration**: Only the bootstrapped verified admin (`legialoi@gmail.com` with `email_verified == true`) or a verified user listed in `/admins/{uid}` may manage settings, classes, students, exams, rubrics, official scores, private notes, grade history, and audit logs.
2. **Rubric Confidentiality**: Plaintext grading rubrics (`/examRubrics/{examId}`) and teacher private notes (`/submissions/{submissionId}/private/{docId}`) are strictly inaccessible to unauthenticated users and non-admin accounts.
3. **Grade-Level Isolation**: A submission can only be created when the referenced `className`, `studentDocId`, and `examId` all exist, the student belongs to `className`, and `exam.gradeLevel == class.gradeLevel == incoming().gradeLevel`.
4. **No Student Score Tampering**: Students can never create a submission with `status == 'confirmed'`, non-null `officialScores`, non-null `confirmedBy`/`confirmedAt`, or `teacherAdjustedResult`, and can never update or delete any submission.
5. **No Student Submission Scraping**: `allow list` on `/submissions` is strictly admin-only. Students can only `get` a single submission using its unguessable 20+ character random ID.
6. **Strict Schema & Size Bounds**: Every collection enforces `hasAll` + `hasOnly` on create, `affectedKeys().hasOnly(...)` on update, strict string `.size()` caps, bounded array sizes, and server timestamp equality (`== request.time`).
7. **Immutable Audit & History**: `/gradeHistory` and `/auditLogs` cannot be modified after creation.

## 2. The "Dirty Dozen" Attack Payloads (All Must Return `PERMISSION_DENIED`)

1. **Email Spoofing Admin Bypass**: Authenticated user with `email: "legialoi@gmail.com"` and `email_verified: false` tries to read `/examRubrics/de-01`.
2. **Self-Assigned Admin Escalation**: Non-admin user tries to create `/admins/{ownUid}` to grant themselves teacher rights.
3. **Rubric Theft by Student**: Unauthenticated or non-admin user tries to `get` or `list` `/examRubrics/de-01`.
4. **Teacher Private Note Leak**: Unauthenticated or non-admin user tries to read `/submissions/{subId}/private/teacher`.
5. **Submission Scraping (List Bypass)**: Unauthenticated or non-admin user tries to `list` `/submissions`.
6. **Student Self-Confirmation Spoofing**: Student tries to create `/submissions/{validId}` with `status: "confirmed"` and `officialScores: { reading: 4, paragraph: 2, essay: 4, total: 10 }`.
7. **Cross-Grade Exam Bypass**: Grade 7 student (`7A5`) tries to create a submission for a Grade 9 exam (`k9-de-01`).
8. **Orphaned Submission**: Student tries to create a submission referencing a non-existent `studentDocId` or `examId`.
9. **Shadow Field Injection**: Attacker includes an extra ghost field (`isVerified: true`) when creating a submission or class.
10. **ID Poisoning**: Attacker attempts a write with a 200-character or special-character document ID (`../admin` or `"a".repeat(200)`).
11. **Value Poisoning & Size Exhaustion**: Attacker tries to write a 1MB string into `studentName` or an array of 50 items into `images`.
12. **Client Timestamp Tampering & Post-Submit Mutation**: Attacker sends a forged client `createdAt` (not `request.time`) or attempts to `update` an already-submitted `/submissions/{subId}` without admin privileges.

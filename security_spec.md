# Security Specification — Studio Marvelli Suite

## 1. Data Invariants
1. Every document under `/users/{userId}` belongs strictly to the authenticated, email-verified user whose `request.auth.uid == userId`.
2. PII (`email`, signature image) is isolated under `/users/{userId}/private/*` and is unreadable/unwritable by any other user.
3. No report (`/users/{userId}/patients/{patientId}/reports/{reportId}`) can exist without an existing parent patient document at `/users/{userId}/patients/{patientId}` verified via `exists()`.
4. `uid`, `ownerId`, `patientId`, `id`, and `createdAt` are immutable after creation; `createdAt` and `updatedAt` must equal `request.time`.
5. All document IDs (`userId`, `patientId`, `reportId`) match `^[a-zA-Z0-9_\-]+$` and are bounded to 128 characters.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Unauthenticated Write**: `create` on `/users/u1/patients/p1` with `auth == null`.
2. **Unverified Email Write**: `create` on `/users/u1/patients/p1` with `auth.uid == 'u1'` and `email_verified == false`.
3. **Cross-User Read (PII)**: `get` on `/users/u1/private/info` as `u2`.
4. **Cross-User List (Patients)**: `list` on `/users/u1/patients` as `u2`.
5. **Identity Spoofing**: `create` on `/users/u1/patients/p1` by `u1` with `ownerId: 'u2'`.
6. **Shadow Field Injection**: `create` on `/users/u1/public/profile` with extra ghost key `isAdmin: true`.
7. **Orphaned Report**: `create` on `/users/u1/patients/missing/reports/r1` when parent patient does not exist.
8. **ID Poisoning**: `create` on `/users/u1/patients/invalid$id!` or 1500-char ID.
9. **Resource Exhaustion (Text Oversize)**: `create` on report with `text` > 20,000 chars or `notes` > 2,000 chars.
10. **Immutable Field Tampering**: `update` on `/users/u1/patients/p1` attempting to modify `createdAt` or `ownerId`.
11. **Client Timestamp Forgery**: `create` on patient with client-supplied past/future `createdAt != request.time`.
12. **Type Poisoning**: `update` on `/users/u1/private/signature` passing `width: "900"` (string instead of number) or `width <= 0`.

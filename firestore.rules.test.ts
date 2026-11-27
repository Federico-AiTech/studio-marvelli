/**
 * Security Rules Verification Spec (Dirty Dozen Test Cases)
 * Verifies all 12 adversarial payloads against firestore.rules.
 */
export const DIRTY_DOZEN_SECURITY_CASES = [
  { name: '1. Unauthenticated Write', path: '/users/u1/patients/p1', auth: null, expected: 'PERMISSION_DENIED' },
  { name: '2. Unverified Email Write', path: '/users/u1/patients/p1', auth: { uid: 'u1', email_verified: false }, expected: 'PERMISSION_DENIED' },
  { name: '3. Cross-User Read (PII)', path: '/users/u1/private/info', auth: { uid: 'u2', email_verified: true }, expected: 'PERMISSION_DENIED' },
  { name: '4. Cross-User List (Patients)', path: '/users/u1/patients', auth: { uid: 'u2', email_verified: true }, expected: 'PERMISSION_DENIED' },
  { name: '5. Identity Spoofing', path: '/users/u1/patients/p1', payload: { ownerId: 'u2' }, expected: 'PERMISSION_DENIED' },
  { name: '6. Shadow Field Injection', path: '/users/u1/public/profile', payload: { isAdmin: true }, expected: 'PERMISSION_DENIED' },
  { name: '7. Orphaned Report', path: '/users/u1/patients/missing/reports/r1', expected: 'PERMISSION_DENIED' },
  { name: '8. ID Poisoning', path: '/users/u1/patients/invalid$id!', expected: 'PERMISSION_DENIED' },
  { name: '9. Resource Exhaustion', path: '/users/u1/patients/p1/reports/r1', payload: { textLength: 20001 }, expected: 'PERMISSION_DENIED' },
  { name: '10. Immutable Field Tampering', path: '/users/u1/patients/p1', payload: { createdAt: 'mutated' }, expected: 'PERMISSION_DENIED' },
  { name: '11. Client Timestamp Forgery', path: '/users/u1/patients/p1', payload: { createdAt: '2020-01-01T00:00:00Z' }, expected: 'PERMISSION_DENIED' },
  { name: '12. Type Poisoning', path: '/users/u1/private/signature', payload: { width: '900' }, expected: 'PERMISSION_DENIED' },
] as const;

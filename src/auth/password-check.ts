import * as bcrypt from 'bcrypt';

/**
 * A bcrypt hash of nothing anyone knows, at the cost real hashes use. Sign-in
 * compares against it when the account doesn't exist, so an unknown email
 * takes as long as a known one with the wrong password (B-33).
 */
const DUMMY_HASH = bcrypt.hashSync(
  `no-such-account-${Math.random().toString(36)}`,
  10,
);

/**
 * Whether `password` matches `hash`. With no hash (no such account) it still
 * spends a bcrypt comparison, and answers false.
 */
export async function passwordMatches(
  password: string,
  hash: string | null | undefined,
): Promise<boolean> {
  const ok = await bcrypt.compare(password, hash ?? DUMMY_HASH);
  return !!hash && ok;
}

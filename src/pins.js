import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { AppError, unwrap } from './errors.js';

const derive = promisify(scrypt);

export async function hashPin(pin) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await derive(pin, salt, 32)).toString('hex')}`;
}
async function matches(pin, stored) {
  const [salt, hash] = stored.split(':').map((part) => Buffer.from(part, 'hex'));
  return timingSafeEqual(await derive(pin, salt, 32), hash);
}

/** Returns the first of these staff whose PIN this is. Five wrong tries lock a PIN for 15 minutes (in the database). */
export async function checkPin(db, profileIds, pin) {
  let locked = 0;
  for (const id of profileIds) {
    const stored = unwrap(await db.rpc('claim_pin_attempt', { p_profile_id: id }));
    if (!stored) { locked += 1; continue; }
    if (await matches(pin, stored)) {
      unwrap(await db.from('staff_pins').update({ failed_attempts: 0, locked_until: null }).eq('profile_id', id));
      return id;
    }
  }
  // 422, not 401: the person is still signed in, only the PIN was wrong.
  if (locked === profileIds.length) throw new AppError(422, 'PIN_LOCKED', 'Too many wrong PINs. Try again in 15 minutes.');
  throw new AppError(422, 'WRONG_PIN', 'That PIN is not correct.');
}
